import { Database } from "bun:sqlite";
import { lstat, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fragments, unmatched, viewportScore, visibleSession, type CardSessionQuery, type CardMatch, type CardOther, type CardSnapshot } from "./card-session";
import { countUserMessages, filterMessages, readCodexTranscript, sessionIdOf } from "./session-card";
import { isEnv, object, parseObject, readBytes, repoMatcher, sessionDirectory, withRegularFile } from "./session-files";

function normalizeExactTitle(value: string) {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

async function* sessionFiles(root: string, depth: number): AsyncGenerator<string> {
  try {
    if (isEnv(root) || !(await lstat(root)).isDirectory() || isEnv(await realpath(root))) return;
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (isEnv(entry.name)) continue;
      const path = join(root, entry.name);
      if (entry.isDirectory() && depth > 0) yield* sessionFiles(path, depth - 1);
      if (entry.isFile() && (entry.name.endsWith(".jsonl") || entry.name.endsWith(".jsonl.zst"))) yield path;
    }
  } catch {
    // Session files may rotate during collection.
  }
}

async function pathStamp(path: string): Promise<string> {
  if (isEnv(path)) return "";
  try {
    const { ino, mtimeMs, ctimeMs, size } = await lstat(path);
    return [ino, mtimeMs, ctimeMs, size].join(":");
  } catch { return ""; }
}

function statIfPresent(path: string) {
  return lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
}

type CodexThread = { id: string; rollout_path: string | null; title: string | null; name: string | null };
const codexThreadId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

type CardThread = CodexThread & { cwd: string; indexName?: string };

function codexCardTitle(value?: string) {
  return normalizeExactTitle(value ?? "").replace(/\s+[—–-]\s+codex$/u, "").trim();
}

function cardThreadTitles(thread: CardThread) {
  return [thread.indexName, thread.name, thread.title].map(value => typeof value === "string" ? value.trim() : "");
}

function matchingCardThreads(threads: CardThread[], hint: string) {
  if (!hint) return threads;
  const names = threads.map(thread => ({ thread, titles: cardThreadTitles(thread).map(normalizeExactTitle) }));
  // First compare current display names, then the stored name and opening question.
  for (const field of [0, 1, 2]) {
    const hits = names.filter(({ titles }) => (field === 0 ? titles[0] || titles[1] : titles[field]) === hint);
    if (hits.length) return hits.map(hit => hit.thread);
  }
  // A clipped prefix can span multiple aliases. Keep all hits for disambiguation.
  const prefix = hint.replace(/\.{3,}$/u, "").trimEnd();
  if (!prefix || (prefix === hint && prefix.length < 3)) return [];
  return names.filter(({ titles }) => titles.some(title => title.startsWith(prefix))).map(hit => hit.thread);
}

