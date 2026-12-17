import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  noteContentHash, noteDirectory, notePath, readSessionNote, validNoteSessionId, writeSessionNote,
} from "../src/session-notes";

let home: string;
const id = "session-a";
const uuid = "aBcDeF01-2345-6789-ABCD-0123456789ab";
beforeEach(async () => { home = await mkdtemp(join(import.meta.dir, ".fixture-")); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

test("only complete ASCII Harness IDs and UUIDs can form note paths", async () => {
  for (const value of [id, uuid, "SESSION-A9", "session-" + "a".repeat(100)]) {
    expect(validNoteSessionId(value)).toBe(true);
    expect(notePath(home, value)).toBe(join(home, ".tabtab/notes", value + ".md"));
  }
  for (const value of ["", "session-", "session-" + "a".repeat(101), ".", "..", "session-..", "session-x/../x", "session-/x",
    "session-a\\b", "session-a\0", "session-a\n", "session-K", uuid + ".md", uuid.slice(1), " " + id, "/tmp/file", "session-_"]) {
    expect(validNoteSessionId(value)).toBe(false);
    expect(() => notePath(home, value)).toThrow();
    await expect(writeSessionNote(value, "text", home)).rejects.toThrow();
    await expect(readSessionNote(value, home)).rejects.toThrow();
  }
  for (const value of [null, undefined, 42, {}, [id]]) expect(validNoteSessionId(value)).toBe(false);
  expect(await readdir(home)).toEqual([]);
});

test("a missing note never creates files; UTF-8 notes are private, isolated and clearable", async () => {
  expect(await readSessionNote(id, home)).toEqual({ content: "", updatedAt: null });
  expect(await readdir(home)).toEqual([]);
  const content = "  明天再核对。\n\n- 决定 📝\n";
  const saved = await writeSessionNote(id, content, home);
  expect(saved.saved).toBe(true);
  expect(saved.updatedAt).toBeGreaterThan(0);
  expect(await readSessionNote(id, home)).toEqual({ content, updatedAt: saved.updatedAt });
  expect(await readFile(notePath(home, id), "utf8")).toBe(content);
  expect((await stat(notePath(home, id))).mode & 0o777).toBe(0o600);
  expect(await readSessionNote(uuid, home)).toEqual({ content: "", updatedAt: null });
  await writeSessionNote(uuid, "另一个对话", home);
  await writeSessionNote(id, "  \n\t", home);
  expect((await readSessionNote(id, home)).content).toBe("");
  expect((await readSessionNote(uuid, home)).content).toBe("另一个对话");
  expect(noteContentHash(content)).toMatch(/^[0-9a-f]{64}$/);
  expect(noteContentHash(content)).not.toBe(noteContentHash(content.trim()));
});

test("64 KiB is measured in UTF-8 bytes; oversized reads and writes fail without replacing the note", async () => {
  const full = "汉".repeat(21_845) + "a";
  expect(Buffer.byteLength(full)).toBe(65_536);
  await writeSessionNote(id, full, home);
  await expect(writeSessionNote(id, full + "b", home)).rejects.toThrow();
  await expect(writeSessionNote(id, "x".repeat(65_537), home)).rejects.toThrow();
  expect((await readSessionNote(id, home)).content).toBe(full);
  await writeFile(notePath(home, id), full + "b");
  await expect(readSessionNote(id, home)).rejects.toThrow();
});

test("concurrent replacements leave one intact note and no temporary files", async () => {
  const values = Array.from({ length: 12 }, (_, i) => String(i).repeat(10_000));
  await Promise.all(values.map(content => writeSessionNote(id, content, home)));
  expect(values).toContain((await readSessionNote(id, home)).content);
  expect(await readdir(noteDirectory(home))).toEqual([id + ".md"]);
  expect((await stat(notePath(home, id))).mode & 0o777).toBe(0o600);
});

test("PROMPT_TAB_HOME isolates defaults and explicit home takes precedence", async () => {
  const previous = process.env.PROMPT_TAB_HOME;
  try {
    process.env.PROMPT_TAB_HOME = join(home, "env");
    expect(noteDirectory()).toBe(join(home, "env/.tabtab/notes"));
    await writeSessionNote(id, "env");
    await writeSessionNote(id, "explicit", home);
    expect((await readSessionNote(id)).content).toBe("env");
    expect((await readSessionNote(id, home)).content).toBe("explicit");
  } finally {
    if (previous === undefined) delete process.env.PROMPT_TAB_HOME;
    else process.env.PROMPT_TAB_HOME = previous;
  }
});

test("a symlink cannot redirect a note read or write outside its directory", async () => {
  const other = join(home, "outside");
  await mkdir(other);
  const target = join(other, id + ".md");
  await writeFile(target, "private");
  await mkdir(join(home, ".tabtab"));
  await symlink(other, noteDirectory(home));
  await expect(readSessionNote(id, home)).rejects.toThrow();
  await expect(writeSessionNote(id, "overwritten", home)).rejects.toThrow();
  await rm(noteDirectory(home));
  await mkdir(noteDirectory(home));
  await symlink(target, notePath(home, id));
  await expect(readSessionNote(id, home)).rejects.toThrow();
  await writeSessionNote(id, "local", home);
  expect(await readFile(target, "utf8")).toBe("private");
  expect((await readSessionNote(id, home)).content).toBe("local");
});
