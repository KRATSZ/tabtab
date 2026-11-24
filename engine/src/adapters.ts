import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SecretScrubber } from "./scrubber";

export interface ContextChunk { id: string; text: string; tasks?: string[] }
export interface ContextAdapter {
  id: string;
  collect(repoPath: string): Promise<ContextChunk>;
  watchPaths(repoPath: string): string[];
}

const logLimit = 512 * 1024;
const isEnv = (path: string) => path.split(sep).some(part => part.startsWith(".env"));

export async function readPart(path: string, limit: number, tail = false): Promise<string> {
  if (isEnv(path)) return "";
  try {
    if (isEnv(await realpath(path))) return "";
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return "";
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
      if (entry.name.startsWith(".env")) continue;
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
const object = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : {};

function records(source: string): Row[] {
  return source.split("\n").flatMap(line => {
    try { return [object(JSON.parse(line))]; } catch { return []; }
  });
}

const transcriptScrubber = new SecretScrubber();
function message(role: unknown, content: unknown): string[] {
  if (role !== "user" && role !== "assistant") return [];
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap(part => {
        const block = object(part);
        return ["text", "input_text", "output_text"].includes(String(block.type)) && typeof block.text === "string"
          ? [block.text] : [];
      }).join("\n")
    : "";
  return text.trim() ? [role + ": " + transcriptScrubber.scrub(text.trim()).slice(0, 700)] : [];
}

const pathspec = [
  ".", ":(exclude,glob).env*", ":(exclude,glob).env*/**",
  ":(exclude,glob)**/.env*", ":(exclude,glob)**/.env*/**",
];
const gitEnvironment = { ...process.env };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_NAMESPACE", "API_KEY"]) {
  delete gitEnvironment[key];
}

async function git(repo: string, args: string[]): Promise<string> {
  if (isEnv(repo)) return "";
  try {
    const child = Bun.spawn(["git", "--no-optional-locks", "-c", "core.fsmonitor=false", "-C", repo, ...args],
      { env: gitEnvironment, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => child.kill(), 5_000);
    try {
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let output = "";
      let bytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        output += decoder.decode(value, { stream: true });
        if (bytes >= 64 * 1024) {
          child.kill();
          await reader.cancel();
          return output.slice(0, 64 * 1024);
        }
      }
      return await child.exited === 0 ? output + decoder.decode() : "";
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return "";
  }
}

export class GitAdapter implements ContextAdapter {
  id = "git";
  watchPaths(repo: string) { return [join(repo, ".git"), join(repo, ".git/index")]; }
  async collect(repo: string): Promise<ContextChunk> {
    const [branch, status, diff, staged] = await Promise.all([
      git(repo, ["branch", "--show-current"]),
      git(repo, ["status", "--porcelain", "--no-renames", "--untracked-files=all", "--", ...pathspec]),
      git(repo, ["diff", "--stat", "--no-renames", "--no-ext-diff", "--no-textconv", "--", ...pathspec]),
      git(repo, ["diff", "--cached", "--stat", "--no-renames", "--no-ext-diff", "--no-textconv", "--", ...pathspec]),
    ]);
    return { id: this.id, text: [
      "branch: " + (branch.trim() || "(detached or unavailable)"),
      "status:\n" + status.trimEnd().slice(0, 1800),
      "diff --stat:\n" + diff.trim().slice(0, 1000),
      "staged diff --stat:\n" + staged.trim().slice(0, 1000),
    ].join("\n") };
  }
  async fingerprint(repo: string) {
    const [head, ref, status, index] = await Promise.all([
      git(repo, ["rev-parse", "HEAD"]), git(repo, ["symbolic-ref", "-q", "HEAD"]),
      git(repo, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...pathspec]),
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

export class ClaudeCodeAdapter implements ContextAdapter {
  id = "claude";
  constructor(private home: string, private count = 8) {}
  watchPaths(repo: string) { return [join(this.home, ".claude/projects", repo.replaceAll("/", "-"))]; }
  async collect(repo: string) {
    const [latest] = await recentFiles(this.watchPaths(repo)[0], 0);
    const rows = latest ? records(await readPart(latest.path, logLimit, true)) : [];
    const text = rows.flatMap(row => {
      if (row.type !== "user" && row.type !== "assistant") return [];
      const payload = object(row.message);
      return message(payload.role ?? row.type, payload.content);
    });
    return { id: this.id, text: text.slice(-this.count).join("\n") };
  }
}

export class CodexAdapter implements ContextAdapter {
  id = "codex";
  constructor(private home: string, private count = 8) {}
  watchPaths() { return [join(this.home, ".codex/sessions")]; }
  async collect(repo: string) {
    for (const { path } of await recentFiles(this.watchPaths()[0], 3)) {
      if (!basename(path).startsWith("rollout-")) continue;
      const header = records(await readPart(path, 128 * 1024));
      const cwd = header.flatMap(row => row.type === "session_meta" || row.type === "turn_context"
        ? [object(row.payload).cwd, row.cwd] : [row.cwd])
        .find((value): value is string => typeof value === "string" && isAbsolute(value) && !value.includes("\0"));
      if (!cwd || !await belongsToRepo(cwd, repo)) continue;
      const rows = records(await readPart(path, logLimit, true));
      const messages = rows.flatMap(row => {
        const payload = object(row.payload);
        return row.type === "response_item" && payload.type === "message"
          ? message(payload.role, payload.content) : [];
      });
      const fallback = messages.length ? messages : rows.flatMap(row => {
        const payload = object(row.payload);
        if (row.type !== "event_msg") return [];
        if (payload.type === "user_message") return message("user", payload.message);
        if (payload.type === "agent_message") return message("assistant", payload.message);
        return [];
      });
      return { id: this.id, text: fallback.slice(-this.count).join("\n") };
    }
    return { id: this.id, text: "" };
  }
}

async function belongsToRepo(cwd: string, repo: string) {
  const root = await realpath(repo).catch(() => resolve(repo));
  let directory = await realpath(cwd).catch(() => resolve(cwd));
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
  watchPaths(repo: string) { return ["progress.md", "TODO.md"].map(name => join(repo, name)); }
  async collect(repo: string): Promise<ContextChunk> {
    const [progress, todo] = await Promise.all(this.watchPaths(repo).map(async path =>
      transcriptScrubber.scrub(await readPart(path, 16_384)).slice(0, 4096)));
    const tasks = todo.split("\n").flatMap(line => {
      const match = line.match(/^\s*(?:[-*+] |\d+\. )(?!\[[xX]\])(?:\[ \]\s*)?(\S.*)$/);
      return match ? [match[1].trim().slice(0, 250)] : [];
    }).slice(0, 3);
    return { id: this.id, text: [progress.trim(), todo.trim()].filter(Boolean).join("\n"), tasks };
  }
}

export async function watchStamp(path: string): Promise<string> {
  const paths: string[] = [];
  for await (const file of sessionFiles(path, 3)) paths.push(file);
  return JSON.stringify(await Promise.all([path, ...paths.sort()].map(async file => [file, await pathStamp(file)])));
}
