import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { redact } from "./privacy";

/**
 * Local-only user-journey fixture for the locked advisor replay.
 *
 * Safe default: without PROMPTTAB_REPLAY_LOCAL=1 it does not inspect history.
 * With opt-in it prints only anonymous checks. Add PROMPTTAB_REPLAY_VERBOSE=1
 * to print additionally redacted evidence excerpts; it never prints paths,
 * project names, thread IDs, credentials, or raw dialogue.
 */

const root = resolve(import.meta.dir, "../..");
const home = homedir();
const lockPath = join(root, "build/fact-review-private/sample-lock.json");
const statePath = join(home, ".codex/state_5.sqlite");
const enginePath = join(root, "build/PromptTab.app/Contents/Helpers/PromptTabEngine");
const sourceEntry = join(root, "engine/src/index.ts");
const localOptIn = process.env.PROMPTTAB_REPLAY_LOCAL === "1";
const sourceOptIn = process.env.PROMPTTAB_REPLAY_SOURCE === "1";
const verbose = process.env.PROMPTTAB_REPLAY_VERBOSE === "1";
const safe = (value: string, limit = 180) => sanitize(redact(value)).slice(0, limit);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const sqlQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;

process.on("uncaughtException", () => { console.log(JSON.stringify({ status: "ERROR_REDACTED" })); process.exit(1); });
process.on("unhandledRejection", () => { console.log(JSON.stringify({ status: "ERROR_REDACTED" })); process.exit(1); });

type LockRow = { hash: string; project: string; at: string };
type Target = { index: number; cwd: string; threadId: string; rollout: string; prefix: string; source: string; cutoffMs: number };
type MatchedWindow = { index: number; cutoffMs: number; project: string; hash: string };
type CandidateRow = { cwd: string; threadId: string; rollout: string; windows: MatchedWindow[] };
type DbRow = Record<string, unknown>;

function blocked(reason: string): never {
  console.log(JSON.stringify({ status: "BLOCKED", reason }));
  process.exit(2);
}

if (!localOptIn) blocked("explicit_local_opt_in_required");
if (sourceOptIn && basename(process.execPath).toLowerCase() !== "bun") blocked("bun_required_for_source_mode");

