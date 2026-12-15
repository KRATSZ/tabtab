import { Database } from "bun:sqlite";
import { lstat, opendir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { constants as zstd, createZstdDecompress, zstdDecompress } from "node:zlib";
import {
  activeAppId, advisorAssistantExcerpt, assistantTail, containsTitle, isEnv, mayReadSession, messageLine, object, parseObject, readBytes,
  recentDialogue, repoMatcher, sessionDirectory, transcriptFingerprint,
  sessionKeySuffix, titleHints, withOpeningGoal, withRegularFile, type ContextAdapter, type ContextChunk, type SessionContext,
} from "./adapters";
import { SecretScrubber } from "./scrubber";

const KiB = 1024;
const MiB = KiB * KiB;
const metadataLimit = 256 * KiB;
const sessionLimit = 32;
const maxEntries = 4096;
const deadlineMs = 600;
const dshStreamInputLimit = 8 * MiB;
const dshStreamOutputLimit = 32 * MiB;
const dshStreamChunk = 64 * KiB;
const dshStreamLineLimit = 1 * MiB;

async function withinBudget<T>(fallback: T, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<T>(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(fallback); }, deadlineMs);
      }),
      work(controller.signal),
    ]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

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

type Entry = { path: string; modified: number; stamp: string };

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
          path: child, modified: info.mtimeMs, stamp: [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":"),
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

function recentLines(
  newestFirst: Iterable<{ role: string; content: unknown }>, count: number, scrubber: SecretScrubber,
): string[] {
  const result: string[] = [];
  for (const { role, content } of newestFirst) {
    const line = messageLine(scrubber, role, content);
    if (line) result.push(line);
    if (result.length >= count) break;
  }
  return result.reverse();
}

function diskPath(uri: unknown) {
  if (typeof uri !== "string" || !uri.startsWith("file:")) return;
  try { return sessionDirectory(fileURLToPath(uri)); } catch { return; }
}

async function devinWorkspaceFolders(home: string, path: string, signal: AbortSignal) {
  const record = await readJSON(home, path, signal);
  const folder = diskPath(record.folder);
  if (folder) return [folder];
  const workspace = diskPath(record.workspace);
  // Devin's generated workspace documents live under its own data directory.
  const workspaces = join(home, "Library/Application Support/Devin/Workspaces");
  if (!workspace?.startsWith(workspaces + sep)) return [];
  const folders = contents((await readJSON(home, workspace, signal)).folders).map(value => {
    const entry = object(value);
    if (typeof entry.path === "string" && !entry.path.includes("\0")) {
      return sessionDirectory(isAbsolute(entry.path) ? entry.path : resolve(dirname(workspace), entry.path));
    }
    return diskPath(entry.uri);
  });
  return folders.every((value): value is string => Boolean(value)) ? folders : [];
}

async function database<T>(
  home: string, path: string, limit: number, signal: AbortSignal, query: (db: Database) => T,
): Promise<T | undefined> {
  const journalPresent = () => lstat(path + "-journal").then(() => true, error => error.code !== "ENOENT");
  if (signal.aborted || await journalPresent()) return;
  const buffer = await readFile(home, path, limit, signal);
  // Deserialize the main file in memory. SQLite never opens the live database or its WAL.
  if (!buffer?.subarray(0, 16).equals(Buffer.from("SQLite format 3\0"))) return;
  if (buffer[18] !== 1 || buffer[19] !== 1 || await journalPresent() || signal.aborted) return;
  try {
    using db = new Database(buffer, { readonly: true });
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    return query(db);
  } catch {
    return;
  }
}

const acpPrefix = "windsurf.acp.messageStore.session.";
const localSession = /^acp\/devin-cli\/[a-z0-9-]{1,120}$/;

