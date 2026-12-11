import { Database } from "bun:sqlite";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { SecretScrubber } from "./scrubber";

type ThreadMatch = "key" | "exact" | "loose" | "recent";
export interface ContextChunk {
  id: string; text: string; tasks?: string[]; progressLine?: string; activeThreadId?: string; threadMatch?: ThreadMatch;
  userTurns?: string[]; recentDialogue?: string; lastAssistant?: string;
}

/** Optional per-request session hint, shared with the front end over JSON-RPC. */
export interface SessionContext {
  sessionKey?: string;
  sessionTitle?: string;
  appBundle?: string;
  /** Text currently in the user's input field. */
  draftText?: string;
  /** Other visible chat text. Older clients may still include the draft here. */
  viewportText?: string;
  verificationAnswer?: string;
  supportsVerification?: boolean;
}

export interface ContextAdapter {
  id: string;
  collect(repoPath: string, session?: SessionContext): Promise<ContextChunk>;
  watchPaths(repoPath: string): string[];
  watchStamp?(path: string, repoPath?: string, session?: SessionContext): Promise<string>;
}

function normalizeTitle(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

export function titleHints(values: unknown[], minimum: number) {
  return values.filter((value): value is string => typeof value === "string")
    .map(normalizeTitle).filter(title => title.length >= minimum);
}

export const containsTitle = (title: string, hint: string) => title.includes(hint) || hint.includes(title);
export const sessionKeySuffix = (session?: SessionContext) => session?.sessionKey?.split("|").at(-1);
const minTitleLength = 4;

// The window can show a truncated title, and a rollout may use the first message as its title.
function titleMatches(candidate: unknown, hints: string[]) {
  if (typeof candidate !== "string") return false;
  const title = normalizeTitle(candidate.slice(0, 400));
  return title.length >= minTitleLength && hints.some(hint => containsTitle(title, hint));
}

const appBundles: [RegExp, string][] = [
  [/deepseek/, "deepseek-harness"],
  [/codex|openai/, "codex"],
  [/claude|anthropic/, "claude"],
  [/windsurf|devin/, "devin"],
  [/^com\.todesktop\.230313mzl4w4u92$/, "cursor"],
];

const transcriptIds = new Set(["codex", "claude", "deepseek-harness", "devin"]);
export const isTranscript = (id: string) => transcriptIds.has(id);

export function activeAppId(session?: SessionContext) {
  const bundle = session?.appBundle?.toLowerCase();
  return bundle ? appBundles.find(([pattern]) => pattern.test(bundle))?.[1] : undefined;
}

export const mayReadSession = (id: string, count: number, app?: string) => !(count <= 0 || (app && app !== id));

const logLimit = 512 * 1024;
const rolloutScanLimit = 8 * 1024 * 1024;
const rolloutOutputLimit = 32 * 1024 * 1024;
// Allow for Zstandard framing overhead on incompressible rollouts.
const rolloutInputLimit = rolloutOutputLimit + 1024 * 1024;
export const isEnv = (path: string) => path.split(sep).some(part => part.toLowerCase().startsWith(".env"));

export async function readPart(path: string, limit: number, tail = false): Promise<string> {
  return await withLogReader(path, false, async read => (await read(limit, tail)).text) ?? "";
}

type LogWindow = { text: string; truncated: boolean };
type LogReader = (limit: number, tail: boolean) => Promise<LogWindow>;

function logWindow(buffer: Buffer, truncated: boolean): LogWindow {
  if (!truncated) return { text: buffer.toString("utf8"), truncated };
  const newline = buffer.indexOf(0x0a);
  return { text: newline < 0 ? "" : buffer.toString("utf8", newline + 1), truncated };
}

// Reject links and special files before letting an adapter read from the descriptor.
export async function withRegularFile<T>(
  path: string, read: (handle: FileHandle, info: Stats) => Promise<T>,
): Promise<T | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (info.isFile() && info.nlink === 1) return await read(handle, info);
  } finally {
    await handle.close();
  }
}

export async function readBytes(handle: FileHandle, size: number, offset = 0) {
  const buffer = Buffer.alloc(size);
  const { bytesRead } = await handle.read(buffer, 0, size, offset);
  return buffer.subarray(0, bytesRead);
}

async function withLogReader<T>(
  path: string, indexedRollout: boolean, consume: (read: LogReader) => Promise<T>,
): Promise<T | undefined> {
  if (isEnv(path)) return;
  try {
    const actual = await realpath(path);
    if (isEnv(actual) || (indexedRollout && actual !== path)) return;
    return await withRegularFile(path, async (handle, { size }) => {
      const compressed = indexedRollout && path.endsWith(".jsonl.zst");
      if (compressed && size > rolloutInputLimit) return;
      const source = compressed ? zstdDecompressSync(await readBytes(handle, size), { maxOutputLength: rolloutOutputLimit }) : undefined;
      const length = source?.length ?? size;
      return await consume(async (limit, tail) => {
        const start = tail ? Math.max(0, length - limit) : 0;
        const bytes = source?.subarray(start, start + limit) ?? await readBytes(handle, Math.min(limit, size), start);
        return logWindow(bytes, start > 0);
      });
    });
  } catch {
    return;
  }
}

async function* sessionFiles(root: string, depth: number, includeCompressed: boolean): AsyncGenerator<string> {
  try {
    if (isEnv(root) || !(await lstat(root)).isDirectory() || isEnv(await realpath(root))) return;
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (isEnv(entry.name)) continue;
      const path = join(root, entry.name);
      if (entry.isDirectory() && depth > 0) yield* sessionFiles(path, depth - 1, includeCompressed);
      if (entry.isFile() && (entry.name.endsWith(".jsonl") || (includeCompressed && entry.name.endsWith(".jsonl.zst")))) yield path;
    }
  } catch {
    // Session files may rotate during collection.
  }
}

