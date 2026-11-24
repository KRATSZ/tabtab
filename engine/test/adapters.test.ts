import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ClaudeCodeAdapter, CodexAdapter, GitAdapter, ProgressAdapter } from "../src/adapters";

const fixtures = join(import.meta.dir, "fixtures");
const home = join(fixtures, "home");
const repo = "/prompt-tab-fixture/repo";
let scratch: string | undefined;
afterEach(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }); scratch = undefined; });

test("Claude parses only recent user and assistant text from fake home", async () => {
  const adapter = new ClaudeCodeAdapter(home, 2);
  expect((await adapter.collect(repo)).text).toBe("assistant: Ready to continue\nuser: Finish the tests");
  expect((await adapter.collect("/unrelated")).text).toBe("");
});

test("Codex matches cwd within the repo and skips malformed and unrelated rows", async () => {
  const adapter = new CodexAdapter(home);
  expect((await adapter.collect(repo)).text).toBe("user: Add the engine tests\nassistant: Tests added");
  expect((await adapter.collect("/prompt-tab-fixture/repository")).text).toBe("user: Other project");
  expect((await adapter.collect("/unrelated")).text).toBe("");
});

test("progress reads Markdown and skips .env symlinks", async () => {
  const adapter = new ProgressAdapter();
  const result = await adapter.collect(join(fixtures, "progress"));
  expect(result.text).toContain("The shell connects");
  expect(result.tasks).toEqual(["Verify clipboard restoration", "Test reconnect"]);
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  await writeFile(join(scratch, ".env.fixture"), "hidden fixture contents");
  await symlink(".env.fixture", join(scratch, "progress.md"));
  expect((await adapter.collect(scratch)).text).toBe("");
});

test("Git includes branch, porcelain and staged diff but excludes .env paths", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", scratch!, ...args]);
    if (result.exitCode) throw new Error(result.stderr.toString());
  };
  git("init", "-b", "fixture");
  await writeFile(join(scratch, "work.txt"), "work\n");
  await writeFile(join(scratch, ".env.demo"), "API_KEY=fixture\n");
  await mkdir(join(scratch, "nested"));
  await writeFile(join(scratch, "nested", ".env.local"), "API_KEY=fixture\n");
  git("add", ".");
  const { text } = await new GitAdapter().collect(scratch);
  expect(text).toContain("branch: fixture");
  expect(text).toContain("A  work.txt");
  expect(text).toMatch(/work\.txt\s+\|\s+1/);
  expect(text).not.toContain(".env");
});