function devinRoutes(db: Database) {
  const row = db.query<{ value: string }, []>(
    "SELECT value FROM ItemTable WHERE key = 'devin.desktopShell.tabs' AND length(CAST(value AS BLOB)) <= 262144",
  ).get();
  const tabs = json(row?.value ?? "");
  const items = [...contents(tabs.tabs), ...contents(tabs.closed).map(value => object(value).tab)];
  const sessions = new Set<string>();
  for (const tab of items) {
    for (const route of contents(object(tab).entries)) {
      if (typeof route !== "string" || !route.startsWith("/sessions/")) continue;
      try {
        const key = decodeURIComponent(route.slice("/sessions/".length));
        if (localSession.test(key)) sessions.add(key);
      } catch {
        // Invalid escaped route.
      }
    }
  }
  return sessions;
}

export class DevinAdapter implements ContextAdapter {
  readonly id = "devin";
  private readonly root: string;

  constructor(private home: string, private count = 8, private scrubber = new SecretScrubber()) {
    this.root = join(home, "Library/Application Support/Devin");
  }

  watchPaths() { return [this.root]; }

  watchStamp() {
    return withinBudget("", async signal => {
      const [workspaces, global, messages, folders] = await Promise.all([
        scan(this.home, join(this.root, "User/workspaceStorage"), 1,
          name => ["state.vscdb", "state.vscdb-journal", "workspace.json"].includes(name), signal),
        scan(this.home, join(this.root, "User/globalStorage"), 0,
          name => name === "state.vscdb" || name === "state.vscdb-journal", signal),
        scan(this.home, join(this.root, "User/acp-messages"), 0,
          name => name.endsWith(".db") || name.endsWith(".db-journal"), signal),
        scan(this.home, join(this.root, "Workspaces"), 1, name => name === "workspace.json", signal),
      ]);
      return stamp([...workspaces, ...global, ...messages, ...folders]);
    });
  }

  async collect(repo: string, session?: SessionContext) {
    const text = mayReadSession(this.id, this.count, activeAppId(session))
      ? await withinBudget("", signal => this.readSession(repo, signal)) : "";
    return { id: this.id, text };
  }

  private async workspaceScopes(repo: string, signal: AbortSignal) {
    const matches = repoMatcher(repo);
    const scopes = new Map<string, boolean>();
    const workspaces = await scan(this.home, join(this.root, "User/workspaceStorage"), 1, name => name === "state.vscdb", signal);
    // Ignoring older workspace state could hide a conflicting session association.
    if (workspaces.length > 128) return;
    for (const { path } of workspaces) {
      if (signal.aborted) return;
      const routes = await database(this.home, path, 4 * MiB, signal, devinRoutes);
      if (!routes?.size) continue;
      const folders = await devinWorkspaceFolders(this.home, join(dirname(path), "workspace.json"), signal);
      let inRepo = false;
      for (const folder of folders) {
        inRepo = !signal.aborted && await matches(folder);
        if (!inRepo) break;
      }
      for (const route of routes) scopes.set(route, inRepo && scopes.get(route) !== false);
      if (scopes.size > 512) return;
    }
    if (!signal.aborted && [...scopes.values()].some(Boolean)) return scopes;
  }


  private messageStores(scopes: Map<string, boolean>, signal: AbortSignal) {
    return database(this.home, join(this.root, "User/globalStorage/state.vscdb"), 8 * MiB, signal, db => {
      const lookup = db.query<{ value: string }, [string]>(
        "SELECT value FROM ItemTable WHERE key = ? AND length(CAST(value AS BLOB)) <= 4096",
      );
      const stores = new Map<string, { allowed: boolean; date: number }>();
      for (const [key, allowed] of scopes) {
        const entry = json(lookup.get(acpPrefix + key)?.value ?? "");
        if (typeof entry.uuid !== "string" || !/^[a-f0-9]{40}$/.test(entry.uuid)
          || typeof entry.lastUpdated !== "number" || !Number.isFinite(entry.lastUpdated)) continue;
        const prior = stores.get(entry.uuid);
        stores.set(entry.uuid, { allowed: allowed && prior?.allowed !== false, date: Math.max(entry.lastUpdated, prior?.date ?? 0) });
      }
      return [...stores].filter(([, record]) => record.allowed).sort((a, b) => b[1].date - a[1].date);
    });
  }

