import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants as zstd, createZstdDecompress, zstdDecompressSync } from "node:zlib";
import type { SecretScrubber } from "./scrubber";

/** A bounded, scrubbed user turn from a different Codex conversation. */
export type HistoryTurn = {
  threadId: string;
  project: string;
  date: string;
  text: string;
  /** Which local conversation store supplied this turn. */
  source?: "codex" | "harness";
  /** Exact event time when the source supplied one, for same-day ordering. */
  timestamp?: string;
};

export type AdvisorHistorySource = "codex" | "harness";

type ThreadRow = {
  id: string;
  cwd: string;
  rollout_path: string | null;
  created_at: number;
  archived: number;
};

const threadIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const maxRolloutBytes = 64 * 1024 * 1024;
const rolloutChunkBytes = 256 * 1024;
const maxRolloutLineBytes = 4 * 1024 * 1024;
const maxRolloutStreamInputBytes = 256 * 1024 * 1024;
const maxRolloutStreamOutputBytes = 512 * 1024 * 1024;
const maxTurnChars = 2_400;
const maxTurns = 4_000;
const userMessagePattern = /<codex_internal_context\b[\s\S]*?<\/codex_internal_context>/giu;
const questionReplyPattern = /<send_user_message_question_reply>[\s\S]*?<\/send_user_message_question_reply>/giu;
const environmentPattern = /<environment_context>[\s\S]*?<\/environment_context>/giu;
const localPathPattern = /(?:file:\/\/)?(?:~|\/(?:Users|private\/var|var\/folders|tmp|Volumes))[^\s"'`<>)]*/giu;
const windowsPathPattern = /\b[A-Za-z]:\\[^\s"'`<>)]*/gu;
const privateUrlPattern = /\bhttps?:\/\/(?:localhost|[^\s/]*\.(?:local|internal)|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})[^\s"'`<>),，。；！？]*/giu;
const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu;
const phonePattern = /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/gu;
const secretPhrasePattern = /(?:密码|口令|password|passcode|token|令牌|secret|密钥)\s*(?:是|为|[:=])\s*[^\s,，。；;]+/giu;

function abortRequested(signal?: AbortSignal) {
  return Boolean(signal?.aborted);
}

function projectName(cwd: string) {
  const value = basename(cwd.replace(/[\\/]+$/u, ""));
  return value && value !== "." && value !== "/" ? value.slice(0, 80) : "未命名项目";
}

function dateFrom(value: unknown, fallback: number) {
  const raw = typeof value === "string" || typeof value === "number" ? value : fallback * 1000;
  const date = new Date(typeof raw === "number" ? raw : raw);
  if (!Number.isFinite(date.getTime())) return "未知日期";
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(date).replaceAll("/", "-");
}

function timestampFrom(value: unknown, fallback: number) {
  const raw = typeof value === "string" || typeof value === "number" ? value : fallback * 1000;
  const date = new Date(typeof raw === "number" ? raw : raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function historyTime(turn: HistoryTurn) {
  const value = Date.parse(turn.timestamp ?? turn.date);
  return Number.isFinite(value) ? value : 0;
}

const durableGoalHistory = /(?:核心目标|项目目标|长期目标|目标是|目标为|初衷|愿景|主线|使命|远期目标|长远目标|长期想|my\s+(?:long[- ]term\s+)?goal|mission|i\s+want\s+to\s+build)/iu;
const durableDecisionHistory = /(?:我(?:们)?\s*(?:决定|选定|选择|确认|认可|保留|放弃|停止|暂停|叫停|取消|清除|删掉|不再|先不|暂不|改成|改为|转向|继续用)|就按|先停|先保留|收益不大|不值得|优先|已(?:经)?(?:确认|决定|选定)|(?:作废|撤销|撤回|弃用|不再使用)|choose|selected|decided|keep|stop|pause|cancel|drop|switch|prioriti[sz]e|go with|not worth)/iu;
const durablePreferenceHistory = /(?:我的原则|对我来说|我不想|我不希望|不要(?:再)?|别(?:再)?|my\s+principle|i\s+(?:don't|do not)\s+want|prefer)/iu;
const historyQuestion = /(?:是否|能否|能不能|要不要|为什么|怎么|如何|哪个|哪些|什么|吗|呢|吧)[？?]?$/u;

/** Prefer durable goals and decision changes, then fill the bounded window by recency. */
function historyDurability(turn: HistoryTurn) {
  const text = typeof turn.text === "string" ? turn.text : "";
  if (!text) return 0;
  let score = 0;
  for (const sentence of text.split(/(?<=[。！？!?；;])\s*/u)) {
    if (!sentence || historyQuestion.test(sentence)) continue;
    if (durableGoalHistory.test(sentence)) score = Math.max(score, 4);
    if (durableDecisionHistory.test(sentence)) score = Math.max(score, 5);
    if (durablePreferenceHistory.test(sentence)) score = Math.max(score, 3);
  }
  return score;
}

/** Keep each thread's opening turn and durable changes before filling by recency. */
function boundHistory(turns: HistoryTurn[]) {
  if (turns.length <= maxTurns) return turns;
  const byThread = new Map<string, HistoryTurn[]>();
  for (const turn of turns) {
    const key = `${turn.source ?? "codex"}\u0000${turn.threadId}`;
    byThread.set(key, [...(byThread.get(key) ?? []), turn]);
  }
  const keep = new Set<HistoryTurn>();
  for (const group of byThread.values()) {
    group.sort((left, right) => historyTime(left) - historyTime(right));
    const first = group[0];
    if (first && keep.size < maxTurns) keep.add(first);
  }

  const rest = turns.filter(turn => !keep.has(turn));
  const scored = rest.map(turn => ({ turn, score: historyDurability(turn) }));
  const durable = scored.filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score
      || historyTime(right.turn) - historyTime(left.turn));
  const recent = scored.filter(item => item.score === 0)
    .sort((left, right) => historyTime(right.turn) - historyTime(left.turn));
  for (const item of [...durable, ...recent]) {
    if (keep.size >= maxTurns) break;
    keep.add(item.turn);
  }
  return [...keep].sort((left, right) => historyTime(right) - historyTime(left));
}

function cleanInjectedText(value: string) {
  let text = value.replace(userMessagePattern, "").replace(questionReplyPattern, "").replace(environmentPattern, "");
  if (/^\s*#\s*AGENTS\.md instructions\b/iu.test(text)) {
    const end = text.search(/<\/INSTRUCTIONS>/iu);
    text = end >= 0 ? text.slice(end + "</INSTRUCTIONS>".length) : "";
  }
  const request = text.indexOf("## My request:");
  if (request < 0 && /^\s*#\s*Files (?:mentioned|pasted) by the user:/iu.test(text)) return "";
  if (request >= 0) text = text.slice(request + "## My request:".length);
  return text
    .replace(/<image\b[^>]*>[\s\S]*?<\/image>/giu, "")
    .replace(localPathPattern, "[本机路径]")
    .replace(windowsPathPattern, "[本机路径]")
    .replace(privateUrlPattern, "[私有网址]")
    .replace(emailPattern, "[邮箱]")
    .replace(phonePattern, "[手机号]")
    .replace(secretPhrasePattern, "[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim();
}

function textFromMessage(payload: Record<string, unknown>) {
  if (payload.type !== "message" || payload.role !== "user" || !Array.isArray(payload.content)) return "";
  return payload.content
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .filter(item => item.type === "input_text" && typeof item.text === "string")
    .map(item => item.text as string)
    .join("\n");
}

function scrubTurn(value: string, scrubber: SecretScrubber) {
  const text = cleanInjectedText(value);
  if (!text || /^\s*(?:<heartbeat\b|heartbeat\b)/iu.test(text)) return "";
  // A pasted transcript is not a reliable statement of the user's own intent. Do not make
  // long forwarded assistant/user exchanges part of the durable personal context.
  const roleMarkers = (text.match(/(?:^|\s)(?:user|assistant|system)\s*:/giu) ?? []).length;
  if (roleMarkers >= 2 || /^\s*```(?:text|markdown|json)?\b/iu.test(text)) return "";
  const scrubbed = scrubber.scrub(text).slice(0, maxTurnChars).trim();
  if (!scrubbed || scrubbed === "[REDACTED]") return "";
  return scrubbed;
}

function isSafeRollout(path: string, roots: string[]) {
  const absolute = resolve(path);
  return roots.some(root => {
    const rel = relative(root, absolute);
    return rel === "" || (rel && !rel.startsWith(".." + sep) && rel !== "..");
  });
}

async function filesUnder(root: string, depth = 4): Promise<string[]> {
  if (depth < 0) return [];
  try {
    const entries = await readdir(root, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const path = join(root, entry.name);
      if (entry.isDirectory()) files.push(...await filesUnder(path, depth - 1));
      else if (entry.isFile() && /\.jsonl(?:\.zst)?$/u.test(entry.name)) files.push(path);
    }
    return files;
  } catch {
    return [];
  }
}

type ResolvedRollout = { path: string; fingerprint: string };

async function resolveRollout(row: ThreadRow, roots: string[], bySuffix: Map<string, string>) {
  const candidates: string[] = [];
  if (row.rollout_path) {
    candidates.push(row.rollout_path);
    if (row.rollout_path.endsWith(".jsonl")) candidates.push(row.rollout_path + ".zst");
  }
  candidates.push(bySuffix.get(row.id) ?? "");
  for (const candidate of candidates) {
    if (!candidate || !isSafeRollout(candidate, roots)) continue;
    try {
      const actual = await realpath(candidate);
      if (!isSafeRollout(actual, roots)) continue;
      const info = await stat(actual);
      if (!info.isFile() || info.nlink !== 1
        || (actual.endsWith(".zst") && info.size > maxRolloutStreamInputBytes)) continue;
      return { path: actual, fingerprint: `${row.id}:${row.cwd}:${row.archived}:${actual}:${info.size}:${info.mtimeMs}:${info.ctimeMs}` };
    } catch {
      // Codex can rotate a rollout while it is being read.
    }
  }
  return undefined;
}

type RolloutCollector = {
  consume: (line: string) => void;
  finish: () => HistoryTurn[];
  matchedSession: () => boolean;
};

/**
 * Feed one JSONL record at a time. The hint check keeps large rollouts cheap: most
 * response records are not user messages and never need JSON parsing here.
 */
function rolloutCollector(row: ThreadRow, scrubber: SecretScrubber, seedTurns: HistoryTurn[] = [], sessionMatched = false): RolloutCollector {
  const turns: HistoryTurn[] = [...seedTurns];
  const seen = new Set<string>();
  for (const turn of seedTurns) seen.add(`${projectName(row.cwd)}\u0000${turn.text}`);
  let matchingSession = sessionMatched;
  const consume = (line: string) => {
    if (!line || line.length > maxRolloutLineBytes
      || (!line.includes('"session_meta"')
        && !(line.includes('"type"') && line.includes('"message"')
          && line.includes('"role"') && line.includes('"user"')))) return;
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      const payload = record.payload && typeof record.payload === "object"
        ? record.payload as Record<string, unknown> : undefined;
      if (!payload) return;
      if (record.type === "session_meta") {
        const sessionId = typeof payload.id === "string" ? payload.id
          : typeof payload.session_id === "string" ? payload.session_id : "";
        if (sessionId && sessionId !== row.id) {
          matchingSession = false;
          turns.length = 0;
          seen.clear();
          return;
        }
        matchingSession ||= sessionId === row.id;
        return;
      }
      const text = scrubTurn(textFromMessage(payload), scrubber);
      if (!text) return;
      const key = `${projectName(row.cwd)}\u0000${text}`;
      if (seen.has(key)) return;
      seen.add(key);
      turns.push({ threadId: row.id, project: projectName(row.cwd), date: dateFrom(record.timestamp, row.created_at),
        text, source: "codex", timestamp: timestampFrom(record.timestamp, row.created_at) });
    } catch {
      // A partial or future rollout record is safe to ignore.
    }
  };
  return {
    consume,
    finish: () => matchingSession ? turns : [],
    matchedSession: () => matchingSession,
  };
}

/** Split a byte stream on newlines without retaining an entire long rollout. */
function rolloutLineScanner(consume: (line: string) => void, initialOffset = 0) {
  let pending = Buffer.alloc(0);
  let droppingOversize = false;
  let pendingStart = initialOffset;
  let lastCompleteOffset = initialOffset;
  const push = (chunk: Buffer, offset = lastCompleteOffset) => {
    const sourceStart = pending.length ? pendingStart : offset;
    let source = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    pending = Buffer.alloc(0);
    let start = 0;
    while (start <= source.length) {
      const end = source.indexOf(0x0a, start);
      if (end < 0) {
        const tail = source.subarray(start);
        if (droppingOversize || tail.length > maxRolloutLineBytes) {
          // Do not retain a malformed multi-megabyte JSONL record between chunks.
          droppingOversize = true;
          pending = Buffer.alloc(0);
        } else {
          pending = Buffer.from(tail);
          pendingStart = sourceStart + start;
        }
        return;
      }
      const line = source.subarray(start, end);
      if (!droppingOversize && line.length <= maxRolloutLineBytes) consume(line.toString("utf8"));
      droppingOversize = false;
      lastCompleteOffset = sourceStart + end + 1;
      start = end + 1;
    }
  };
  const finish = () => {
    if (!droppingOversize && pending.length > 0 && pending.length <= maxRolloutLineBytes) {
      consume(pending.toString("utf8"));
    }
    pending = Buffer.alloc(0);
  };
  return { push, finish, resumeOffset: () => lastCompleteOffset };
}

type PlainRolloutScan = {
  kind: "plain";
  fileSize: number;
  resumeOffset: number;
  sessionMatched: boolean;
};

type RolloutRead = {
  turns: HistoryTurn[];
  scan?: PlainRolloutScan;
};

async function scanPlainRollout(path: string, row: ThreadRow, scrubber: SecretScrubber, signal?: AbortSignal,
  startOffset = 0, seedTurns: HistoryTurn[] = [], sessionMatched = false): Promise<RolloutRead> {
  const collector = rolloutCollector(row, scrubber, seedTurns, sessionMatched);
  const scanner = rolloutLineScanner(collector.consume, startOffset);
  const handle = await open(path, "r");
  try {
    const chunk = Buffer.alloc(rolloutChunkBytes);
    let offset = startOffset;
    while (!abortRequested(signal)) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) break;
      scanner.push(chunk.subarray(0, bytesRead), offset);
      offset += bytesRead;
    }
    if (abortRequested(signal)) return { turns: [] };
    scanner.finish();
    return { turns: collector.finish(), scan: { kind: "plain", fileSize: offset,
      resumeOffset: scanner.resumeOffset(), sessionMatched: collector.matchedSession() } };
  } catch {
    return { turns: [] };
  } finally {
    await handle.close();
  }
}

async function* rolloutInput(path: string, signal?: AbortSignal) {
  const handle = await open(path, "r");
  let total = 0;
  try {
    const chunk = Buffer.alloc(rolloutChunkBytes);
    while (!abortRequested(signal)) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxRolloutStreamInputBytes) throw new Error("rollout input limit");
      yield Buffer.from(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
}

async function scanZstdRollout(path: string, row: ThreadRow, scrubber: SecretScrubber, signal?: AbortSignal) {
  const collector = rolloutCollector(row, scrubber);
  const scanner = rolloutLineScanner(collector.consume);
  const decoder = createZstdDecompress();
  let outputBytes = 0;
  decoder.on("data", (chunk: Buffer) => {
    outputBytes += chunk.length;
    if (outputBytes > maxRolloutStreamOutputBytes) {
      decoder.destroy(new Error("rollout output limit"));
      return;
    }
    scanner.push(chunk);
  });
  try {
    await pipeline(Readable.from(rolloutInput(path, signal)), decoder);
    if (abortRequested(signal)) return { turns: [] };
    scanner.finish();
    return { turns: collector.finish() };
  } catch {
    return { turns: [] };
  }
}

async function readRollout(path: string, row: ThreadRow, scrubber: SecretScrubber, signal?: AbortSignal,
  previous?: CachedHistory): Promise<RolloutRead> {
  if (abortRequested(signal)) return { turns: [] };
  try {
    const info = await stat(path);
    if (path.endsWith(".zst")) {
      // Compression ratio is untrusted: a small zstd frame can expand past the in-memory
      // limit. Always decode it through the bounded line scanner instead of guessing from
      // the compressed byte count.
      return scanZstdRollout(path, row, scrubber, signal);
    }
    if (info.size > maxRolloutBytes) {
      const canResume = previous?.scan?.kind === "plain"
        && previous.scan.fileSize < info.size
        && previous.scan.resumeOffset <= previous.scan.fileSize
        && previous.scan.resumeOffset <= info.size
        && previous.scan.sessionMatched;
      return scanPlainRollout(path, row, scrubber, signal,
        canResume ? previous.scan?.resumeOffset : 0,
        canResume ? previous.turns : [], canResume);
    }
    const source = await readFile(path);
    if (abortRequested(signal)) return { turns: [] };
    const collector = rolloutCollector(row, scrubber);
    for (const line of source.toString("utf8").split("\n")) {
      if (abortRequested(signal)) return { turns: [] };
      collector.consume(line);
    }
    return { turns: collector.finish() };
  } catch {
    return { turns: [] };
  }
}

const harnessSessionFile = "session.v4.jsonl.zstd";
const harnessSessionId = /^session-[a-z0-9-]{1,100}$/iu;
const harnessUuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const maxHarnessBytes = 2 * 1024 * 1024;
const maxHarnessOutputBytes = 8 * 1024 * 1024;
const maxHarnessStreamInputBytes = 8 * 1024 * 1024;
const maxHarnessStreamOutputBytes = 32 * 1024 * 1024;
const harnessStreamChunkBytes = 64 * 1024;

type HarnessFile = { path: string; modified: number; fingerprint: string };

async function harnessFiles(root: string, depth = 3): Promise<HarnessFile[]> {
  const files: HarnessFile[] = [];
  async function visit(path: string, level: number) {
    if (level < 0) return;
    try {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) {
          await visit(child, level - 1);
          continue;
        }
        if (!entry.isFile() || entry.name !== harnessSessionFile) continue;
        try {
          const info = await stat(child);
          if (info.nlink !== 1 || info.size > maxHarnessStreamInputBytes) continue;
          files.push({ path: child, modified: info.mtimeMs,
            fingerprint: `${child}:${info.size}:${info.mtimeMs}:${info.ctimeMs}` });
        } catch { /* rotating session */ }
      }
    } catch { /* absent or inaccessible store */ }
  }
  await visit(root, depth);
  return files.sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path));
}

type HarnessSidecar = { path: string; stamp: string; duplicate?: boolean };

async function harnessSidecars(root: string): Promise<Map<string, HarnessSidecar>> {
  const result = new Map<string, HarnessSidecar>();
  async function visit(path: string, level: number) {
    if (level < 0) return;
    try {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) { await visit(child, level - 1); continue; }
        if (!entry.isFile() || !entry.name.endsWith(".json") || basename(path) !== "sessions") continue;
        const id = basename(entry.name, ".json");
        if (harnessSessionId.test(id) || harnessUuid.test(id)) {
          try {
            const info = await stat(child);
            if (info.nlink !== 1) continue;
            const value = { path: child, stamp: `${info.size}:${info.mtimeMs}:${info.ctimeMs}` };
            if (result.has(id)) result.set(id, { ...value, path: "", stamp: "", duplicate: true });
            else result.set(id, value);
          } catch { /* rotating sidecar */ }
        }
      }
    } catch { /* absent or inaccessible store */ }
  }
  await visit(root, 4);
  return result;
}

function harnessText(row: Record<string, unknown>) {
  const data = row.data && typeof row.data === "object" && !Array.isArray(row.data)
    ? row.data as Record<string, unknown> : {};
  const isUser = row.type === "user/message" && data.role === "user";
  if (!isUser || !Array.isArray(data.content)) return "";
  return data.content.map(value => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return "";
    const block = value as Record<string, unknown>;
    return block.type === "text" && typeof block.text === "string" ? block.text : "";
  }).filter(Boolean).join("\n");
}

function harnessPathHome(value?: string) {
  const base = resolve(value || homedir());
  return basename(base) === ".dsh" ? base : join(base, ".dsh");
}

async function harnessMetadata(path: string) {
  try {
    const value = JSON.parse((await readFile(path, { encoding: "utf8" })).slice(0, 256 * 1024)) as Record<string, unknown>;
    const record = value.record && typeof value.record === "object" ? value.record as Record<string, unknown> : {};
    const identity = record.identity && typeof record.identity === "object" ? record.identity as Record<string, unknown> : {};
    const rows = record.rows && typeof record.rows === "object" ? record.rows as Record<string, unknown> : {};
    const subagent = rows.subagent && typeof rows.subagent === "object" ? rows.subagent as Record<string, unknown> : {};
    const val = subagent.val;
    return {
      cwd: typeof identity.cwd === "string" ? sessionProjectPath(identity.cwd) : undefined,
      delegated: Boolean(val && typeof val === "object" && Object.hasOwn(val as object, "identity")),
    };
  } catch { return undefined; }
}

function sessionProjectPath(value: string) {
  return value && !value.includes("\0") ? resolve(value) : undefined;
}

function harnessMessageRows(source: string, header: Record<string, unknown>, scrubber: SecretScrubber,
  fileDate: number, threadId: string): HistoryTurn[] {
  const rows = source.split("\n").map(line => {
    try { return JSON.parse(line) as Record<string, unknown>; } catch { return undefined; }
  }).filter((row): row is Record<string, unknown> => Boolean(row));
  const seeded = header.isSeeded === true;
  let seedEnd = seeded ? rows.length : 0;
  let cwd = sessionProjectPath(typeof header.cwd === "string" ? header.cwd : "") ?? "未命名项目";
  const ranges: { start: number; end: number; project: string }[] = [];
  let start = 1;
  for (let index = 1; index < rows.length; index++) {
    const row = rows[index];
    if (row.type === "session/end-seed" && seeded
      && row.data && typeof row.data === "object" && (row.data as Record<string, unknown>).inherited === true) {
      seedEnd = index;
    }
    if (row.type !== "working-directory/change") continue;
    if (cwd !== "未命名项目") ranges.push({ start, end: index, project: projectName(cwd) });
    const data = row.data && typeof row.data === "object" ? row.data as Record<string, unknown> : {};
    cwd = sessionProjectPath(typeof data.cwd === "string" ? data.cwd : "") ?? "未命名项目";
    start = index + 1;
  }
  if (cwd !== "未命名项目") ranges.push({ start, end: rows.length, project: projectName(cwd) });
  const result: HistoryTurn[] = [];
  for (const range of ranges) {
    for (let index = Math.max(range.start, seedEnd + 1); index < range.end; index++) {
      const row = rows[index];
      const raw = harnessText(row);
      const text = raw ? scrubTurn(raw, scrubber) : "";
      if (!text) continue;
      const value = row.timestamp;
      result.push({ threadId, project: range.project, date: dateFrom(value, fileDate / 1000), text, source: "harness",
        timestamp: timestampFrom(value, fileDate / 1000) });
    }
  }
  return result;
}

async function* harnessStreamInput(path: string, signal?: AbortSignal) {
  const handle = await open(path, "r");
  let total = 0;
  try {
    const chunk = Buffer.alloc(harnessStreamChunkBytes);
    while (!abortRequested(signal)) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxHarnessStreamInputBytes) throw new Error("harness input limit");
      yield Buffer.from(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
}

/**
 * Stream a large Harness transcript while retaining only scrubbed user turns.
 * The ordinary path remains bounded at 2MiB/8MiB; this fallback has its own
 * input/output caps and never builds the decompressed source string.
 */
async function scanHarnessZstd(path: string, threadId: string, scrubber: SecretScrubber,
  fileDate: number, signal?: AbortSignal, expectedCwd?: string): Promise<HistoryTurn[]> {
  const turns: HistoryTurn[] = [];
  let header: Record<string, unknown> | undefined;
  let headerMatchesScope = true;
  let first = true;
  let seeded = false;
  let seedEnded = false;
  let cwd: string | undefined;
  let outputBytes = 0;
  const collector = (line: string) => {
    if (!line || line.length > maxRolloutLineBytes) return;
    let row: Record<string, unknown>;
    try { row = JSON.parse(line) as Record<string, unknown>; } catch { return; }
    if (first) {
      first = false;
      header = row;
      if (row.type !== "session" || row.version !== 4 || row.id !== threadId
        || (row.delegationDepth !== undefined && row.delegationDepth !== 0)
        || row.parentSession !== undefined) return;
      if (expectedCwd && sessionProjectPath(typeof row.cwd === "string" ? row.cwd : "") !== expectedCwd) {
        headerMatchesScope = false;
        return;
      }
      seeded = row.isSeeded === true;
      seedEnded = !seeded;
      cwd = sessionProjectPath(typeof row.cwd === "string" ? row.cwd : "");
      return;
    }
    if (!header || header.type !== "session") return;
    if (row.type === "working-directory/change") {
      const data = row.data && typeof row.data === "object" ? row.data as Record<string, unknown> : {};
      cwd = sessionProjectPath(typeof data.cwd === "string" ? data.cwd : "");
      return;
    }
    if (seeded && row.type === "session/end-seed" && row.data && typeof row.data === "object"
      && (row.data as Record<string, unknown>).inherited === true) {
      seedEnded = true;
      return;
    }
    if (!cwd || !seedEnded) return;
    const raw = harnessText(row);
    const text = raw ? scrubTurn(raw, scrubber) : "";
    if (!text) return;
    const value = row.timestamp;
    turns.push({ threadId, project: projectName(cwd), date: dateFrom(value, fileDate / 1000), text, source: "harness",
      timestamp: timestampFrom(value, fileDate / 1000) });
    // Keep a single file from monopolising the global portfolio history while
    // preserving its opening turn and newest bounded turns.
    if (turns.length > maxTurns) turns.splice(1, 1);
  };
  const scanner = rolloutLineScanner(collector);
  const decoder = createZstdDecompress({ params: { [zstd.ZSTD_d_windowLogMax]: 23 } });
  decoder.on("data", (chunk: Buffer) => {
    outputBytes += chunk.length;
    if (outputBytes > maxHarnessStreamOutputBytes) {
      decoder.destroy(new Error("harness output limit"));
      return;
    }
    scanner.push(chunk);
  });
  try {
    await pipeline(Readable.from(harnessStreamInput(path, signal)), decoder);
    if (abortRequested(signal)) return [];
    scanner.finish();
    return header && header.type === "session" && header.version === 4 && header.id === threadId
      && headerMatchesScope ? turns : [];
  } catch {
    return [];
  }
}

const harnessCache = new Map<string, { fingerprint: string; turns: HistoryTurn[] }>();
const harnessFileListCache = new Map<string, { at: number; files: HarnessFile[] }>();
const harnessSidecarListCache = new Map<string, { at: number; files: Map<string, HarnessSidecar> }>();

async function cachedHarnessFiles(root: string) {
  const now = Date.now();
  const cached = harnessFileListCache.get(root);
  if (cached && now - cached.at < 250) return cached.files;
  const files = await harnessFiles(root);
  harnessFileListCache.set(root, { at: now, files });
  return files;
}

async function cachedHarnessSidecars(root: string) {
  const now = Date.now();
  const cached = harnessSidecarListCache.get(root);
  if (cached && now - cached.at < 250) return cached.files;
  const files = await harnessSidecars(root);
  harnessSidecarListCache.set(root, { at: now, files });
  return files;
}

async function readHarnessHistory(currentThreadId: string, scrubber: SecretScrubber, signal?: AbortSignal, home?: string) {
  if (abortRequested(signal)) return [];
  const root = harnessPathHome(home);
  const sessionsRoot = join(root, "sessions");
  const files = await cachedHarnessFiles(sessionsRoot);
  if (abortRequested(signal)) return [];
  const sidecars = await cachedHarnessSidecars(join(root, "storages"));
  const result: HistoryTurn[] = [];
  for (const file of files) {
    if (abortRequested(signal)) return [];
    const id = basename(resolve(file.path, ".."));
    if ((!harnessSessionId.test(id) && !harnessUuid.test(id)) || id === currentThreadId) continue;
    const metadata = sidecars.get(id);
    if (metadata?.duplicate) continue;
    const info = metadata ? await harnessMetadata(metadata.path) : undefined;
    if (harnessUuid.test(id) && (!info || info.delegated)) continue;
    let cached = harnessCache.get(file.path);
    const fingerprint = `${file.fingerprint}:${metadata?.stamp ?? ""}`;
    if (!cached || cached.fingerprint !== fingerprint) {
      try {
        const infoStat = await stat(file.path);
        let turns: HistoryTurn[] = [];
        if (infoStat.size > maxHarnessBytes) {
          turns = await scanHarnessZstd(file.path, id, scrubber, file.modified, signal, info?.cwd);
        } else {
          try {
            const bytes = await readFile(file.path);
            const source = zstdDecompressSync(bytes, { maxOutputLength: maxHarnessOutputBytes }).toString("utf8");
            const header = JSON.parse(source.split("\n", 1)[0]) as Record<string, unknown>;
            if (header.type === "session" && header.version === 4 && header.id === id
              && (!info?.cwd || sessionProjectPath(typeof header.cwd === "string" ? header.cwd : "") === info.cwd)
              && (header.delegationDepth === undefined || header.delegationDepth === 0)
              && header.parentSession === undefined) {
              turns = harnessMessageRows(source, header, scrubber, file.modified, id);
            }
          } catch {
            // A small compressed frame may still expand beyond the ordinary
            // 8MiB bound; retry through the same bounded stream path.
            turns = await scanHarnessZstd(file.path, id, scrubber, file.modified, signal, info?.cwd);
          }
        }
        cached = { fingerprint, turns };
        if (harnessCache.size > 4096) harnessCache.clear();
        harnessCache.set(file.path, cached);
      } catch { cached = { fingerprint, turns: [] }; }
    }
    for (const turn of cached.turns) {
      result.push(turn);
    }
  }
  return boundHistory(result);
}

function columnSet(db: Database) {
  try {
    return new Set((db.query("PRAGMA table_info(threads)").all() as Array<Record<string, unknown>>)
      .map(row => String(row.name)));
  } catch {
    return new Set<string>();
  }
}

function mainRows(db: Database) {
  const columns = columnSet(db);
  const optional = (name: string, fallback: string) => columns.has(name) ? name : `${fallback} AS ${name}`;
  const filters = ["source IN ('vscode', 'cli')"];
  if (columns.has("thread_source")) filters.push("(thread_source IS NULL OR thread_source = 'user')");
  if (columns.has("agent_path")) filters.push("agent_path IS NULL");
  if (columns.has("agent_role")) filters.push("agent_role IS NULL");
  if (columns.has("attached_thread_parent_id")) filters.push("attached_thread_parent_id IS NULL");
  const query = `SELECT id, cwd, ${optional("rollout_path", "NULL")}, ${optional("created_at", "0")}, ${optional("archived", "0")} FROM threads WHERE ${filters.join(" AND ")} ORDER BY created_at DESC, id DESC`;
  try { return db.query(query).all() as ThreadRow[]; } catch { return []; }
}

type CachedHistory = { fingerprint: string; turns: HistoryTurn[]; scan?: PlainRolloutScan };
const historyCache = new Map<string, Map<string, CachedHistory>>();

function codexRoot(value?: string) {
  const candidate = resolve(value || join(homedir(), ".codex"));
  if (existsSync(join(candidate, "state_5.sqlite"))) return candidate;
  const nested = join(candidate, ".codex");
  return existsSync(join(nested, "state_5.sqlite")) ? nested : candidate;
}

/**
 * Read only user turns from Codex's main conversations. The raw rollout text is never written
 * by this function. It is scrubbed, bounded, and returned in memory for the caller's own prompt.
 */
export async function readPortfolioHistory(
  currentThreadId: string,
  scrubber: SecretScrubber,
  signal?: AbortSignal,
  codexHome?: string,
): Promise<HistoryTurn[]> {
  if (abortRequested(signal) || (currentThreadId && !threadIdPattern.test(currentThreadId))) return [];
  const root = codexRoot(codexHome);
  const state = join(root, "state_5.sqlite");
  let db: Database | undefined;
  try {
    if (!existsSync(state)) return [];
    db = new Database(state, { readonly: true });
    const rows = mainRows(db).filter(row => row.id !== currentThreadId && threadIdPattern.test(row.id));
    db.close();
    db = undefined;
    if (abortRequested(signal) || !rows.length) return [];
    const roots = (await Promise.all([join(root, "sessions"), join(root, "archived_sessions")]
      .map(async path => { try { return await realpath(path); } catch { return undefined; } }))).filter(Boolean) as string[];
    const allFiles = (await Promise.all(roots.map(path => filesUnder(path)))).flat();
    const bySuffix = new Map<string, string>();
    for (const path of allFiles) {
      const name = basename(path);
      const match = name.match(/-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl(?:\.zst)?$/iu);
      if (match && !bySuffix.has(match[1])) bySuffix.set(match[1], path);
    }
    const cached = historyCache.get(root) ?? new Map<string, CachedHistory>();
    const currentIds = new Set(rows.map(row => row.id));
    for (const id of cached.keys()) if (!currentIds.has(id)) cached.delete(id);
    historyCache.set(root, cached);
    const result: HistoryTurn[] = [];
    const globalSeen = new Set<string>();
    for (let index = 0; index < rows.length; index++) {
      if (abortRequested(signal)) return [];
      const resolved = await resolveRollout(rows[index], roots, bySuffix);
      if (resolved) {
        let turns = cached.get(rows[index].id);
        if (!turns || turns.fingerprint !== resolved.fingerprint) {
          const next = await readRollout(resolved.path, rows[index], scrubber, signal, turns);
          if (abortRequested(signal)) return [];
          turns = { fingerprint: resolved.fingerprint, turns: next.turns, scan: next.scan };
          cached.set(rows[index].id, turns);
        }
        for (const turn of turns.turns) {
          const key = `${turn.project}\u0000${turn.date}\u0000${turn.text}`;
          if (!globalSeen.has(key)) { globalSeen.add(key); result.push(turn); }
        }
      } else cached.delete(rows[index].id);
      if (index % 8 === 7) await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  return boundHistory(result);
  } catch {
    try { db?.close(); } catch { /* already closed */ }
    return [];
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

/**
 * Read the bounded user-authored history available to the portfolio advisor.
 * The source is explicit so a Codex window cannot accidentally make Harness
 * transcripts look like the current conversation. Both stores are read-only,
 * scrubbed, and cached by file fingerprint.
 */
export async function readAdvisorHistory(
  threadId: string,
  scrubber: SecretScrubber,
  signal?: AbortSignal,
  source: AdvisorHistorySource = "codex",
  historyHome?: string,
): Promise<HistoryTurn[]> {
  if (abortRequested(signal)) return [];
  if (source === "harness") return readHarnessHistory(threadId, scrubber, signal, historyHome);
  return readPortfolioHistory(threadId, scrubber, signal, historyHome);
}

/** Read both stores while excluding only the active store's current thread. */
export async function readCombinedAdvisorHistory(
  threadId: string,
  scrubber: SecretScrubber,
  signal?: AbortSignal,
  source: AdvisorHistorySource = "codex",
  historyHome?: string,
): Promise<HistoryTurn[]> {
  if (abortRequested(signal)) return [];
  const [codex, harness] = await Promise.all([
    source === "codex" ? readPortfolioHistory(threadId, scrubber, signal, historyHome)
      : readPortfolioHistory("", scrubber, signal, historyHome),
    source === "harness" ? readHarnessHistory(threadId, scrubber, signal, historyHome)
      : readHarnessHistory("", scrubber, signal, historyHome),
  ]);
  if (abortRequested(signal)) return [];
  const seen = new Set<string>();
  const merged = [...codex, ...harness]
    .sort((left, right) => (right.timestamp ?? right.date).localeCompare(left.timestamp ?? left.date))
    .filter(turn => {
      const key = `${turn.source ?? "codex"}\u0000${turn.threadId}\u0000${turn.project}\u0000${turn.timestamp ?? turn.date}\u0000${turn.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return boundHistory(merged);
}