try {
  const stateInfo = await stat(statePath);
  if (!stateInfo.isFile() || stateInfo.nlink !== 1) blocked("local_input_invalid");
  if (!sourceOptIn) {
    const engineInfo = await stat(enginePath);
    if (!engineInfo.isFile() || engineInfo.nlink !== 1) blocked("local_input_invalid");
  }
} catch { blocked("local_input_unavailable"); }
async function sourceFingerprint(sourceRoot: string) {
  const files: string[] = [];
  async function collect(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await collect(path);
      else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(path);
    }
  }
  await collect(sourceRoot);
  files.sort();
  const hash = createHash("sha256");
  for (const path of files) {
    hash.update(relative(sourceRoot, path)); hash.update("\0");
    hash.update(await readFile(path)); hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

const engineFingerprint = sourceOptIn
  ? await sourceFingerprint(join(root, "engine/src"))
  : createHash("sha256").update(await readFile(enginePath)).digest("hex").slice(0, 16);

const locks = JSON.parse(await readFile(lockPath, "utf8")) as LockRow[];
if (!Array.isArray(locks) || locks.length !== 10 || locks.some(row => !/^[a-f0-9]{16}$/u.test(row.hash)
  || typeof row.project !== "string" || typeof row.at !== "string")) blocked("lock_invalid");

function parseLocalTime(value: string) {
  const match = value.match(/^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/u);
  if (!match) return NaN;
  return Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}+08:00`);
}

const lockTimes = locks.map(row => parseLocalTime(row.at));
if (lockTimes.some(time => !Number.isFinite(time))) blocked("lock_time_invalid");
const shortHash = (threadId: string, timestampMs: number, project: string) =>
  createHash("sha256").update(`${threadId}|${timestampMs}|${project}`).digest("hex").slice(0, 16);

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.flatMap(part => {
    const block = part && typeof part === "object" ? part as Record<string, unknown> : {};
    return typeof block.text === "string" ? [block.text]
      : typeof block.output_text === "string" ? [block.output_text]
      : typeof block.input_text === "string" ? [block.input_text] : [];
  }).join("\n");
}

function jsonRows(source: string) {
  return source.split("\n").flatMap(line => {
    try { return line ? [JSON.parse(line) as Record<string, unknown>] : []; }
    catch { return []; }
  });
}

function localPath(path: string) {
  const sessions = [join(home, ".codex/sessions"), join(home, ".codex/archived_sessions")];
  return sessions.some(base => path.startsWith(base + sep)) && !path.includes("\0") ? path : undefined;
}

const db = new Database(statePath, { readonly: true });
const rows = db.query("SELECT id,cwd,rollout_path FROM threads WHERE archived=0 AND source='vscode' AND attached_thread_parent_id IS NULL").all() as DbRow[];
db.close();
const targets = new Map<number, Target>();
const identityLabels: string[] = [];
const candidateRows: CandidateRow[] = [];
const lockOwners = new Map<number, string>();

// The lock only exposes a second-resolution time. Match the lock hash against
// every millisecond in its narrow window using index IDs first; do not open a
// rollout until this in-memory prefilter has selected its thread.
for (const row of rows) {
  const cwd = typeof row.cwd === "string" ? row.cwd : "";
  const id = typeof row.id === "string" ? row.id : "";
  if (!cwd || !id) continue;
  const windows: MatchedWindow[] = [];
  for (let index = 0; index < locks.length; index++) {
    const lock = locks[index];
    for (let delta = -1_500; delta <= 1_500; delta++) {
      const cutoffMs = lockTimes[index] + delta;
      if (shortHash(id, cutoffMs, lock.project) !== lock.hash) continue;
      if (windows.some(window => window.index === index)) blocked("lock_duplicate_match");
      const owner = lockOwners.get(index);
      if (owner && owner !== id) blocked("lock_duplicate_match");
      lockOwners.set(index, id);
      windows.push({ index, cutoffMs, project: lock.project, hash: lock.hash });
      break;
    }
  }
  if (!windows.length) continue;
  const path = typeof row.rollout_path === "string" ? localPath(row.rollout_path) : undefined;
  if (!path) continue;
  candidateRows.push({ cwd, threadId: id, rollout: path, windows });
}

for (const candidateRow of candidateRows) {
  const { cwd, threadId: id, rollout: path, windows } = candidateRow;
  identityLabels.push(basename(cwd));
  let source: string;
  try {
    const info = await stat(path);
    if (!info.isFile() || info.nlink !== 1) continue;
    const actual = await realpath(path);
    if (actual !== path) continue;
    source = await readFile(path, "utf8");
  } catch { continue; }
  const lines = source.split("\n");
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    let record: Record<string, unknown>;
    try { record = JSON.parse(lines[lineIndex]); } catch { continue; }
    const payload = record.payload && typeof record.payload === "object" ? record.payload as Record<string, unknown> : {};
    if (record.type !== "response_item" || payload.type !== "message" || payload.role !== "assistant") continue;
    const timestampMs = Date.parse(String(record.timestamp));
    if (!Number.isFinite(timestampMs)) continue;
    for (const candidate of windows) {
      if (timestampMs !== candidate.cutoffMs) continue;
      if (shortHash(id, timestampMs, candidate.project) !== candidate.hash) continue;
      if (targets.has(candidate.index)) blocked("lock_duplicate_match");
      targets.set(candidate.index, {
        index: candidate.index, cwd, threadId: id, rollout: path,
        prefix: lines.slice(0, lineIndex + 1).join("\n") + "\n",
        source: textOf(payload.content), cutoffMs: timestampMs,
      });
    }
  }
}
if (targets.size !== locks.length) blocked("lock_target_not_found");

const identityTokens = [...new Set(identityLabels.filter(value => value.length >= 3))]
  .sort((a, b) => b.length - a.length);
function sanitize(input: string) {
  let value = input.replace(/\r\n?/gu, " ").replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, "");
  value = value.replace(/!?(?:\[[^\]\n]{1,180}\])\([^\n)]*\)/gu, "[链接]");
  value = value.replace(/https?:\/\/[^\s<>"'，。；：)）]+/giu, "[链接]");
  value = value.replace(/(?:\/(?:Users|home)\/|[A-Za-z]:\\)[^\s<>"'，。；：)）]+/gu, "[路径]");
  value = value.replace(/\b(?:[\w.-]+\/){1,}[\w.@+-]+\b/gu, "[路径]");
  value = value.replace(/\b[\w.-]+\.(?:md|mdx|json|jsonl|txt|html?|css|tsx?|jsx?|swift|py|sh|xml|ya?ml|toml|csv|xlsx?|docx?|pptx?|pdf|png|jpe?g|webp|svg|gif|mp4|zip|glb|blend|sqlite|log|env|app|plist)\b/giu, "[文件]");
  value = value.replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu, "[邮箱]");
  value = value.replace(/[0-9a-f]{32,}/giu, "[标识]").replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/giu, "[标识]");
  value = value.replace(/#\d+\b/gu, "[编号]");
  value = value.replace(/`[^`\n]{1,160}`/gu, "[代码]");
  for (const token of identityTokens) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    value = value.replace(new RegExp(escaped, "giu"), "[项目]");
  }
  const publicTerms = new Set(["Codex", "Claude", "Code", "GitHub", "Hugging", "Face", "README", "Cloud", "Three", "Blender", "Windows", "macOS", "Linux", "GPT", "PR", "DeepSeek", "Flex", "Fluent", "Apple", "AI", "API", "PE"]);
  value = value.replace(/\b[A-Z][A-Za-z0-9]*(?:[A-Z][A-Za-z0-9]*)*\b/gu, token => publicTerms.has(token) ? token : "[名称]");
  return value.replace(/\s+/gu, " ").trim();
}