// A read-only SQLite connection can still create or update the live WAL shared-memory file.
// Give SQLite only private, stable copies of the database and WAL, never the original paths.
async function cardIndexSnapshot(state: string, signal: AbortSignal, explicit?: string) {
  const wal = state + "-wal";
  const journal = state + "-journal";
  const directory = await mkdtemp(join(tmpdir(), "prompt-tab-index-"));
  try {
    const copy = join(directory, "state.sqlite");
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      if (await statIfPresent(journal)) return;
      const before = await Promise.all([pathStamp(state), pathStamp(wal)]);
      for (const suffix of ["", "-wal"]) {
        if (suffix && !before[1]) {
          await rm(copy + suffix, { force: true });
          continue;
        }
        const data = await withRegularFile(state + suffix, async (file, info) => {
          if (info.size > 128 * 1024 * 1024) return;
          const bytes = await readBytes(file, info.size);
          if (bytes.length === info.size) return bytes;
        });
        if (!data || signal.aborted) return;
        await writeFile(copy + suffix, data, { mode: 0o600 });
      }
      if (await statIfPresent(journal) || before[0] !== await pathStamp(state) || before[1] !== await pathStamp(wal)) continue;
      using db = new Database(copy, { readonly: true });
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
      const columns = new Set(db.query("PRAGMA table_info(threads)").all().map(row => object(row).name));
      if (!["id", "cwd", "source", "archived"].every(column => columns.has(column))) return;
      const fields = ["rollout_path", "title", "name"].map(key => columns.has(key) ? key : "NULL AS " + key);
      const order = ["updated_at_ms", "updated_at", "recency_at_ms", "recency_at", "id"]
        .filter(key => columns.has(key)).map(key => key + " DESC").join(", ");
      const parent = columns.has("attached_thread_parent_id") ? " AND attached_thread_parent_id IS NULL" : "";
      const sql = `SELECT id, cwd, ${fields.join(", ")} FROM threads WHERE archived = 0
        AND instr(lower(source), 'subagent') = 0 AND lower(trim(source)) <> 'exec'${parent}
        ${explicit ? "AND id = ? COLLATE NOCASE" : ""} ORDER BY ${order}`;
      const threads = db.query<CardThread, string[]>(sql).all(...(explicit ? [explicit] : []));
      // A known but filtered ID may never be revived by a leftover file in sessions/.
      if (explicit && !threads.length && db.query("SELECT 1 FROM threads WHERE id = ? COLLATE NOCASE").get(explicit)) return;
      return threads;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// session_index.jsonl is append-only. A stale or orphaned entry cannot create a candidate.
async function overlayCodexNames(path: string, threads: CardThread[], signal: AbortSignal) {
  const info = await statIfPresent(path);
  if (!info || !threads.length) return;
  const byId = new Map(threads.map(thread => [thread.id.toLowerCase(), thread]));
  const times = new Map<string, number>();
  const content = await withRegularFile(path, async (file, before) => {
    if (before.size > 16 * 1024 * 1024) return;
    const bytes = await readBytes(file, before.size);
    if (bytes.length === before.size && (await file.stat()).ctimeMs === before.ctimeMs) return bytes;
  });
  if (!content || signal.aborted) return;
  for (const line of content.toString("utf8").split("\n")) {
    const row = parseObject(line);
    if (typeof row?.id !== "string" || typeof row.thread_name !== "string") continue;
    const thread = byId.get(row.id.toLowerCase());
    const name = row.thread_name.trim();
    if (!thread || !name) continue;
    const time = typeof row.updated_at === "number" ? row.updated_at : Date.parse(String(row.updated_at)) || 0;
    if (time < (times.get(thread.id) ?? -Infinity)) continue;
    thread.indexName = name;
    times.set(thread.id, time);
  }
}

export class CodexAdapter {
  private readonly sessions: string;
  constructor(private readonly home: string) {
    this.sessions = join(home, ".codex/sessions");
  }

  // Only the card generator opts into transcript contents. An ordinary lookup exposes identity only.
  async resolveCodexSession(repo: string, query: CardSessionQuery, signal: AbortSignal, includeMessages?: false): Promise<CardMatch | CardOther>;
  async resolveCodexSession(repo: string, query: CardSessionQuery, signal: AbortSignal, includeMessages: true): Promise<CardSnapshot | CardOther>;
  async resolveCodexSession(repo: string, query: CardSessionQuery, signal: AbortSignal, includeMessages = false) {
    const budget = AbortSignal.any([signal, AbortSignal.timeout(2_500)]);
    const result = await this.resolveCardThread(repo, query, budget).catch(() => unmatched);
    if (budget.aborted) return unmatched;
    if (includeMessages || result.status !== "matched") return result;
    const { messages, mtimeMs, ...match } = result;
    return match;
  }

  private async resolveCardThread(repo: string, query: CardSessionQuery, signal: AbortSignal): Promise<CardSnapshot | CardOther> {
    if (signal.aborted || !sessionDirectory(repo) || (query.threadId !== undefined && !codexThreadId.test(query.threadId))) return unmatched;
    const ids = new Set((query.sessionKey ?? "").split(/[|:]/u).map(part => part.trim().toLowerCase()).filter(part => codexThreadId.test(part)));
    if (!query.threadId && ids.size > 1) return unmatched;
    const explicit = query.threadId?.toLowerCase() ?? [...ids][0];
    const hint = codexCardTitle(query.sessionTitle);
    const visible = fragments((query.viewportText ?? "").slice(-4_000), part => {
      const label = codexCardTitle(part);
      return !label || label === hint || /^(?:assistant|user|codex|new chat)$/u.test(label);
    });
    if (!explicit && !hint && !visible.size) return unmatched;

    const home = await realpath(this.home);
    const root = join(home, ".codex");
    if (isEnv(root) || await realpath(join(this.home, ".codex")) !== root) return unmatched;
    const state = join(root, "state_5.sqlite");
    const info = await statIfPresent(state);
    if (info && (!info.isFile() || info.nlink !== 1)) return unmatched;
    const rows = info ? await cardIndexSnapshot(state, signal, explicit) : [];
    if (!rows || signal.aborted) return unmatched;
    const matches = repoMatcher(repo);
    const candidates: CardThread[] = [];
    for (const row of rows) {
      if (signal.aborted) return unmatched;
      if (typeof row.id === "string" && codexThreadId.test(row.id) && await matches(sessionDirectory(row.cwd))) candidates.push(row);
    }
    const indexed = rows.length > 0;
    if (explicit && !indexed) {
      // A legacy UUID still needs a unique, in-repo main rollout. An unknown UUID alone cannot unlock a note.
      candidates.push({ id: explicit, cwd: repo, rollout_path: null, title: null, name: null });
    }
    if (!candidates.length || (explicit && candidates.length !== 1)) return unmatched;
    if (indexed) await overlayCodexNames(join(root, "session_index.jsonl"), candidates, signal);
    const pool = explicit ? candidates : matchingCardThreads(candidates, hint);
    if (!pool.length || signal.aborted) return unmatched;

    const sessions = join(root, "sessions");
    let files: Map<string, Set<string>> | undefined;
    const locate = async (thread: CardThread) => {
      let path = thread.rollout_path;
      if (path) {
        if (!sessionDirectory(path) || !basename(path).startsWith("rollout-") || !/\.jsonl(?:\.zst)?$/u.test(path)
          || resolve(path) !== path || !(path.startsWith(sessions + sep) || path.startsWith(this.sessions + sep))) return;
        const fileId = sessionIdOf(path);
        if (codexThreadId.test(fileId) && fileId !== thread.id.toLowerCase()) return;
        path = join(sessions, relative(path.startsWith(sessions + sep) ? sessions : this.sessions, path));
        if (!await statIfPresent(path)) {
          path = path.endsWith(".jsonl") && await statIfPresent(path + ".zst") ? path + ".zst" : null;
        }
      }
      if (!path) {
        if (!files) {
          files = new Map();
          for await (const item of sessionFiles(sessions, 3)) {
            if (signal.aborted) return;
            if (!basename(item).startsWith("rollout-")) continue;
            const id = sessionIdOf(item);
            if (!codexThreadId.test(id)) continue;
            const paths = files.get(id) ?? new Set<string>();
            paths.add(item.replace(/\.zst$/u, ""));
            files.set(id, paths);
          }
        }
        const paths = files.get(thread.id.toLowerCase());
        if (!paths?.size) return null;
        if (paths.size !== 1) return;
        const [plain] = paths;
        path = await statIfPresent(plain) ? plain : plain + ".zst";
      }
      const file = await lstat(path);
      if (!file.isFile() || file.nlink !== 1 || isEnv(path) || await realpath(path) !== path) return;
      return path;
    };

    const inspect = async (thread: CardThread, recentOnly = false): Promise<CardSnapshot | CardOther> => {
      const path = await locate(thread);
      if (path === undefined || signal.aborted) return unmatched;
      const sessionTitle = cardThreadTitles(thread).find(Boolean);
      const identity = { sessionId: thread.id, ...(sessionTitle ? { sessionTitle } : {}) };
      const empty = { status: "unstarted", ...identity } as const;
      if (!path) return indexed ? empty : unmatched;
      const log = await readCodexTranscript(path, signal, {
        matches, indexed, recentOnly, expectedId: thread.id,
      });
      if (!log || signal.aborted) return unmatched;
      const messages = filterMessages(log.messages);
      if (!recentOnly && !countUserMessages(messages)) return empty;
      return { status: "matched", ...identity, path, home: this.home, messages, mtimeMs: log.mtimeMs };
    };
    if (explicit || (hint && pool.length === 1)) return inspect(pool[0]);
    const best = await visibleSession(pool, visible, signal, async thread => {
      const probe = await inspect(thread, true);
      return probe.status === "matched" ? { thread, ...probe } : undefined;
    });
    if (!best || signal.aborted) return unmatched;
    const result = await inspect(best.thread);
    // Don't trust a rotated file or evidence from a turn outside the verified repository.
    return result.status === "matched" && best.path === result.path && best.mtimeMs === result.mtimeMs
      && viewportScore(visible, result.messages) >= Math.max(Math.min(3, visible.size), viewportScore(visible, best.messages))
      ? result : unmatched;
  }
}
