import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ClaudeCodeAdapter, CodexAdapter, GitAdapter, ProgressAdapter } from "../src/adapters";
import { SecretScrubber } from "../src/scrubber";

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
  expect(result.text).toContain("宿主已连上引擎");
  expect(result.tasks).toEqual(["验证剪贴板恢复", "测试断线重连"]);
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
  expect(text.endsWith("recent commits:\n")).toBe(true);
});

test("Git includes only the five latest scrubbed commit subjects in a clean repository", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", scratch!, ...args]);
    if (result.exitCode) throw new Error(result.stderr.toString());
  };
  const fragment = "fixture-private-marker";
  git("init", "-b", "fixture");
  for (const subject of ["历史提交", "初始化队列", "添加回归测试", "记录测试结果", "修复" + "甲".repeat(300), `验证 ${fragment}`]) {
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "--allow-empty", "-m", subject);
  }
  const { text } = await new GitAdapter(new SecretScrubber(fragment)).collect(scratch);
  expect(text).toContain("status:\n\ndiff --stat:");
  const commits = text.split("recent commits:\n")[1].split("\n");
  expect(commits).toHaveLength(5);
  expect(commits.map(line => line.replace(/^[a-f0-9]+ /, ""))).toEqual([
    "验证 [REDACTED]", expect.stringMatching(/^修复甲+$/), "记录测试结果", "添加回归测试", "初始化队列",
  ]);
  expect(commits[1]).toHaveLength(240);
  expect(text).not.toContain(fragment);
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

test("Codex keeps the newest event-only intent and deduplicates alternate message records", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const sessions = join(scratch, ".codex/sessions");
  await mkdir(sessions, { recursive: true });
  const response = (role: string, content: string) => ({ type: "response_item", payload: { type: "message", role, content } });
  const event = (type: string, message: string) => ({ type: "event_msg", payload: { type, message } });
  const root = join(scratch, "repo");
  const intro = "请检查重试队列。";
  const intent = "最后只补上并发回归测试，暂缓重构。";
  await writeFile(join(sessions, "rollout-mixed.jsonl"), [
    { type: "session_meta", payload: { cwd: root } },
    event("user_message", "先检查队列"), response("user", "先检查队列"),
    response("assistant", "已修复并发问题"), event("agent_message", "已修复并发问题"),
    event("user_message", intro + "甲".repeat(239 - intro.length) + "🚦" + "乙".repeat(480) + intent),
  ].map(value => JSON.stringify(value)).join("\n"));
  const { text } = await new CodexAdapter(scratch, 3).collect(root);
  const rows = text.split("\n");
  expect(rows).toHaveLength(3);
  expect(rows.slice(0, 2)).toEqual(["user: 先检查队列", "assistant: 已修复并发问题"]);
  expect(rows[2].startsWith(`user: ${intro}`)).toBe(true);
  expect(rows[2].endsWith(intent)).toBe(true);
  expect(rows[2]).toContain(" […] ");
  expect(rows[2].length).toBeLessThanOrEqual("user: ".length + 700);
  expect(rows[2]).not.toMatch(/[\uD800-\uDFFF]/u);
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