function splitSentences(source: string) {
  return source.split(/(?<=[。！？!?])|\n/gu).map(part => part.trim()).filter(Boolean);
}

function originalEvidence(source: string) {
  const lines = source.split(/\r?\n/gu).map(line => line.trim()).filter(Boolean);
  const clean = lines.filter(line => !/^!?\[[^\]]*\]\([^)]*\)$/.test(line) && !/^!\[/.test(line));
  const first = clean.slice(0, 3);
  const last = clean.slice(-3);
  const table = clean.filter(line => line.includes("|")).slice(0, 3);
  const sentences = splitSentences(source).filter(line => !/^!?\[[^\]]*\]\([^)]*\)$/.test(line) && !/^!\[/.test(line));
  const key = sentences.find(line => /(?:结论|尚未|还没|等待|缺的是|缺少|授权|无法|不能|切回|丢|漏|优先|我最推荐|我建议|必须|仍待)/u.test(line))
    ?? sentences[0] ?? "";
  const keyIndex = lines.findIndex(line => line.includes(key.slice(0, 18)));
  const location = keyIndex >= 0 && keyIndex < 3 ? "head" : keyIndex >= Math.max(0, lines.length - 3) ? "tail"
    : table.some(line => line.includes(key.slice(0, 18))) ? "table" : "body";
  return { excerpt: safe(key, 180), location, head: safe(first.join(" "), 120), tail: safe(last.join(" "), 120), table: table.length ? safe(table.join(" "), 120) : "" };
}

async function sqlite(args: string[]) {
  const child = spawn("/usr/bin/sqlite3", args, { stdio: ["ignore", "ignore", "pipe"] });
  const code = await new Promise<number>(resolve => child.once("exit", value => resolve(value ?? 1)));
  if (code !== 0) throw new Error("sqlite_snapshot_failed");
}

