import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const isEnv = (path: string) => path.split(sep).some(part => part.toLowerCase().startsWith(".env"));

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

type Row = Record<string, unknown>;
export const object = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : {};

export function hasUnsafeThreadSource(value: unknown): boolean {
  if (typeof value === "string") {
    const text = value.trim();
    if (/subagent|^exec$/iu.test(text)) return true;
    if (text.startsWith("{") || text.startsWith("[")) {
      try { return hasUnsafeThreadSource(JSON.parse(text)); } catch { return false; }
    }
    return false;
  }
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasUnsafeThreadSource);
  return Object.entries(value).some(([key, nested]) => {
    const lower = key.toLowerCase();
    if (lower === "subagent" || lower.includes("subagent")) return true;
    if (["kind", "type", "name"].includes(lower) && typeof nested === "string"
      && nested.trim().toLowerCase() === "subagent") return true;
    return lower === "attached_thread_parent_id" || lower === "parent_thread_id"
      ? nested !== null && nested !== undefined && nested !== ""
      : false;
  });
}

export function parseObject(source: string) {
  try { return object(JSON.parse(source)); } catch { return; }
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