  private async readSession(repo: string, signal: AbortSignal) {
    const scopes = await this.workspaceScopes(repo, signal);
    if (!scopes) return "";
    const index = await this.messageStores(scopes, signal);
    for (const [id] of index?.slice(0, sessionLimit) ?? []) {
      if (signal.aborted) break;
      const text = await database(this.home, join(this.root, "User/acp-messages", id + ".db"), 8 * MiB, signal, db => {
        const version = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get();
        if (version?.value !== "6") return "";
        const rows = db.query<{ kind: string; payload: string }, [number]>(
          "SELECT kind, payload FROM messages WHERE kind IN ('user_message', 'agent_message') " +
          "AND length(CAST(payload AS BLOB)) <= 98304 ORDER BY position DESC LIMIT ?",
        ).all(Math.min(Math.max(this.count * 4, 32), 128));
        return recentLines(devinMessages(rows), this.count, this.scrubber).join("\n");
      });
      if (text) return text;
    }
    return "";
  }
}

function* devinMessages(rows: { kind: string; payload: string }[]) {
  for (const { kind, payload } of rows) {
    const row = json(payload);
    if (row.kind !== kind) continue;
    const content = contents(row.content).map(value => object(value).content).filter(value => object(value).type === "text");
    yield { role: kind === "user_message" ? "user" : "assistant", content };
  }
}

function stamp(entries: Entry[]) {
  return JSON.stringify(entries.map(entry => [entry.path, entry.stamp]).sort((a, b) => a[0].localeCompare(b[0])));
}

const dshFile = "session.v4.jsonl.zstd";
const dshId = /^session-[a-z0-9-]{1,100}$/i;
const dshUUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function explicitDshId(session?: SessionContext) {
  const key = sessionKeySuffix(session)?.trim() ?? "";
  return dshId.test(key) || dshUUID.test(key) ? key : undefined;
}

function decompress(buffer: Buffer) {
  return new Promise<Buffer | undefined>(resolve => {
    zstdDecompress(buffer, { maxOutputLength: 8 * MiB, params: { [zstd.ZSTD_d_windowLogMax]: 23 } },
      (error, result) => resolve(error ? undefined : result));
  });
}

type DshStreamMessage = { role: "user" | "assistant"; content: unknown; line: string };
type DshStreamSnapshot = {
  header: Record<string, unknown>;
  cwd?: string;
  scopeCwd?: string;
  recent: string[];
  opening?: string;
  userTurns: string[];
  replyHistory: string[];
  lastAssistant?: string;
  advisorLastAssistant: string;
};

/**
 * Read a large Harness frame without materialising its decompressed transcript.
 * The decoder may consume up to the bounded input/output limits, while the
 * parser keeps only the identity boundary, scope/seed state and a short message
 * ring. This is deliberately a fallback for compressed files above readFile's
 * ordinary 2MiB bound; normal sessions keep the simpler whole-frame path.
 */
