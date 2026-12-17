import { lstat, opendir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isEnv, object, parseObject, readBytes, repoMatcher, sessionDirectory, withRegularFile } from "./session-files";
import { countUserMessages, filterMessages, readDshTranscript } from "./session-card";
import { fragments, unmatched, visibleSession, type CardSessionQuery, type CardMatch, type CardOther, type CardSnapshot } from "./card-session";
import { validNoteSessionId } from "./session-notes";

const KiB = 1024;
const metadataLimit = 256 * KiB;
const maxEntries = 4096;

async function localPath(home: string, path: string) {
  const [base, actual] = await Promise.all([realpath(home), realpath(path)]);
  return !isEnv(actual) && actual === resolve(base, relative(home, path))
    && (actual === base || actual.startsWith(base + sep));
}

async function readFile(home: string, path: string, limit: number, signal: AbortSignal) {
  try {
    if (signal.aborted || !await localPath(home, path) || signal.aborted) return;
    return await withRegularFile(path, async (handle, before) => {
      if (signal.aborted || before.size > limit) return;
      const buffer = await readBytes(handle, before.size + 1);
      const after = await handle.stat();
      if (!signal.aborted && buffer.length === before.size && after.size === before.size && after.ctimeMs === before.ctimeMs) {
        return buffer;
      }
    });
  } catch {
    // The other application may replace the file while it is open.
  }
}

const json = (text: string) => parseObject(text) ?? {};

async function readJSON(home: string, path: string, signal: AbortSignal) {
  const buffer = await readFile(home, path, metadataLimit, signal);
  return buffer ? json(buffer.toString("utf8")) : {};
}

type Entry = { path: string; modified: number; size: number; stamp: string };

async function scan(home: string, root: string, depth: number, accept: (name: string) => boolean, signal: AbortSignal) {
  const entries: Entry[] = [];
  let remaining = maxEntries;
  async function visit(path: string, level: number) {
    try {
      for await (const entry of await opendir(path)) {
        if (--remaining < 0 || signal.aborted) break;
        if (isEnv(entry.name)) continue;
        const child = join(path, entry.name);
        if (entry.isDirectory() && level > 0) await visit(child, level - 1);
        if (!entry.isFile() || !accept(entry.name)) continue;
        const info = await lstat(child).catch(() => undefined);
        if (info?.isFile()) entries.push({
          path: child, modified: info.mtimeMs, size: info.size, stamp: [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":"),
        });
      }
    } catch {
      // Missing, unreadable or rotated directory.
    }
  }

  if (!signal.aborted && await localPath(home, root).catch(() => false)) await visit(root, depth);
  return remaining < 0 || signal.aborted ? []
    : entries.sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path));
}

