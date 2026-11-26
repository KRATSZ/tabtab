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

test("Claude sessions with colliding directory names keep repository transcripts separate", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const repo = join(scratch, "one-two/three");
  const other = join(scratch, "one/two-three");
  const sessions = join(scratch, ".claude/projects", repo.replaceAll("/", "-"));
  await mkdir(sessions, { recursive: true });
  const row = (cwd: string, content: string) => JSON.stringify({ cwd, type: "user", message: { content } });
  await writeFile(join(sessions, "session.jsonl"), [row(other, "Other repository"), row(repo, "Expected prompt")].join("\n"));
  expect((await new ClaudeCodeAdapter(scratch).collect(repo)).text).toBe("user: Expected prompt");
});

test("Codex drops messages from turns that switched to another repository", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const sessions = join(scratch, ".codex/sessions");
  await mkdir(sessions, { recursive: true });
  const repo = join(scratch, "one");
  const other = join(scratch, "two");
  const cwd = (type: string, path: string) => ({ type, payload: { cwd: path } });
  const row = (content: string) => ({ type: "response_item", payload: { type: "message", role: "user", content } });
  await writeFile(join(sessions, "rollout-file.jsonl"), [
    cwd("session_meta", repo), row("Expected first"), cwd("turn_context", other), row("Other repository"),
    cwd("turn_context", repo), row("Expected second"),
  ].map(value => JSON.stringify(value)).join("\n"));
  expect((await new CodexAdapter(scratch).collect(repo)).text).toBe("user: Expected first\nuser: Expected second");
});

test("Git cannot run a repository clean filter while collecting worktree changes", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", scratch!, ...args]);
    if (result.exitCode) throw new Error(result.stderr.toString());
  };
  git("init", "-b", "fixture");
  await writeFile(join(scratch, "work.txt"), "before\n");
  await writeFile(join(scratch, ".gitattributes"), "work.txt filter=fixture\n");
  git("add", "work.txt", ".gitattributes");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-m", "fixture");
  git("config", "filter.fixture.clean", "tee filter-ran");
  await writeFile(join(scratch, ".env.fixture"), "hidden data");
  await writeFile(join(scratch, "work.txt"), "after\n");
  const result = await new GitAdapter().collect(scratch);
  expect(result.text).toContain(" M work.txt");
  expect(await Bun.file(join(scratch, "filter-ran")).exists()).toBe(false);
});