async function readDshStream(
  home: string, path: string, expectedId: string, matches: ReturnType<typeof repoMatcher>, signal: AbortSignal,
  scrubber: SecretScrubber, count: number, strict: boolean, hasDraft: boolean,
): Promise<DshStreamSnapshot | undefined> {
  if (signal.aborted || !await localPath(home, path).catch(() => false)) return;
  return withRegularFile(path, async (handle, before) => {
    if (signal.aborted || before.size <= 2 * MiB || before.size > dshStreamInputLimit) return;
    const decoder = createZstdDecompress({ params: { [zstd.ZSTD_d_windowLogMax]: 23 } });
    const decoderText = new TextDecoder();
    const ring: DshStreamMessage[] = [];
    const userTurns: string[] = [];
    let pending = "";
    let skipOversizedLine = false;
    let outputBytes = 0;
    let tooLarge = false;
    let first = true;
    let valid = true;
    let header: Record<string, unknown> = {};
    let cwd: string | undefined;
    let inRepo = false;
    let seeded = false;
    let seedEnded = false;
    let changes = 0;
    let opening: string | undefined;
    let lastAssistant: string | undefined;
    let latestRole: "user" | "assistant" | undefined;
    let currentTurnHasUser = false;
    let advisorContent: unknown;

    const processLine = async (line: string) => {
      if (first) {
        first = false;
        header = json(line);
        if (header.type !== "session" || header.version !== 4 || header.id !== expectedId
          || (header.delegationDepth !== undefined && header.delegationDepth !== 0)
          || header.parentSession !== undefined) { valid = false; return; }
        seeded = header.isSeeded === true;
        cwd = sessionDirectory(header.cwd);
        inRepo = await matches(cwd);
        return;
      }
      const row = json(line);
      const data = object(row.data);
      if (row.type === "working-directory/change") {
        if (++changes > 128) { valid = false; return; }
        cwd = sessionDirectory(data.cwd);
        inRepo = await matches(cwd);
        return;
      }
      if (seeded && row.type === "session/end-seed" && data.inherited === true) {
        seedEnded = true;
        return;
      }
      if (!inRepo || seeded && !seedEnded) return;
      let role: "user" | "assistant" | undefined;
      let content: unknown;
      if (row.type === "user/message" && data.role === "user") {
        role = "user";
        content = contents(data.content).filter(value => object(value).type === "text");
      } else if (row.type === "assistant/message") {
        const message = object(data.message);
        if (message.role === "assistant") {
          role = "assistant";
          content = contents(message.content).filter(value => object(value).type === "text");
        }
      }
      if (!role) return;
      const lineText = messageLine(scrubber, role, content);
      if (!lineText) return;
      const message = { role, content, line: lineText } as DshStreamMessage;
      ring.push(message);
      if (ring.length > 32) ring.shift();
      if (role === "user") {
        if (!opening) opening = lineText;
        userTurns.push(lineText.slice("user: ".length));
        if (userTurns.length > 24) userTurns.shift();
        currentTurnHasUser = true;
        latestRole = "user";
      } else {
        lastAssistant = assistantTail(content, scrubber);
        if (currentTurnHasUser) advisorContent = content;
        latestRole = "assistant";
      }
    };

    const processChunk = async (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > dshStreamOutputLimit) {
        tooLarge = true;
        decoder.destroy();
        return;
      }
      pending += decoderText.decode(chunk, { stream: true });
      while (true) {
        const newline = pending.indexOf("\n");
        if (newline < 0) break;
        const line = pending.slice(0, newline).replace(/\r$/u, "");
        pending = pending.slice(newline + 1);
        if (skipOversizedLine) { skipOversizedLine = false; continue; }
        if (line.length > dshStreamLineLimit) continue;
        await processLine(line);
      }
      if (pending.length > dshStreamLineLimit) {
        pending = "";
        skipOversizedLine = true;
      }
    };

    let decodeError: unknown;
    const consume = (async () => {
      try {
        for await (const chunk of decoder) await processChunk(Buffer.from(chunk));
      } catch (error) {
        decodeError = error;
      }
    })();
    try {
      for (let offset = 0; offset < before.size; offset += dshStreamChunk) {
        if (signal.aborted || tooLarge) break;
        const chunk = await readBytes(handle, Math.min(dshStreamChunk, before.size - offset), offset);
        if (!chunk.length) { valid = false; break; }
        if (!decoder.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => { decoder.off("error", onError); resolve(); };
            const onError = (error: unknown) => { decoder.off("drain", onDrain); reject(error); };
            decoder.once("drain", onDrain);
            decoder.once("error", onError);
          });
        }
      }
      if (!signal.aborted && !tooLarge) decoder.end();
      await consume;
    } catch (error) {
      decodeError = error;
      decoder.destroy();
      await consume.catch(() => undefined);
    }
    if (signal.aborted || !valid || tooLarge || decodeError) return;
    if (pending && !skipOversizedLine && pending.length <= dshStreamLineLimit) {
      pending += decoderText.decode();
      if (pending) await processLine(pending.replace(/\r$/u, ""));
    }
    if (first || !header.type) return;
    const after = await handle.stat();
    if (after.size !== before.size || after.ctimeMs !== before.ctimeMs) return;
    const replyHistory = ring.map(message => message.line);
    const recent = replyHistory.slice(-count);
    const advisorLastAssistant = strict && !hasDraft && latestRole === "assistant" && advisorContent !== undefined
      ? advisorAssistantExcerpt(advisorContent, scrubber) : "";
    return { header, cwd, scopeCwd: cwd, recent, opening, userTurns, replyHistory, lastAssistant, advisorLastAssistant };
  });
}

