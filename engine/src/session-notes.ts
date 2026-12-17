import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readBytes, withRegularFile } from "./session-files";

const maxNoteBytes = 64 * 1024;
const sessionIdPattern = /^(?:session-[a-z0-9-]{1,100}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i;

export function validNoteSessionId(id: unknown): id is string {
  return typeof id === "string" && sessionIdPattern.test(id);
}

export function validNoteContent(content: unknown): content is string {
  return typeof content === "string" && Buffer.byteLength(content, "utf8") <= maxNoteBytes;
}

export function noteDirectory(home = process.env.PROMPT_TAB_HOME || homedir()) {
  return join(home, ".tabtab", "notes");
}

export function notePath(home: string | undefined, sessionId: string) {
  if (!validNoteSessionId(sessionId)) throw new TypeError("Invalid note session ID");
  return join(noteDirectory(home), sessionId + ".md");
}

export function noteContentHash(content: string) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

// Reject links in either directory before opening a note or creating a temporary file.
async function checkDirectory(directory: string, create: boolean) {
  for (const path of [dirname(directory), directory]) {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory()) throw new Error("Unsafe note directory");
  }
}

export async function readSessionNote(sessionId: string, home?: string): Promise<{ content: string; updatedAt: number | null }> {
  const path = notePath(home, sessionId);
  try {
    await checkDirectory(dirname(path), false);
    const note = await withRegularFile(path, async (file, info) => {
      if (info.size > maxNoteBytes) throw new RangeError("Note exceeds 64 KiB");
      const data = await readBytes(file, info.size + 1);
      if (data.length !== info.size) throw new Error("Note changed during read");
      return { content: data.toString("utf8"), updatedAt: Math.trunc(info.mtimeMs) };
    });
    if (!note) throw new Error("Unsafe note file");
    return note;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { content: "", updatedAt: null };
    throw error;
  }
}

export async function writeSessionNote(sessionId: string, content: string, home?: string) {
  const path = notePath(home, sessionId);
  if (!validNoteContent(content)) throw new RangeError("Expected a UTF-8 note of at most 64 KiB");
  await checkDirectory(dirname(path), true);
  const temporary = path + "." + randomUUID() + ".tmp";
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(content.trim() ? content : "", "utf8");
    const updatedAt = Math.trunc((await file.stat()).mtimeMs);
    await rename(temporary, path);
    return { saved: true as const, updatedAt };
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  } finally {
    await file.close();
  }
}