async function recentFiles(root: string, depth: number, includeCompressed = false) {
  const files: { path: string; modified: number }[] = [];
  for await (const path of sessionFiles(root, depth, includeCompressed)) {
    try { files.push({ path, modified: (await lstat(path)).mtimeMs }); } catch { /* Rotated. */ }
  }
  return files.sort((a, b) => b.modified - a.modified || b.path.localeCompare(a.path));
}

type Row = Record<string, unknown>;
export const object = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : {};

export function parseObject(source: string) {
  try { return object(JSON.parse(source)); } catch { return; }
}

const records = (source: string): Row[] => source.split("\n").flatMap(line => parseObject(line) ?? []);

const ansiEscape = /\u001B\[[0-9;?]*[A-Za-z]/gu;
const toolPayload = /\{\s*"(?:command|cmd|tool|tool_name|toolName|function|functions|arguments|args|input|parameters|shell)"\s*:[\s\S]{0,4000}?\}/gu;
const shellEcho = /^[ \t]*(?:\$|%|❯|➜)[ \t].*$/gmu;

const markdownEmphasis = /\*\*|__|~~/gu;
const markdownPrefix = /^[ \t]*(?:#{1,6}[ \t]+|[*+-][ \t]+|>[ \t]?)/gmu;

export function denoise(text: string) {
  return text
    .replace(ansiEscape, "")
    .replace(toolPayload, " ")
    .replace(shellEcho, " ")
    // Markdown emphasis and list/heading markers read as noise in a one-line HUD status.
    .replace(markdownPrefix, "")
    .replace(markdownEmphasis, "")
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function messageText(content: unknown) {
  return typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap(part => {
        const block = object(part);
        return ["text", "input_text", "output_text"].includes(String(block.type)) && typeof block.text === "string"
          ? [block.text] : [];
      }).join("\n")
    : "";
}

export const transcriptTurns = (text: string) => text.split(/^(?=(?:user|assistant): )/mu);

function tailText(text: string, limit: number) {
  return text.trim().slice(-limit).replace(/^[\uDC00-\uDFFF]/u, "").trimStart();
}

export function assistantTail(content: unknown, scrubber: SecretScrubber) {
  const clean = scrubber.scrub(messageText(content)).replace(ansiEscape, "").replace(toolPayload, " ")
    .replace(shellEcho, " ").replace(/\r\n?/gu, "\n");
  return tailText(clean, 600);
}

const explicitOption = /^(?:[A-D][.、)）:：]|(?:方案|选项)\s*[一二三四五六七八九十\dA-D])/iu;
const numberedOption = /^(?:[1-9][.、)）:：]\s*|[（(][1-9][)）]\s*)\S/u;
const alternative = /(?:推荐[^。！？]{1,100}[；;][^。！？]{0,20}备选|\boption [A-D1-9]\b)/iu;
const confirmation = /(?:待(?:你|您)?确认|需要(?:你|您)(?:来)?(?:确认|决定|选择|拍板|补充)|请(?:你|您)?(?:确认|选择|决定)|(?:等|由)(?:你|您)(?:来)?(?:确认|决定|选择|拍板)|needs? (?:your )?(?:confirmation|approval)|please (?:confirm|choose|decide)|waiting for (?:your )?(?:confirmation|approval))/iu;
const failure = /(?:失败|报错|异常退出|编译错误|无法(?:启动|连接|构建|运行)|\b(?:error|exception|failed|failure|timed? out|timeout|ENOENT|EACCES|ECONNREFUSED)\b)/iu;
const noFailure = /(?:\b0\s*(?:errors?|failed|failures?)\b|\b(?:no|without)\s+(?:errors?|failures?)\b|(?:没有|无|零|0\s*(?:项|个)?\s*)(?:错误|报错|失败))/giu;

export function extractIntentTriad(transcript: string): { problem?: string; action?: string; goal?: string } {
  const turns = transcriptTurns(transcript);
  const users = turns.filter(turn => turn.startsWith("user: ")).map(turn => turn.slice(6));
  // An adapter may supply plain text. In role-tagged text, take evidence only from the user.
  const source = users.length ? users.slice(-3).join("\n") : turns.some(turn => turn.startsWith("assistant: ")) ? "" : transcript;
  const triad: ReturnType<typeof extractIntentTriad> = {};
  for (const part of source.split(/[\n。！？；;]+|[，,](?=\s*(?:我|已经|已經|试过|試過|想|希望|目标|目標|验证|驗證|I\b))/u).reverse()) {
    const text = [...part.trim()].slice(0, 200).join("");
    const action = /(?:试过|試過|尝试了|嘗試了|改了|修改了|跑了|运行了|執行了|执行了|\b(?:tried|changed|ran|edited|tested)\b)/iu.test(text);
    const goal = /(?:想(?:要|确认|確認|修|查|看|知道|弄清|验证|驗證)|希望|目标|目標|(?:要|请|請|先|再|来|來)验证|(?:要|請|先|再|來)驗證|^验证|^驗證|\b(?:want to|would like to|goal is|please (?:fix|verify|confirm)|verify|confirm the cause)\b)/iu.test(text);
    if (!triad.action && action) triad.action = text;
    if (!triad.goal && goal) triad.goal = text;
    if (!triad.problem && !goal && (failure.test(text.replace(noFailure, ""))
      || /(?:乱码|亂碼|卡住|崩溃|崩潰|空白|黑屏|没反应|沒反應|不生效|打不开|打不開|\b(?:crashes?|stuck|broken|blank screen)\b)/iu.test(text))) triad.problem = text;
    if (triad.problem && triad.action && triad.goal) break;
  }
  return triad;
}

export function lastTurnChunk(reply: string, scrubber: SecretScrubber): ContextChunk | undefined {
  const tail = assistantTail(reply, scrubber);
  if (!tail) return;
  const lines = tail.split("\n").map(line => line.trim().replace(/^(?:(?:#{1,6}|[-*+>])\s+)+/u, "")
    .replace(markdownEmphasis, "").trim()).filter(Boolean);
  const numbered = lines.filter(line => numberedOption.test(line));
  const points = new Set<string>();
  for (const line of lines.slice(-3)) {
    const prose = line.replace(/\]\([^\n]*?\)/gu, "]");
    const question = [...prose.matchAll(/[^。！？?!]*[？?]/gu)].at(-1)?.[0].trim();
    if (question && /[\p{L}\p{N}]/u.test(question)) points.add(question);
  }
  for (const line of lines) {
    if (explicitOption.test(line) || alternative.test(line) || numbered.length > 1 && numberedOption.test(line)
      || confirmation.test(line) || failure.test(line.replace(noFailure, ""))) points.add(line);
  }
  const pending = [...points].slice(0, 6).map(point => "- " + [...point].slice(0, 140).join(""));
  return { id: "last_turn", text: ["AI 最后说的\n" + tail, ...(pending.length ? ["等你回应的点\n" + pending.join("\n")] : [])].join("\n\n") };
}

/** Keep the last five user-led exchanges, including assistant messages between them. */
export function recentDialogue(lines: string[]) {
  let start = lines.length;
  let users = 0;
  let length = 0;
  while (start > 0) {
    const line = lines[start - 1];
    if (length + line.length + 1 > 6_000 || isCodexGoal(line) && users === 5) break;
    if (isCodexGoal(line)) users++;
    length += line.length + 1;
    start--;
  }
  if (start > 0 && users === 5) {
    while (start < lines.length && !isCodexGoal(lines[start])) start++;
  }
  return lines.slice(start).join("\n");
}

export function messageLine(scrubber: SecretScrubber, role: unknown, content: unknown) {
  if (role !== "user" && role !== "assistant") return;
  const clean = denoise(scrubber.scrub(messageText(content)));
  if (!clean) return;
  if (clean.length <= 700) return role + ": " + clean;
  // Preserve the opening request and the constraints or next step often stated at the end.
  const head = clean.slice(0, 240).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
  const tail = clean.slice(-455).replace(/^[\uDC00-\uDFFF]/, "").trimStart();
  return role + ": " + head + " […] " + tail;
}

export function withOpeningGoal(recent: string[], opening?: string) {
  if (!opening || recent.find(line => line.startsWith("user: ")) === opening) return recent.join("\n");
  const goal = opening.slice("user: ".length).replace(/\s+/gu, " ");
  return [`opening_goal: ${goal}`, ...recent].join("\n");
}

const codexInternalMessage = /^user: <(environment_context|turn_aborted)>[\s\S]*<\/\1>$/u;
// denoise strips leading Markdown heading markers, so these predicates must accept both forms.
const codexInjectedInstructions = /^user: #?\s*AGENTS\.md instructions(?: for [^\n]+)?\s+<INSTRUCTIONS>/u;
const isCodexMetadata = (line: string) => codexInternalMessage.test(line) || codexInjectedInstructions.test(line);
const isCodexGoal = (line: string) => line.startsWith("user: ") && !isCodexMetadata(line);

const pathspec = [
  ".", ":(exclude,glob,icase).env*", ":(exclude,glob,icase).env*/**",
  ":(exclude,glob,icase)**/.env*", ":(exclude,glob,icase)**/.env*/**",
];
const gitStatus = ["status", "--porcelain", "--no-renames", "--untracked-files=all"];
const gitDiff = ["--stat", "--no-renames", "--no-ext-diff", "--no-textconv", "--", ...pathspec];
const recentDiffOptions = ["--no-renames", "--no-ext-diff", "--no-textconv", "--relative"];
const generatedPath = /(?:^|\/)(?:node_modules|dist|build|\.build|out|coverage|vendor|target|\.next|generated|__generated__)(?:\/|$)/iu;
const lockPath = /(?:^|\/)(?:[^/]+\.lock(?:b)?|[^/]+-lock\.(?:json|yaml|yml)|npm-shrinkwrap\.json|Package\.resolved|go\.sum)$/iu;
const maxDiffFileBytes = 128 * 1024;
export const recentChangesLimit = 1500;

type ChangedFile = { path: string; blobs: Set<string>; staged: boolean; unstaged: boolean };

function changedFiles(diffs: string[]) {
  const files = new Map<string, ChangedFile>();
  diffs.forEach((diff, index) => {
    const fields = diff.split("\0");
    for (let offset = 0; offset + 1 < fields.length; offset += 2) {
      const path = fields[offset + 1];
      const entry = fields[offset].match(/^:(\d+) (\d+) ([a-f\d]+) ([a-f\d]+) [AMDT]$/u);
      if (!entry || !path || isEnv(path) || generatedPath.test(path) || lockPath.test(path)
        || !entry.slice(1, 3).every(mode => /^(?:100[67]\d\d|000000)$/u.test(mode))) continue;
      const file = files.get(path) ?? { path, blobs: new Set(), staged: false, unstaged: false };
      if (index === 0) file.staged = true;
      else file.unstaged = true;
      for (const blob of entry.slice(3)) if (/[^0]/u.test(blob)) file.blobs.add(blob);
      files.set(path, file);
    }
  });
  return [...files.values()];
}

function effectiveDiffLines(patch: string, scrubber: SecretScrubber) {
  if (/[\u0000\uFFFD]/u.test(patch)) return [];
  const firstHunk = patch.search(/^@@ /mu);
  if (firstHunk === -1) return [];
  const lines = scrubber.scrub(patch.slice(firstHunk)).split("\n");
  return lines.filter(line => {
    if (!/^[+-]/u.test(line)) return false;
    const content = line.slice(1).trim();
    return content && !/^[{}()[\],;]+$/u.test(content.replace(/\s/gu, ""))
      && !/^(?:import(?:\s|\{|\*)|from\s+\S+\s+import\b|@import\b|#\s*include\b)/u.test(content);
  }).map(line => line[0] + " " + line.slice(1).trim());
}

function selectDiffLines(lines: string[]) {
  if (lines.length <= 12) return lines;
  // Reserve space for both sides of a rewrite before filling any remaining slots.
  const changed = lines.filter(line => line.startsWith("+")).length;
  const removals = Math.min(lines.length - changed, Math.max(6, 12 - changed));
  let remainingAdds = 12 - removals;
  let remainingRemovals = removals;
  return lines.filter(line => line.startsWith("+") ? remainingAdds-- > 0 : remainingRemovals-- > 0);
}
const gitEnvironment = { ...process.env };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_NAMESPACE", "API_KEY"]) {
  delete gitEnvironment[key];
}

async function gitOutput(repo: string, args: string[], overrides: string[] = []) {
  if (isEnv(repo) || isEnv(await realpath(repo).catch(() => repo))) return;
  try {
    const child = Bun.spawn(["git", "--no-optional-locks", "-c", "core.fsmonitor=false", ...overrides, "-C", repo, ...args],
      { env: gitEnvironment, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => child.kill(9), 5_000);
    try {
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let output = "";
      let bytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > 64 * 1024) {
          child.kill(9);
          await reader.cancel();
          return { code: -1, output };
        }
        output += decoder.decode(value, { stream: true });
      }
      return { code: await child.exited, output: output + decoder.decode() };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return;
  }
}

async function git(repo: string, args: string[], overrides?: string[]) {
  const result = await gitOutput(repo, args, overrides);
  return result?.code === 0 ? result.output : "";
}

async function withoutGitFilters(repo: string) {
  const config = await gitOutput(repo, ["config", "--null", "--name-only", "--get-regexp", String.raw`^filter\..*\.(clean|process|required)$`]);
  if (!config || (config.code !== 0 && config.code !== 1)) return;
  return config.output.split("\0").filter(Boolean).flatMap(key => ["-c", key + (key.endsWith(".required") ? "=false" : "=")]);
}

async function repoRoot(repo: string) {
  const root = !isEnv(repo) ? await realpath(repo).catch(() => undefined) : undefined;
  return root && !isEnv(root) ? root : undefined;
}

async function readRepoFile(root: string, name: string, limit: number) {
  const path = join(root, name);
  // Reject symlinked parent directories as well as symlinked files.
  return await realpath(path).catch(() => undefined) === path ? readPart(path, limit) : "";
}

const hasScript = (script: unknown): script is string => typeof script === "string" && Boolean(script.trim());

function packageTest(text: string) {
  const manifest = parseObject(text);
  const script = object(manifest?.scripts).test;
  if (!hasScript(script) || /^echo ["']?Error: no test specified/i.test(script.trim())) return;
  const manager = typeof manifest?.packageManager === "string" && manifest.packageManager.match(/^(bun|pnpm|yarn|npm)@/)?.[1];
  return manager === "bun" ? "bun run test" : `${manager || "npm"} test`;
}

function pythonTest(text: string) {
  if (!text) return;
  let tools: Row;
  try { tools = object(object(Bun.TOML.parse(text)).tool); } catch { return; }
  if (hasScript(object(object(tools.poe).tasks).test)) return "poe test";
  if (hasScript(object(object(tools.pdm).scripts).test)) return "pdm run test";
  const hatchDefault = object(object(object(tools.hatch).envs).default);
  if (hasScript(object(hatchDefault.scripts).test)) return "hatch run test";
}

export class GitAdapter implements ContextAdapter {
  id = "git";
  constructor(private scrubber = new SecretScrubber()) {}
  watchPaths(repo: string) { return [join(repo, ".git"), join(repo, ".git/index")]; }
  async collect(repo: string): Promise<ContextChunk> {
    if (!await git(repo, ["rev-parse", "--git-dir"])) return { id: this.id, text: "" };
    const overrides = await withoutGitFilters(repo);
    const worktree = (args: string[]) => overrides ? git(repo, args, overrides) : "";
    const [branch, status, diff, staged, history] = await Promise.all([
      git(repo, ["branch", "--show-current"]),
      worktree(["-c", "core.quotePath=false", ...gitStatus, "--", ...pathspec]),
      worktree(["diff", ...gitDiff]),
      git(repo, ["diff", "--cached", ...gitDiff]),
      git(repo, ["log", "-n", "5", "--no-show-signature", "--no-notes", "--no-patch", "--encoding=UTF-8", "--format=%h %s"]),
    ]);
    const commits = history.trimEnd().split("\n").map(line =>
      this.scrubber.scrub(line).slice(0, 240).replace(/[\uD800-\uDBFF]$/, ""));
    return { id: this.id, text: [
      "branch: " + (this.scrubber.scrub(branch.trim()) || "(detached or unavailable)"),
      "status:\n" + this.scrubber.scrub(status).trimEnd().slice(0, 1800),
      "diff --stat:\n" + this.scrubber.scrub(diff).trim().slice(0, 1000),
      "staged diff --stat:\n" + this.scrubber.scrub(staged).trim().slice(0, 1000),
      "recent commits:\n" + commits.join("\n"),
    ].join("\n") };
  }

  async recentChanges(repo: string): Promise<ContextChunk> {
    const id = "recent_changes";
    const root = await repoRoot(repo);
    if (!root || !await git(root, ["rev-parse", "--git-dir"])) return { id, text: "" };
    const overrides = await withoutGitFilters(root);
    const readDiff = (staged: boolean, args: string[]) => staged || overrides
      ? git(root, ["diff", ...(staged ? ["--cached"] : []), ...recentDiffOptions, ...args], staged ? undefined : overrides)
      : "";
    const inventory = ["--raw", "--no-abbrev", "-z", "--", ...pathspec];
    const files = changedFiles(await Promise.all([readDiff(true, inventory), readDiff(false, inventory)]));
    const ranked = await Promise.all(files.map(async file => {
      const path = resolve(root, file.path);
      if (!path.startsWith(root + sep)) return;
      const info = await lstat(path).catch(() => undefined);
      if (info && (!info.isFile() || info.size > maxDiffFileBytes || await realpath(path).catch(() => undefined) !== path)) return;
      return { ...file, modified: info?.mtimeMs ?? 0 };
    }));
    const sections: string[] = [];
    for (const file of ranked.filter(file => file !== undefined)
      .sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path))) {
      const sizes = await Promise.all([...file.blobs].map(blob => git(root, ["cat-file", "-s", blob])));
      if (sizes.some(size => !size.trim() || Number(size) > maxDiffFileBytes)) continue;
      const args = ["--patch", "--no-color", "--unified=0", "--", `:(literal)${file.path}`];
      const patches = await Promise.all([file.staged ? readDiff(true, args) : "", file.unstaged ? readDiff(false, args) : ""]);
      const lines = selectDiffLines([...new Set(patches.flatMap(patch => effectiveDiffLines(patch, this.scrubber)))]);
      if (!lines.length) continue;
      const label = this.scrubber.scrub(file.path).replace(/[\p{Cc}\u2028\u2029]/gu, " ");
      sections.push([label, ...lines].join("\n"));
      if (sections.length === 4) break;
    }
    // Share the budget across files so a long line in one patch cannot hide other files.
    const perFile = sections.length ? Math.floor((recentChangesLimit - 2 * (sections.length - 1)) / sections.length) : 0;
    return { id, text: sections.map(section => section.length <= perFile ? section
      : section.slice(0, perFile - 1).replace(/[\uD800-\uDBFF]$/u, "").trimEnd() + "…").join("\n\n") };
  }
  async testCommand(repo: string) {
    const root = await repoRoot(repo);
    if (!root) return;
    const limit = 64 * 1024;
    const readManifest = async (name: string) => {
      const text = await readRepoFile(root, name, limit + 1);
      return Buffer.byteLength(text) <= limit ? text : "";
    };
    const packageCommand = packageTest(await readManifest("package.json"));
    if (packageCommand) return packageCommand;
    if (/^test[ \t]*:(?!=)(?![^#\n]*=)/m.test(await readManifest("Makefile"))) return "make test";
    return pythonTest(await readManifest("pyproject.toml"));
  }

  async fingerprint(repo: string) {
    if (!await git(repo, ["rev-parse", "--git-dir"])) return "";
    const overrides = await withoutGitFilters(repo);
    const [head, ref, status, index] = await Promise.all([
      git(repo, ["rev-parse", "HEAD"]), git(repo, ["symbolic-ref", "-q", "HEAD"]),
      overrides ? git(repo, [...gitStatus, "-z", "--", ...pathspec], overrides) : "",
      git(repo, ["rev-parse", "--git-path", "index"]),
    ]);
    const changes = await Promise.all(status.split("\0").filter(row => row.length > 3).map(async row => {
      const path = resolve(repo, row.slice(3));
      return path.startsWith(repo + sep) ? await pathStamp(path) : "";
    }));
    return JSON.stringify([head, ref, status, changes, index && await pathStamp(resolve(repo, index.trim()))]);
  }
}

async function pathStamp(path: string): Promise<string> {
  if (isEnv(path)) return "";
  try {
    const { ino, mtimeMs, ctimeMs, size } = await lstat(path);
    return [ino, mtimeMs, ctimeMs, size].join(":");
  } catch { return ""; }
}

export function sessionDirectory(value: unknown): string | undefined {
  return typeof value === "string" && isAbsolute(value) && !value.includes("\0") && !isEnv(value) ? value : undefined;
}

export function repoMatcher(repo: string) {
  const matches = new Map<string, Promise<boolean>>();
  return (cwd: string | undefined) => {
    if (cwd === undefined) return false;
    const result = matches.get(cwd) ?? belongsToRepo(cwd, repo);
    matches.set(cwd, result);
    return result;
  };
}

export class ClaudeCodeAdapter implements ContextAdapter {
  id = "claude";
  constructor(private home: string, private count = 8, private scrubber = new SecretScrubber()) {}
  watchPaths(repo: string) { return [join(this.home, ".claude/projects", repo.replaceAll("/", "-"))]; }
  async collect(repo: string, session?: SessionContext) {
    const empty = { id: this.id, text: "" };
    const app = activeAppId(session);
    if (!mayReadSession(this.id, this.count, app)) return empty;
    const matches = repoMatcher(repo);
    const files = await recentFiles(this.watchPaths(repo)[0], 0);
    const key = sessionKeySuffix(session)?.trim();
    const hasKey = key && codexThreadId.test(key);
    const keyed = hasKey ? files.find(file => basename(file.path, ".jsonl") === key) : undefined;
    if (hasKey && !keyed) return empty;
    const hints = app === this.id ? titleHints([session?.sessionTitle], minTitleLength) : [];
    let fallback: ContextChunk | undefined;
    for (const [index, file] of (keyed ? [keyed] : files).entries()) {
      if (index >= 32 && fallback) break;
      const text: string[] = [];
      let assistant: unknown;
      const tail = records(await readPart(file.path, logLimit, true));
      for (const row of tail) {
        if (row.isMeta === true || row.type !== "user" && row.type !== "assistant") continue;
        const cwd = sessionDirectory(row.cwd);
        if (!await matches(cwd)) continue;
        const payload = object(row.message);
        const line = messageLine(this.scrubber, payload.role ?? row.type, payload.content);
        if (!line) continue;
        text.push(line);
        if (line.startsWith("assistant: ")) assistant = payload.content;
      }
      if (!text.length) continue;
      const chunk = { id: this.id, text: text.slice(-this.count).join("\n") };
      if (keyed || hints.length && await this.matchesTitle(file.path, tail, hints)) {
        return { ...chunk, activeThreadId: basename(file.path, ".jsonl"), threadMatch: keyed ? "key" as const : "loose" as const,
          userTurns: text.filter(line => line.startsWith("user: ")).slice(-24).map(line => line.slice(6)),
          ...(!session?.draftText?.trim() && { recentDialogue: recentDialogue(text), lastAssistant: assistantTail(assistant, this.scrubber) }) };
      }
      if (!hints.length) return chunk;
      fallback ??= chunk;
    }
    return fallback ?? empty;
  }

  private async matchesTitle(path: string, tail: Row[], hints: string[]) {
    const title = tail.findLast(row => row.type === "custom-title")?.customTitle;
    if (titleMatches(title, hints)) return true;
    for (const row of records(await readPart(path, 65_536))) {
      if (row.type !== "user" || row.isMeta === true) continue;
      const line = messageLine(this.scrubber, "user", object(row.message).content);
      if (line) return titleMatches(line.slice(6), hints);
    }
    return false;
  }
}

function statIfPresent(path: string) {
  return lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
}

type CodexThread = { id: string; rollout_path: string | null; title: string | null; name: string | null };
type IndexedCodexThread = CodexThread & { threadMatch: ThreadMatch };
const codexThreadId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type CodexIndex = {
  exec(sql: string): unknown;
  prepare(sql: string): { all(...args: string[]): unknown[]; get(...args: string[]): unknown };
  close(): void;
};

let codexIndexOpener: Promise<(path: string) => CodexIndex> | undefined;
function codexIndex(path: string) {
  codexIndexOpener ??= import("node:sqlite").then(({ DatabaseSync }) => {
    new DatabaseSync(":memory:").close();
    return (filename: string) => new DatabaseSync(filename, { readOnly: true });
  }).catch(() => {
    // Bun 1.3 installations can use the same SQLite engine through its native driver.
    return (filename: string) => new Database(filename, { readonly: true });
  });
  return codexIndexOpener.then(async open => {
    let db: CodexIndex | undefined;
    try {
      db = open(path);
      // SQLite opens lazily: a missing -shm only surfaces on the first statement.
      db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
      return db;
    } catch (error) {
      try { db?.close(); } catch { /* already unusable */ }
      // After Codex checkpoints and closes its WAL database, the -wal/-shm files are gone and a
      // read-only connection cannot recreate them. With no pending WAL the main file is complete,
      // so an immutable snapshot reads the same rows without writing anything.
      const wal = await lstat(path + "-wal").catch(() => undefined);
      if (wal && wal.size > 0) throw error;
      return open(immutableURI(path));
    }
  });
}

function immutableURI(path: string) {
  return "file:" + path.split("/").map(encodeURIComponent).join("/") + "?immutable=1";
}

function selectCodexThread(db: CodexIndex, repo: string, session?: SessionContext): IndexedCodexThread | null {
  db.exec("PRAGMA trusted_schema=OFF");
  const columns = new Set(db.prepare("PRAGMA table_info(threads)").all().map(row => object(row).name));
  const metadata = ["rollout_path", "title", "name"].map(column => columns.has(column) ? column : `NULL AS ${column}`);
  const source = columns.has("source") ? ` AND source <> 'subagent' AND instr(source, '"subagent"') = 0` : "";
  const parent = columns.has("attached_thread_parent_id") ? " AND attached_thread_parent_id IS NULL" : "";
  const query = `SELECT id, ${metadata.join(", ")} FROM threads WHERE cwd = ? AND archived = 0${source}${parent}`;
  const millis = columns.has("recency_at_ms") ? ", recency_at_ms DESC" : "";
  const recency = ` ORDER BY recency_at DESC${millis}, id DESC`;
  const key = sessionKeySuffix(session)?.trim();
  if (key) {
    const exact = db.prepare(query + " AND id = ?").get(repo, key) as CodexThread | undefined;
    if (exact) return { ...exact, threadMatch: "key" };
  }

  const title = normalizeTitle(session?.sessionTitle ?? "");
  const candidates = db.prepare(query + recency + (title ? "" : " LIMIT 1")).all(repo) as CodexThread[];
  if (!candidates.length) return null;
  const exact = title ? candidates.filter(row => [row.name, row.title].some(value => value && normalizeTitle(value) === title)) : [];
  if (exact.length === 1) return { ...exact[0], threadMatch: "exact" };
  if (!exact.length && title.length >= minTitleLength) {
    const loose = candidates.filter(row => [row.name, row.title].some(value => titleMatches(value, [title])));
    if (loose.length === 1) return { ...loose[0], threadMatch: "loose" };
  }
  return { ...candidates[0], threadMatch: "recent" };
}

export class CodexAdapter implements ContextAdapter {
  id = "codex";
  private readonly sessions: string;
  private readonly archivedSessions: string;
  private readonly state: string;
  private readonly sessionDirectories = new Map<string, string | null>();
  constructor(private home: string, private count = 8, private scrubber = new SecretScrubber()) {
    this.sessions = join(home, ".codex/sessions");
    this.archivedSessions = join(home, ".codex/archived_sessions");
    this.state = join(home, ".codex/state_5.sqlite");
  }
  watchPaths() { return [this.sessions]; }

  // Only an absent index permits the legacy rollout search.
  private async indexedThread(repo: string, session?: SessionContext): Promise<IndexedCodexThread | null | undefined> {
    try {
      const info = await statIfPresent(this.state);
      if (!info) return;
      if (!sessionDirectory(repo) || !info.isFile() || info.nlink !== 1) return null;
      const [home, state] = await Promise.all([realpath(this.home), realpath(this.state)]);
      if (isEnv(state) || state !== join(home, ".codex/state_5.sqlite")) return null;

      const db = await codexIndex(state);
      try {
        return selectCodexThread(db, repo, session);
      } finally {
        db.close();
      }
    } catch {
      // The live index may be unavailable during a write or migration. Retry on the next poll.
      return null;
    }
  }

  private async indexedRollout(thread: CodexThread) {
    const roots = [this.sessions, this.archivedSessions];
    const suffix = `-${thread.id}.jsonl`;
    // Codex can associate the same rollout with multiple thread IDs. Trust the indexed path
    // within the session directories, and use the filename ID only when the path is absent.
    let path = thread.rollout_path;
    if (path === null) {
      for (const root of roots) {
        const files = await recentFiles(root, 3, true);
        path = files.find(file => file.path.endsWith(suffix))?.path
          ?? files.find(file => file.path.endsWith(suffix + ".zst"))?.path ?? null;
        if (path) break;
      }
    }
    const indexedPath = path;
    if (!indexedPath || !sessionDirectory(indexedPath) || !roots.some(root => indexedPath.startsWith(root + sep))
      || !basename(indexedPath).startsWith("rollout-") || !/\.jsonl(?:\.zst)?$/u.test(indexedPath)) return;
    try {
      const missingPlain = indexedPath.endsWith(".jsonl") && !await statIfPresent(indexedPath);
      const candidate = missingPlain ? indexedPath + ".zst" : indexedPath;
      const [home, actual] = await Promise.all([realpath(this.home), realpath(candidate)]);
      if (!isEnv(actual) && actual === resolve(home, relative(this.home, candidate))
        && roots.some(root => actual.startsWith(resolve(home, relative(this.home, root)) + sep))) return actual;
    } catch {
      // The indexed path may have rotated or may no longer exist.
    }
  }

  /**
   * Only sessions whose cwd belongs to this repository feed the fingerprint, so another project's
   * Codex activity cannot force this repository to recompute.
   */
  async watchStamp(path: string, repo?: string, session?: SessionContext) {
    if (!mayReadSession(this.id, this.count, activeAppId(session))) return "";
    if (repo) {
      const thread = await this.indexedThread(repo, session);
      if (thread === null) return "[]";
      if (thread) {
        const rollout = await this.indexedRollout(thread);
        return JSON.stringify([thread.id, rollout, rollout && await pathStamp(rollout)]);
      }
    }
    const files = await recentFiles(path, 3);
    if (!repo) return JSON.stringify(files.map(file => [file.path, file.modified]));
    const matches = repoMatcher(repo);
    const relevant: [string, number][] = [];
    for (const file of files.slice(0, 120)) {
      if (await this.inRepo(file.path, file.modified, matches)) relevant.push([file.path, file.modified]);
    }
    return JSON.stringify(relevant);
  }

  private async inRepo(path: string, modified: number, matches: ReturnType<typeof repoMatcher>) {
    const key = path + "\0" + modified;
    let cwd = this.sessionDirectories.get(key);
    if (cwd === undefined) {
      if (this.sessionDirectories.size > 1_024) this.sessionDirectories.clear();
      const head = await readPart(path, 4_096);
      const newline = head.indexOf("\n");
      const first = records(newline < 0 ? head : head.slice(0, newline))[0];
      cwd = sessionDirectory(object(first?.payload).cwd ?? first?.cwd) ?? null;
      this.sessionDirectories.set(key, cwd);
    }
    return matches(cwd ?? undefined);
  }

  /** Sessions whose title, first user message or rollout id matches the hint come first. */
  private async preferHints(files: { path: string }[], hints: string[], requireMatch: boolean) {
    const matched: string[] = [];
    const rest: string[] = [];
    let probes = 12;
    for (const { path } of files) {
      let hit = titleMatches(basename(path), hints);
      if (!hit && probes > 0) {
        probes--;
        const head = await readPart(path, 65_536);
        for (const row of records(head)) {
          const payload = object(row.payload);
          if (titleMatches(payload.id, hints) || titleMatches(payload.session_id, hints)) hit = true;
          if (row.type === "response_item" && payload.type === "message" && payload.role === "user") {
            const line = messageLine(this.scrubber, "user", payload.content);
            if (!line || !isCodexGoal(line)) continue;
            if (titleMatches(line.slice(6), hints)) hit = true;
            break;
          }
          if (row.type === "event_msg" && payload.type === "user_message" && titleMatches(payload.message, hints)) hit = true;
        }
      }
      (hit ? matched : rest).push(path);
    }
    return requireMatch ? matched : [...matched, ...rest];
  }

  async collect(repo: string, session?: SessionContext): Promise<ContextChunk> {
    const empty = { id: this.id, text: "" };
    const app = activeAppId(session);
    if (!mayReadSession(this.id, this.count, app)) return empty;
    const thread = await this.indexedThread(repo, session);
    if (thread === null) return empty;
    const matches = repoMatcher(repo);
    const paths = thread ? [await this.indexedRollout(thread)] : await this.legacyRollouts(app, session);
    const indexed = Boolean(thread);
    for (const path of paths) {
      if (!path || !basename(path).startsWith("rollout-")) continue;
      const key = sessionKeySuffix(session)?.trim();
      const legacyMatch = key && codexThreadId.test(key) ? { activeThreadId: key, threadMatch: "key" as const }
        : app === this.id && session?.sessionTitle ? { activeThreadId: basename(path), threadMatch: "loose" as const } : undefined;
      const match = thread ? { activeThreadId: thread.id, threadMatch: thread.threadMatch } : legacyMatch;
      const includeReply = Boolean(match && match.threadMatch !== "recent" && !session?.draftText?.trim());
      const transcript = await withLogReader(path, indexed, read => this.transcript(read, matches, indexed, includeReply));
      if (!transcript?.text) continue;
      return { id: this.id, text: transcript.text, ...match,
        ...(match && match.threadMatch !== "recent" && {
          userTurns: transcript.userTurns, ...transcript.replyContext,
        }) };
    }
    return empty;
  }

  private async legacyRollouts(app: string | undefined, session?: SessionContext) {
    const files = await recentFiles(this.sessions, 3);
    const key = sessionKeySuffix(session)?.trim();
    if (key && codexThreadId.test(key)) {
      return files.flatMap(({ path }) => basename(path).endsWith(`-${key}.jsonl`) ? [path] : []);
    }
    const hints = titleHints([session?.sessionTitle, session?.sessionKey], minTitleLength);
    return hints.length ? this.preferHints(files, hints, app === this.id && Boolean(session?.sessionTitle))
      : files.map(file => file.path);
  }

  private async transcript(read: LogReader, matches: ReturnType<typeof repoMatcher>, indexed: boolean, includeReply: boolean) {
    // Tools can crowd the user and the last cwd marker out of the usual tail. Widen the
    // window in that case, using the index as the initial scope only once we stop widening.
    for (let limit = logLimit; ; limit *= 2) {
      const tail = await read(limit, true);
      const canWiden = tail.truncated && limit < rolloutScanLimit;
      const recent: string[] = [];
      let assistant: unknown;
      for await (const { line, content } of this.messages(tail.text, matches, indexed, indexed && !canWiden)) {
        recent.push(line);
        if (line.startsWith("assistant: ")) assistant = content;
      }
      const userCount = recent.filter(isCodexGoal).length;
      if (canWiden && userCount < (includeReply ? 5 : 1)) continue;
      let opening = recent.find(isCodexGoal);
      if (tail.truncated) {
        opening = undefined;
        for await (const { line } of this.messages((await read(logLimit, false)).text, matches, indexed)) {
          if (isCodexGoal(line)) { opening = line; break; }
        }
      }
      return {
        text: withOpeningGoal(recent.slice(-this.count), opening),
        userTurns: recent.filter(isCodexGoal).slice(-24).map(line => line.slice(6)),
        replyContext: includeReply ? { recentDialogue: recentDialogue(recent), lastAssistant: assistantTail(assistant, this.scrubber) } : undefined,
      };
    }
  }

  private async *messages(source: string, matches: ReturnType<typeof repoMatcher>, indexed: boolean, scoped = indexed) {
    let previousSource: string | undefined;
    let previousLine: string | undefined;
    // A truncated tail may start in a different turn from the original session.
    for (const row of records(source)) {
      const payload = object(row.payload);
      if (row.cwd !== undefined || (
        (row.type === "session_meta" || row.type === "turn_context") && (!indexed || payload.cwd !== undefined)
      )) {
        const cwd = sessionDirectory(payload.cwd ?? row.cwd);
        scoped = await matches(cwd);
        if (!scoped) previousSource = undefined;
      }
      if (!scoped) continue;
      let role: unknown;
      let content: unknown;
      if (row.type === "response_item" && payload.type === "message") {
        ({ role, content } = payload);
      } else if (row.type === "event_msg" && (payload.type === "user_message" || payload.type === "agent_message")) {
        role = payload.type === "user_message" ? "user" : "assistant";
        content = payload.message;
      } else continue;
      const line = messageLine(this.scrubber, role, content);
      if (!line || isCodexMetadata(line)) continue;
      // A turn can contain both representations, or only an event while it is still in progress.
      if (previousSource && previousSource !== row.type && previousLine === line) {
        previousSource = undefined;
        continue;
      }
      previousSource = row.type;
      previousLine = line;
      yield { line, content };
    }
  }
}

async function belongsToRepo(cwd: string, repo: string) {
  const root = await realpath(repo).catch(() => resolve(repo));
  let directory = await realpath(cwd).catch(() => resolve(cwd));
  if (isEnv(root) || isEnv(directory)) return false;
  const subpath = relative(root, directory);
  if (subpath === ".." || subpath.startsWith(".." + sep) || isAbsolute(subpath)) return false;
  while (directory !== root) {
    if (await lstat(join(directory, ".git")).catch(() => undefined)) return false;
    directory = dirname(directory);
  }
  return true;
}

const roadmapFiles = ["PLAN.md", "ROADMAP.md", "docs/PLAN.md", "docs/ROADMAP.md", "TODO.md"];

export class RoadmapAdapter implements ContextAdapter {
  readonly id = "roadmap";
  constructor(private scrubber = new SecretScrubber()) {}
  watchPaths(repo: string) { return roadmapFiles.map(name => join(repo, name)); }
  watchStamp(path: string) { return pathStamp(path); }

  async collect(repo: string): Promise<ContextChunk> {
    const root = await repoRoot(repo);
    if (!root) return { id: this.id, text: "" };
    for (const name of roadmapFiles) {
      const body = this.scrubber.scrub(await readRepoFile(root, name, 16_384)).trim();
      if (body) return { id: this.id, text: `${name}\n${[...body].slice(0, 2_000).join("")}` };
    }
    return { id: this.id, text: "" };
  }
}

export class ProgressAdapter implements ContextAdapter {
  id = "progress";
  constructor(private scrubber = new SecretScrubber()) {}
  watchPaths(repo: string) { return ["progress.md", "TODO.md"].map(name => join(repo, name)); }
  async collect(repo: string): Promise<ContextChunk> {
    const [progress, todo] = await Promise.all(this.watchPaths(repo).map(async path =>
      this.scrubber.scrub(await readPart(path, 16_384)).slice(0, 4096)));
    const tasks = todo.split("\n").flatMap(line => {
      const match = line.match(/^\s*(?:[-*+] |\d+\. )(?!\[[xX]\])(?:\[ \]\s*)?(\S.*)$/);
      return match ? [match[1].trim().slice(0, 250)] : [];
    }).slice(0, 3);
    const progressLine = progress.split("\n").map(line => line.trim())
      .find(line => line && !/^(?:#|---+$|```|~~~)/.test(line))
      ?.replace(/^(?:[-*+] |\d+\. )(?:\[[ xX]\]\s*)?/, "");
    return { id: this.id, text: [progress.trim(), todo.trim()].filter(Boolean).join("\n"), tasks, progressLine };
  }
}

export async function watchStamp(path: string): Promise<string> {
  const paths: string[] = [];
  for await (const file of sessionFiles(path, 3)) paths.push(file);
  return JSON.stringify(await Promise.all([path, ...paths.sort()].map(async file => [file, await pathStamp(file)])));
}