function contents(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const dshFile = "session.v4.jsonl.zstd";

type DshCandidate = {
  id: string; info?: DshSidecar; file?: Entry; modified: number;
};

// Preserve meaningful punctuation (e.g. C++ vs C#) when establishing a card's identity.
function cardTitle(value?: string) {
  return (value ?? "").normalize("NFKC").trim().replace(/(?:^|[—–-])\s*DeepSeek Harness$/iu, "")
    .replace(/\s+/gu, "").replace(/\.{3,}$/u, "").toLowerCase();
}

// Only a whole key component can be an ID. Never extract one from a filename or free text.
function keyIds(key?: string) {
  return [...new Set((key ?? "").split(/[|:]/u).map(part => part.trim()).filter(validNoteSessionId))];
}

type DshSidecar = {
  title?: string;
  cwd?: string;
  workingDirectory?: string;
  usable: boolean;
  delegated: boolean;
};
const dshSidecarCache = new Map<string, { stamp: string; value: DshSidecar }>();

function parseDshSidecar(sidecar: Record<string, unknown>): DshSidecar {
  const record = object(sidecar.record);
  const identity = object(record.identity);
  const rows = object(record.rows);
  const title = object(rows.title).val;
  return {
    title: typeof title === "string" ? title : undefined,
    cwd: sessionDirectory(identity.cwd),
    workingDirectory: sessionDirectory(object(rows.workingDirectory).val),
    usable: sidecar.version === 7 && identity.formatVersion === 4,
    delegated: Object.hasOwn(object(object(rows.subagent).val), "identity"),
  };
}

export class DeepSeekHarnessAdapter {
  private readonly sessions: string;
  private readonly storage: string;

  constructor(private readonly home: string) {
    this.sessions = join(home, ".dsh/sessions");
    this.storage = join(home, ".dsh/storages");
  }

  private sessionFiles(signal: AbortSignal) {
    return scan(this.home, this.sessions, 2, name => name === dshFile, signal);
  }

  private sessionMetadata(signal: AbortSignal) {
    return scan(this.home, this.storage, 2, name => name.endsWith(".json") && validNoteSessionId(basename(name, ".json")), signal);
  }

  private async sidecar(entry: Entry, signal: AbortSignal): Promise<DshSidecar | undefined> {
    const cached = dshSidecarCache.get(entry.path);
    if (cached?.stamp === entry.stamp) return cached.value;
    const sidecar = await readJSON(this.home, entry.path, signal);
    if (!Object.keys(sidecar).length) return undefined;
    const value = parseDshSidecar(sidecar);
    if (dshSidecarCache.size > 4_096) dshSidecarCache.clear();
    dshSidecarCache.set(entry.path, { stamp: entry.stamp, value });
    return value;
  }

  private async archivedIds(signal: AbortSignal) {
    const workspace = await readJSON(this.home, join(this.storage, "workspace.json"), signal);
    return new Set(contents(object(workspace.global).archivedSessionIds).filter(validNoteSessionId).map(id => id.toLowerCase()));
  }

  private async inspectCandidate(candidate: DshCandidate, matches: ReturnType<typeof repoMatcher>,
    signal: AbortSignal): Promise<CardSnapshot | CardOther> {
    const { id, info, file } = candidate;
    const title = info?.title?.trim();
    const identity = { sessionId: id, ...(title ? { sessionTitle: title } : {}) };
    if (!file || (!file.size && info)) return { status: "unstarted", ...identity };
    if (signal.aborted || !await localPath(this.home, file.path).catch(() => false)) return unmatched;
    const log = await readDshTranscript(file.path, signal, matches).catch(() => undefined);
    if (!log || signal.aborted || (info?.cwd && info.cwd !== log.cwd)
      || (info?.workingDirectory && info.workingDirectory !== log.workingDirectory)) return unmatched;
    const messages = filterMessages(log.messages);
    if (!countUserMessages(messages)) return { status: "unstarted", ...identity };
    return { status: "matched", ...identity, home: this.home, path: file.path, messages, mtimeMs: log.mtimeMs };
  }

  // Card reads opt into the verified snapshot to avoid a second decompression or a file swap between
  // identification and generation. The public three-argument form never returns transcript contents.
  async resolveDshSession(repo: string, query: CardSessionQuery, signal: AbortSignal): Promise<CardMatch | CardOther>;
  async resolveDshSession(repo: string, query: CardSessionQuery, signal: AbortSignal, includeTranscript: true): Promise<CardSnapshot | CardOther>;
  async resolveDshSession(repo: string, query: CardSessionQuery, signal: AbortSignal, includeTranscript = false) {
    const budget = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
    const result = await this.resolveCandidate(repo, query, budget).catch(() => unmatched);
    if (budget.aborted) return unmatched;
    if (result.status !== "matched" || includeTranscript) return result;
    const { messages, mtimeMs, ...match } = result;
    return match;
  }

  private async resolveCandidate(repo: string, query: CardSessionQuery, signal: AbortSignal): Promise<CardSnapshot | CardOther> {
    if (signal.aborted || (query.threadId !== undefined && !validNoteSessionId(query.threadId))) return unmatched;
    const ids = keyIds(query.sessionKey);
    if (!query.threadId && ids.length > 1) return unmatched;
    const explicit = query.threadId ?? ids[0];
    const hint = cardTitle(query.sessionTitle);
    const visible = fragments((query.viewportText ?? "").slice(0, 4_000), part => {
      const label = cardTitle(part);
      return !label || label === hint || /^(?:assistant|user|deepseek|newchat)$/u.test(label);
    });
    if (!explicit && !hint && !visible.size) return unmatched;

    const [archived, records, files] = await Promise.all([
      this.archivedIds(signal), this.sessionMetadata(signal), this.sessionFiles(signal),
    ]);
    if (signal.aborted || (explicit && archived.has(explicit.toLowerCase()))) return unmatched;
    const matches = repoMatcher(repo);
    const logs = new Map<string, Entry>();
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const file of files) {
      const id = basename(dirname(file.path));
      if (logs.has(id)) duplicates.add(id);
      logs.set(id, file);
    }
    const candidates: DshCandidate[] = [];
    for (const entry of records) {
      if (signal.aborted) return unmatched;
      if (basename(dirname(entry.path)) !== "sessions") continue;
      const id = basename(entry.path, ".json");
      if ((explicit && id !== explicit) || (archived.has(id.toLowerCase()))) continue;
      if (seen.has(id)) duplicates.add(id);
      seen.add(id);
      const info = await this.sidecar(entry, signal);
      if (!info?.usable || info.delegated || !await matches(info.workingDirectory ?? info.cwd)) continue;
      const file = logs.get(id);
      candidates.push({ id, info, file, modified: file?.modified ?? entry.modified });
    }
    if (signal.aborted) return unmatched;
    if (explicit) {
      if (duplicates.has(explicit) || (seen.has(explicit) && !candidates.length)) return unmatched;
      // A new thread can have an ID before Harness has written either file. Older logs can lack a sidecar.
      return this.inspectCandidate(candidates[0] ?? { id: explicit, file: logs.get(explicit), modified: 0 }, matches, signal);
    }

    let pool = candidates;
    if (hint) {
      const exact = candidates.filter(item => cardTitle(item.info?.title) === hint);
      // Short names like "hi" are common complete titles, not evidence for "history".
      const clipped = /…|\.\.\./u.test(query.sessionTitle ?? "");
      pool = exact.length || (!clipped && hint.length < 3)
        ? exact : candidates.filter(item => cardTitle(item.info?.title).startsWith(hint));
      if (pool.length === 1 && !duplicates.has(pool[0].id)) return this.inspectCandidate(pool[0], matches, signal);
    }
    if (!pool.length || !visible.size || pool.some(item => duplicates.has(item.id))) return unmatched;
    return await visibleSession(pool.sort((a, b) => b.modified - a.modified), visible, signal, async candidate => {
      const result = await this.inspectCandidate(candidate, matches, signal);
      return result.status === "matched" ? result : undefined;
    }) ?? unmatched;
  }

}
