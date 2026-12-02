import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SecretScrubber } from "./scrubber";

export interface ContextChunk { id: string; text: string; tasks?: string[]; progressLine?: string }
export interface ContextAdapter {
  id: string;
  collect(repoPath: string): Promise<ContextChunk>;
  watchPaths(repoPath: string): string[];
  watchStamp?(path: string): Promise<string>;
}

const logLimit = 512 * 1024;
export const isEnv = (path: string) => path.split(sep).some(part => part.toLowerCase().startsWith(".env"));

export async function readPart(path: string, limit: number, tail = false): Promise<string> {
  if (isEnv(path)) return "";
  try {
    if (isEnv(await realpath(path))) return "";
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) return "";
      const start = tail ? Math.max(0, stat.size - limit) : 0;
      const buffer = Buffer.alloc(Math.min(limit, stat.size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const content = buffer.subarray(0, bytesRead).toString("utf8");
      const newline = content.indexOf("\n");
      return start ? newline < 0 ? "" : content.slice(newline + 1) : content;
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

async function* sessionFiles(root: string, depth: number): AsyncGenerator<string> {
  try {
    if (isEnv(root) || !(await lstat(root)).isDirectory() || isEnv(await realpath(root))) return;
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.name.toLowerCase().startsWith(".env")) continue;
      const path = join(root, entry.name);
      if (entry.isDirectory() && depth > 0) yield* sessionFiles(path, depth - 1);
      if (entry.isFile() && entry.name.endsWith(".jsonl")) yield path;
    }
  } catch {
    // Session files may rotate during collection.
  }
}

async function recentFiles(root: string, depth: number) {
  const files: { path: string; modified: number }[] = [];
  for await (const path of sessionFiles(root, depth)) {
    try { files.push({ path, modified: (await lstat(path)).mtimeMs }); } catch { /* Rotated. */ }
  }
  return files.sort((a, b) => b.modified - a.modified || b.path.localeCompare(a.path));
}

type Row = Record<string, unknown>;
export const object = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : {};

function records(source: string): Row[] {
  return source.split("\n").flatMap(line => {
    try { return [object(JSON.parse(line))]; } catch { return []; }
  });
}

export function message(scrubber: SecretScrubber, role: unknown, content: unknown): string[] {
  if (role !== "user" && role !== "assistant") return [];
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap(part => {
        const block = object(part);
        return ["text", "input_text", "output_text"].includes(String(block.type)) && typeof block.text === "string"
          ? [block.text] : [];
      }).join("\n")
    : "";
  const clean = scrubber.scrub(text.trim());
  if (!clean) return [];
  if (clean.length <= 700) return [role + ": " + clean];
  // Preserve the opening request and the constraints or next step often stated at the end.
  const head = clean.slice(0, 240).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
  const tail = clean.slice(-455).replace(/^[\uDC00-\uDFFF]/, "").trimStart();
  return [role + ": " + head + " […] " + tail];
}

const pathspec = [
  ".", ":(exclude,glob,icase).env*", ":(exclude,glob,icase).env*/**",
  ":(exclude,glob,icase)**/.env*", ":(exclude,glob,icase)**/.env*/**",
];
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

export class GitAdapter implements ContextAdapter {
  id = "git";
  constructor(private scrubber = new SecretScrubber()) {}
  watchPaths(repo: string) { return [join(repo, ".git"), join(repo, ".git/index")]; }
  async collect(repo: string): Promise<ContextChunk> {
    const overrides = await withoutGitFilters(repo);
    const worktree = (args: string[]) => overrides ? git(repo, args, overrides) : "";
    const [branch, status, diff, staged, history] = await Promise.all([
      git(repo, ["branch", "--show-current"]),
      worktree(["-c", "core.quotePath=false", "status", "--porcelain", "--no-renames", "--untracked-files=all", "--", ...pathspec]),
      worktree(["diff", "--stat", "--no-renames", "--no-ext-diff", "--no-textconv", "--", ...pathspec]),
      git(repo, ["diff", "--cached", "--stat", "--no-renames", "--no-ext-diff", "--no-textconv", "--", ...pathspec]),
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
  async fingerprint(repo: string) {
    const overrides = await withoutGitFilters(repo);
    const [head, ref, status, index] = await Promise.all([
      git(repo, ["rev-parse", "HEAD"]), git(repo, ["symbolic-ref", "-q", "HEAD"]),
      overrides ? git(repo, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...pathspec], overrides) : "",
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
  return (cwd: string) => {
    const result = matches.get(cwd) ?? belongsToRepo(cwd, repo);
    matches.set(cwd, result);
    return result;
  };
}

export class ClaudeCodeAdapter implements ContextAdapter {
  id = "claude";
  constructor(private home: string, private count = 8, private scrubber = new SecretScrubber()) {}
  watchPaths(repo: string) { return [join(this.home, ".claude/projects", repo.replaceAll("/", "-"))]; }
  async collect(repo: string) {
    if (this.count <= 0) return { id: this.id, text: "" };
    const matches = repoMatcher(repo);
    for (const file of await recentFiles(this.watchPaths(repo)[0], 0)) {
      const text: string[] = [];
      for (const row of records(await readPart(file.path, logLimit, true))) {
        if (row.type !== "user" && row.type !== "assistant") continue;
        const cwd = sessionDirectory(row.cwd);
        if (!cwd || !await matches(cwd)) continue;
        const payload = object(row.message);
        text.push(...message(this.scrubber, payload.role ?? row.type, payload.content));
      }
      if (text.length) return { id: this.id, text: text.slice(-this.count).join("\n") };
    }
    return { id: this.id, text: "" };
  }
}

export class CodexAdapter implements ContextAdapter {
  id = "codex";
  constructor(private home: string, private count = 8, private scrubber = new SecretScrubber()) {}
  watchPaths() { return [join(this.home, ".codex/sessions")]; }
  async collect(repo: string) {
    if (this.count <= 0) return { id: this.id, text: "" };
    const matches = repoMatcher(repo);
    for (const { path } of await recentFiles(this.watchPaths()[0], 3)) {
      if (!basename(path).startsWith("rollout-")) continue;
      const source = await readPart(path, logLimit, true);
      const messages: string[] = [];
      let scoped = false;
      let previousSource: string | undefined;
      // A truncated tail may start in a different turn from the original session.
      for (const row of records(source)) {
        const payload = object(row.payload);
        if (row.type === "session_meta" || row.type === "turn_context" || row.cwd !== undefined) {
          const cwd = sessionDirectory(payload.cwd ?? row.cwd);
          scoped = cwd !== undefined && await matches(cwd);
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
        const [line] = message(this.scrubber, role, content);
        if (!line) continue;
        // A turn can contain both representations, or only an event while it is still in progress.
        if (previousSource && previousSource !== row.type && messages.at(-1) === line) {
          previousSource = undefined;
          continue;
        }
        messages.push(line);
        previousSource = row.type;
      }
      if (messages.length) return { id: this.id, text: messages.slice(-this.count).join("\n") };
    }
    return { id: this.id, text: "" };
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