type DshSidecar = {
  title?: string;
  titleInput?: string;
  cwd?: string;
  workingDirectory?: string;
  usable: boolean;
  delegated: boolean;
};
const dshSidecarCache = new Map<string, { stamp: string; value: DshSidecar }>();

// 「改简历」 is a valid exact title. Loose matches still need a longer hint.
function normalizedDshId(value: string) {
  return normalizeDshTitle(value).replace(/^session/u, "");
}

function normalizeDshTitle(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function dshIdMatch(id: string, hints: string[]) {
  const normalized = normalizedDshId(id);
  return hints.some(hint => normalizedDshId(hint) === normalized || normalizeDshTitle(hint) === normalizeDshTitle(id));
}

// Sidecars normally carry the title. Older Harness sessions do not, so the
// first user turn is also a bounded title candidate when the window title is
// the only identity the desktop can provide.
function dshPromptMatch(prompt: string | undefined, hints: string[]) {
  if (!prompt) return 0;
  const exact = normalizeDshTitle(prompt);
  if (hints.some(hint => normalizeDshTitle(hint) === exact)) return 2;
  if (hints.some(hint => hint.length >= 4 && containsTitle(exact, normalizeDshTitle(hint)))) return 1;
  return 0;
}

function dshMatch(info: DshSidecar, hints: string[], id = "") {
  if (id && dshIdMatch(id, hints)) return 3;
  const titles = titleHints([info.title, info.titleInput], 1);
  if (hints.some(hint => titles.includes(hint))) return 2;
  if (hints.some(hint => hint.length >= 4 && titles.some(title => containsTitle(title, hint)))) return 1;
  return 0;
}

function parseDshSidecar(sidecar: Record<string, unknown>): DshSidecar {
  const record = object(sidecar.record);
  const identity = object(record.identity);
  const rows = object(record.rows);
  const title = object(rows.title).val;
  const titleInput = object(object(object(rows.titleInput).val).first).text;
  return {
    title: typeof title === "string" ? title : undefined,
    titleInput: typeof titleInput === "string" ? titleInput : undefined,
    cwd: sessionDirectory(identity.cwd),
    workingDirectory: sessionDirectory(object(rows.workingDirectory).val),
    usable: sidecar.version === 7 && identity.formatVersion === 4,
    delegated: Object.hasOwn(object(object(rows.subagent).val), "identity"),
  };
}

export class DeepSeekHarnessAdapter implements ContextAdapter {
  readonly id = "deepseek-harness";
  private readonly sessions: string;
  private readonly storage: string;

  constructor(private home: string, private count = 8, private scrubber = new SecretScrubber()) {
    this.sessions = join(home, ".dsh/sessions");
    this.storage = join(home, ".dsh/storages");
  }

  watchPaths() { return [this.sessions, this.storage]; }

  private sessionFiles(signal: AbortSignal) {
    return scan(this.home, this.sessions, 2, name => name === dshFile, signal);
  }

  private sessionMetadata(signal: AbortSignal) {
    return scan(this.home, this.storage, 2, name => {
      if (!name.endsWith(".json")) return false;
      const id = basename(name, ".json");
      return dshId.test(id) || dshUUID.test(id);
    }, signal);
  }

  watchStamp(path: string) {
    return withinBudget("", async signal => stamp(await (
      path === this.storage ? this.sessionMetadata(signal) : this.sessionFiles(signal)
    )));
  }

  async collect(repo: string, session?: SessionContext): Promise<ContextChunk> {
    const thread = mayReadSession(this.id, this.count, activeAppId(session))
      ? await withinBudget(undefined, signal => this.readSession(repo, signal, session)) : undefined;
    return thread ?? { id: this.id, text: "" };
  }

  /**
   * Session sidecars carry the conversation title and its working directory. Reading them once and
   * keeping the parse until the file changes lets every refresh rank sessions without re-parsing
   * the whole store.
   */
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

  private async rankSessions(
    files: Entry[], sidecars: Map<string, Entry[]>, matches: ReturnType<typeof repoMatcher>,
    signal: AbortSignal, session?: SessionContext,
  ) {
    const hints = titleHints([session?.sessionTitle, session?.sessionKey, sessionKeySuffix(session)], 2);
    const explicitId = session?.advisor === true ? explicitDshId(session) : undefined;
    // Rank before spending a decompression: the window title identifies the conversation, and a
    // sidecar whose cwd already sits in this repository breaks ties. A session may still walk into
    // this repository mid-conversation, so nothing is discarded here — only ordered.
    const ranked: { entry: Entry; rank: number }[] = [];
    for (const entry of files) {
      const id = basename(dirname(entry.path));
      // In strict advisor mode an explicit Harness session ID is the identity
      // proof. A matching title from another session must never become a
      // second candidate (or outrank the requested ID).
      if (explicitId && !dshIdMatch(id, [explicitId])) continue;
      const metadata = sidecars.get(basename(dirname(entry.path))) ?? [];
      const info = metadata.length === 1 ? await this.sidecar(metadata[0], signal) : undefined;
      const title = info ? dshMatch(info, hints, id) : dshIdMatch(id, hints) ? 3 : 0;
      const here = title > 0 || await matches(info?.workingDirectory ?? info?.cwd);
      ranked.push({ entry, rank: title * 2 + Number(here) });
    }
    return ranked.sort((a, b) => b.rank - a.rank || b.entry.modified - a.entry.modified).map(item => item.entry);
  }

  async cardSource(repo: string, threadId: string, signal: AbortSignal) {
    if (!dshId.test(threadId) && !dshUUID.test(threadId)) return;
    const files = (await this.sessionFiles(signal)).filter(file => basename(dirname(file.path)) === threadId);
    if (files.length !== 1) return;
    // Check the header, delegation, seed and working directory using the same strict reader.
    const match = await this.readSession(repo, signal, { sessionKey: threadId, advisor: true, hasDraft: true }, files);
    if (match && "activeThreadId" in match && match.activeThreadId === threadId) return { home: this.home, path: files[0].path };
  }

  private async readSession(repo: string, signal: AbortSignal, session?: SessionContext, candidates?: Entry[]) {
    const [files, records] = await Promise.all([candidates ?? this.sessionFiles(signal), this.sessionMetadata(signal)]);
    const sidecars = new Map<string, Entry[]>();
    for (const entry of records) {
      if (basename(dirname(entry.path)) !== "sessions") continue;
      const id = basename(entry.path, ".json");
      sidecars.set(id, [...(sidecars.get(id) ?? []), entry]);
    }
    const matches = repoMatcher(repo);
    const strict = session?.advisor === true;
    const hasDraft = session?.hasDraft === true || Boolean(session?.draftText?.trim());
    const explicitId = strict ? explicitDshId(session) : undefined;
    // With no explicit ID, an exact title is still only safe when it names a
    // single indexed session in this repository. Count sidecar candidates
    // before reading any transcript so a damaged/oversized sibling cannot make
    // a healthy same-title session look unique.
    if (strict && !explicitId) {
      const exactHints = titleHints([session?.sessionTitle], 1);
      if (exactHints.length) {
        const titleCandidates = new Set<string>();
        for (const [id, metadata] of sidecars) {
          if ((!dshId.test(id) && !dshUUID.test(id)) || metadata.length !== 1) continue;
          const info = await this.sidecar(metadata[0], signal);
          if (!info || info.delegated) continue;
          const titles = titleHints([info.title, info.titleInput], 1);
          if (!exactHints.some(hint => titles.includes(hint))) continue;
          const indexedCwd = info.cwd;
          if (indexedCwd && !await matches(indexedCwd)) continue;
          titleCandidates.add(id);
        }
        if (titleCandidates.size > 1) return undefined;
      }
    }
    const ordered = await this.rankSessions(files, sidecars, matches, signal, session);
    const hints = titleHints([session?.sessionTitle, session?.sessionKey, sessionKeySuffix(session)], 2);
    let strictMatch: ContextChunk | undefined;
    let strictMatches = 0;
    let decompressions = 0;
    for (const { path } of ordered) {
      if (signal.aborted || decompressions >= sessionLimit) break;
      const id = basename(dirname(path));
      const uuid = dshUUID.test(id);
      if (!uuid && !dshId.test(id)) continue;
      if (explicitId && !dshIdMatch(id, [explicitId])) continue;
      const metadata = sidecars.get(id) ?? [];
      if (metadata.length > 1 || (uuid && !metadata.length)) continue;
      let indexedCwd: string | undefined;
      let current: string | undefined;
      let titleMatch = dshIdMatch(id, hints) ? 3 : 0;
      if (metadata[0]) {
        // Re-read after ranking, since sidecar scope may have changed in the meantime.
        const info = parseDshSidecar(await readJSON(this.home, metadata[0].path, signal));
        ({ cwd: indexedCwd, workingDirectory: current } = info);
        titleMatch = Math.max(titleMatch, dshMatch(info, hints, id));
        // Both UUID and legacy session IDs can be delegated. UUIDs additionally
        // require a valid indexed sidecar and an indexed working directory.
        if (info.delegated) continue;
        if (uuid && (!info.usable || !indexedCwd)) continue;
        if (indexedCwd && !current && !await matches(indexedCwd)) continue;
      }
      decompressions++;
      const buffer = await readFile(this.home, path, 2 * MiB, signal);
      let streamSnapshot: DshStreamSnapshot | undefined;
      let source: string[] | undefined;
      if (buffer) {
        const data = await decompress(buffer);
        if (!data || signal.aborted) continue;
        source = data.toString("utf8").split("\n");
      } else {
        streamSnapshot = await readDshStream(this.home, path, id, matches, signal, this.scrubber, this.count, strict, hasDraft);
        if (!streamSnapshot || signal.aborted) continue;
      }
      const header = streamSnapshot?.header ?? json(source?.[0] ?? "");
      const cwd = streamSnapshot?.cwd ?? sessionDirectory(header.cwd);
      if (header.type !== "session" || header.version !== 4 || header.id !== id || (indexedCwd && indexedCwd !== cwd)) continue;
      if ((header.delegationDepth !== undefined && header.delegationDepth !== 0)
        || header.parentSession !== undefined) continue;
      const scope = source ? await dshScope(source, cwd, header.isSeeded === true, matches, signal) : undefined;
      if (streamSnapshot && current && current !== streamSnapshot.scopeCwd) continue;
      if (!streamSnapshot && (!scope || (current && current !== scope.cwd))) continue;
      const recent = streamSnapshot?.recent ?? recentLines(dshMessages(source!, scope!.ranges, scope!.seedEnd), this.count, this.scrubber);
      if (!recent.length) continue;
      let opening = streamSnapshot?.opening;
      if (!streamSnapshot) {
        for (const { role, content } of dshMessages(source!, scope!.ranges, scope!.seedEnd, false)) {
          if (role !== "user") continue;
          opening = messageLine(this.scrubber, role, content);
          if (opening) break;
        }
      }
      // Some v4 sidecars have no title at all. Match the visible window title
      // against the opening user turn before falling back to an arbitrary
      // project session. This is only a hint and never crosses repositories.
      if (!titleMatch) titleMatch = dshPromptMatch(opening?.slice("user: ".length), hints);
      const chunk = { id: this.id, text: withOpeningGoal(recent, opening) };
      if (!titleMatch) {
        if (strict) continue;
        return chunk;
      }
      // Strict advisor requests accept only a verified exact title or key. A
      // loose substring is useful for the ordinary brief but cannot identify
      // which same-project conversation is active.
      if (strict && titleMatch < 2) continue;
      const userTurns = streamSnapshot?.userTurns ?? recentLines((function* () {
        for (const message of dshMessages(source!, scope!.ranges, scope!.seedEnd)) {
          if (message.role === "user") yield message;
        }
      })(), 24, this.scrubber).map(line => line.slice(6));
      const matched = { ...chunk, activeThreadId: id,
        threadMatch: titleMatch >= 3 ? "key" as const : titleMatch === 2 ? "exact" as const : "loose" as const,
        userTurns };
      if (hasDraft) {
        if (!strict) return matched;
        strictMatches++;
        strictMatch = matched;
        continue;
      }
      let assistant = streamSnapshot?.lastAssistant;
      let advisorLastAssistant = streamSnapshot?.advisorLastAssistant ?? "";
      let replyHistory = streamSnapshot?.replyHistory;
      if (!streamSnapshot) {
        const dialogueMessages = [...dshMessages(source!, scope!.ranges, scope!.seedEnd, false)];
        const scrubber = this.scrubber;
        replyHistory = recentLines(dialogueMessages.toReversed(), 32, scrubber);
        // Keep a separate strict-advisor answer. It is present only when the
        // latest meaningful turn ends in an assistant response after a user
        // turn; otherwise an earlier answer must not be reused as current.
        let latestRole: "user" | "assistant" | undefined;
        let currentTurnHasUser = false;
        let advisorAssistantContent: unknown;
        for (const message of dialogueMessages) {
          latestRole = message.role === "user" ? "user" : "assistant";
          if (message.role === "user") currentTurnHasUser = true;
          else if (currentTurnHasUser) advisorAssistantContent = message.content;
          if (message.role === "assistant") assistant = assistantTail(message.content, scrubber);
        }
        advisorLastAssistant = strict && latestRole === "assistant" && advisorAssistantContent !== undefined
          ? advisorAssistantExcerpt(advisorAssistantContent, scrubber) : "";
      }
      const dialogue = replyHistory ?? [];
      const messages = dialogue.filter(line => line.startsWith("user: ") || line.startsWith("assistant: "));
      const result = { ...matched, lastAssistant: assistant, recentDialogue: recentDialogue(dialogue),
        ...(strict ? {
          advisorLastAssistant,
          threadFingerprint: transcriptFingerprint(messages.slice(-12), "prompt-tab-deepseek-thread-v1"),
        } : {}) };
      if (!strict) return result;
      strictMatches++;
      strictMatch = result;
    }
    return strict && strictMatches === 1 ? strictMatch : undefined;
  }
}

async function dshScope(
  source: string[], initial: string | undefined, seeded: boolean,
  matches: ReturnType<typeof repoMatcher>, signal: AbortSignal,
) {
  const ranges: { start: number; end: number }[] = [];
  let cwd = initial;
  let inRepo = await matches(cwd);
  let start = 1;
  let seedEnd = seeded ? source.length : 0;
  let changes = 0;
  for (let index = 1; index < source.length; index++) {
    const line = source[index];
    if (!line.includes("working-directory/change") && !line.includes("session/end-seed")) continue;
    const row = json(line);
    if (row.type === "working-directory/change") {
      if (++changes > 128 || signal.aborted) return;
      if (inRepo) ranges.push({ start, end: index });
      cwd = sessionDirectory(object(row.data).cwd);
      inRepo = await matches(cwd);
      start = index + 1;
    }
    if (seeded && row.type === "session/end-seed" && object(row.data).inherited === true) seedEnd = index;
  }
  if (inRepo) ranges.push({ start, end: source.length });
  return { ranges, seedEnd, cwd };
}

function* dshMessages(
  source: string[], ranges: { start: number; end: number }[], seedEnd: number, newestFirst = true,
) {
  for (const { start, end } of newestFirst ? ranges.toReversed() : ranges) {
    const first = Math.max(start, seedEnd + 1);
    for (let offset = 0; offset < end - first; offset++) {
      const index = newestFirst ? end - 1 - offset : first + offset;
      const row = json(source[index]);
      const data = object(row.data);
      if (row.type === "user/message" && data.role === "user") {
        yield { role: "user", content: contents(data.content).filter(value => object(value).type === "text") };
      }
      const assistant = object(data.message);
      if (row.type === "assistant/message" && assistant.role === "assistant") {
        yield { role: "assistant", content: contents(assistant.content).filter(value => object(value).type === "text") };
      }
    }
  }
}