async function callEngine(target: Target) {
  const runDir = await mkdtemp(join(tmpdir(), "prompttab-replay-advisor-"));
  const isolatedHome = join(runDir, "home");
  const isolatedRepo = join(runDir, "repo");
  const support = join(isolatedHome, "Library/Application Support/PromptTab");
  const copiedRollout = join(isolatedHome, ".codex", relative(join(home, ".codex"), target.rollout));
  const copiedDb = join(isolatedHome, ".codex/state_5.sqlite");
  let child: ReturnType<typeof spawn> | undefined;
  let socket: ReturnType<typeof createConnection> | undefined;
  try {
    await mkdir(isolatedRepo, { recursive: true });
    await mkdir(dirname(copiedRollout), { recursive: true }); await mkdir(support, { recursive: true });
    // Keep project adapters out of this historical replay. Only the cutoff
    // transcript is copied; today's project files cannot affect the result.
    const isolatedPrefix = target.prefix.replaceAll(target.cwd, isolatedRepo);
    await writeFile(copiedRollout, isolatedPrefix, { mode: 0o600 });
    await sqlite([statePath, `.backup ${sqlQuote(copiedDb)}`]);
    await sqlite([copiedDb, `DELETE FROM threads WHERE id <> ${sqlQuote(target.threadId)}; UPDATE threads SET cwd=${sqlQuote(isolatedRepo)}, rollout_path=${sqlQuote(copiedRollout)} WHERE id=${sqlQuote(target.threadId)};`]);
    const env = { ...process.env, HOME: isolatedHome, BASE_URL: "", API_KEY: "", MODEL: "", COMPLETION_MODEL: "", PROMPT_TAB_APP_SOCKET: "1" };
    child = sourceOptIn
      ? spawn(process.execPath, ["--no-env-file", sourceEntry, "--parent-stdin"], { cwd: root, env, stdio: ["pipe", "ignore", "ignore"] })
      : spawn(enginePath, ["--parent-stdin"], { cwd: root, env, stdio: ["pipe", "ignore", "ignore"] });
    const socketPath = join(support, "app.sock");
    for (let attempt = 0; attempt < 250; attempt++) {
      try {
        socket = createConnection(socketPath);
        await new Promise<void>((resolve, reject) => { socket!.once("connect", resolve); socket!.once("error", reject); });
        break;
      } catch { socket?.destroy(); socket = undefined; await wait(20); }
    }
    if (!socket) throw new Error("engine_socket_timeout");
    const response = await new Promise<string>((resolve, reject) => {
      let buffer = ""; const timer = setTimeout(() => reject(new Error("rpc_timeout")), 20_000);
      socket!.on("data", chunk => { buffer += chunk.toString(); const end = buffer.indexOf("\n"); if (end < 0) return; clearTimeout(timer); resolve(buffer.slice(0, end)); socket!.end(); });
      socket!.once("error", error => { clearTimeout(timer); reject(error); });
      socket!.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "advisor.read", params: { repoPath: isolatedRepo, sessionKey: target.threadId, appBundle: "com.openai.codex" } }) + "\n");
    });
    const parsed = JSON.parse(response) as { result?: Record<string, unknown> };
    if (!parsed.result) throw new Error("rpc_error");
    return parsed.result;
  } finally {
    socket?.destroy(); child?.stdin?.end();
    if (child) await new Promise<void>(resolve => { const timer = setTimeout(() => { child!.kill("SIGTERM"); resolve(); }, 1_500); child!.once("exit", () => { clearTimeout(timer); resolve(); }); });
    await rm(runDir, { recursive: true, force: true });
  }
}

const results: Record<string, unknown>[] = [];
let replayFailed = false;
for (const [index, target] of [...targets.entries()].sort(([a], [b]) => a - b)) {
  try {
    const result = await callEngine(target);
    if (result.threadStatus !== "matched" || result.threadId !== target.threadId) throw new Error("thread_identity_mismatch");
    const progress = typeof result.progress === "string" ? safe(result.progress) : "";
    const next = typeof result.next === "string" ? safe(result.next) : "";
    const reply = typeof result.reply === "string" ? safe(result.reply) : "";
    const nonPlaceholderNext = Boolean(next && !/^现在还不好判断(?:，|,)/u.test(next));
    const row: Record<string, unknown> = {
      case: index + 1, checks: { cutoff: true, threadMatched: result.threadStatus === "matched", localOnly: true, cloudDisabled: true, projectContextIsolated: true },
      original: { location: originalEvidence(target.source).location },
      progressPresent: Boolean(progress), replyPresent: Boolean(reply), nonPlaceholderNext,
    };
    if (verbose) Object.assign(row, { original: originalEvidence(target.source), progress, visibleSuggestion: { next, reply, replyWhy: typeof result.replyWhy === "string" ? safe(result.replyWhy) : "" } });
    results.push(row);
  } catch { replayFailed = true; results.push({ case: index + 1, checks: { cutoff: true, threadMatched: false, localOnly: true, cloudDisabled: true, projectContextIsolated: true }, status: "ERROR_REDACTED" }); }
}

const status = replayFailed || results.length !== locks.length ? "FAIL" : "PASS";
console.log(JSON.stringify({ status, engine: sourceOptIn ? "workspace_source" : "packaged_local", sourceMode: sourceOptIn, engineFingerprint, evidenceOnly: true, sources: ["locked_cutoff_transcript", "isolated_project_context"], cases: results.length, results }, null, verbose ? 2 : 0));
if (status !== "PASS") process.exitCode = 1;
