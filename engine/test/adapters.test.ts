import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { ClaudeCodeAdapter, CodexAdapter, GitAdapter, ProgressAdapter, RoadmapAdapter } from "../src/adapters";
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

test("Claude skips other desktop apps and still reads the transcript from a terminal", async () => {
  const adapter = new ClaudeCodeAdapter(home, 2);
  expect(await adapter.collect(repo, { appBundle: "com.openai.codex" })).toEqual({ id: "claude", text: "" });
  expect(await adapter.collect(repo, { appBundle: "com.todesktop.230313mzl4w4u92" })).toEqual({ id: "claude", text: "" });
  expect(await adapter.collect(repo, { appBundle: "com.apple.Terminal" })).toEqual({
    id: "claude", text: "assistant: Ready to continue\nuser: Finish the tests",
  });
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

test("roadmap watches every candidate and falls through in order to an empty result", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  await mkdir(join(scratch, "docs"));
  const adapter = new RoadmapAdapter();
  const names = ["PLAN.md", "ROADMAP.md", "docs/PLAN.md", "docs/ROADMAP.md", "TODO.md"];
  const paths = names.map(name => join(scratch!, name));
  expect(adapter.watchPaths(scratch)).toEqual(paths);
  expect(await adapter.collect(scratch)).toEqual({ id: "roadmap", text: "" });
  await Promise.all(paths.map((path, index) => writeFile(path, `第 ${index + 1} 份计划\n`)));
  for (const [index, path] of paths.entries()) {
    expect(await adapter.collect(scratch)).toEqual({ id: "roadmap", text: `${names[index]}\n第 ${index + 1} 份计划` });
    await writeFile(path, " \n\t");
  }
  expect(await adapter.collect(scratch)).toEqual({ id: "roadmap", text: "" });
});

test("roadmap skips unsafe files and scrubs before truncating the Unicode excerpt", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const nonRoadmap = join(scratch, "external");
  await mkdir(nonRoadmap);
  await mkdir(join(scratch, "ROADMAP.md"));
  const hidden = join(scratch, ".env.fixture");
  await writeFile(hidden, "hidden fixture contents");
  await symlink(hidden, join(scratch, "PLAN.md"));
  await link(hidden, join(nonRoadmap, "PLAN.md"));
  await writeFile(join(nonRoadmap, "ROADMAP.md"), "symlinked directory contents");
  await symlink(nonRoadmap, join(scratch, "docs"));
  const value = `project-marker\n${"🚦".repeat(2_100)}\nunused tail`;
  await writeFile(join(scratch, "TODO.md"), value);
  const adapter = new RoadmapAdapter(new SecretScrubber("project-marker"));
  expect((await adapter.collect(scratch)).text).toBe(`TODO.md\n${[...value.replace("project-marker", "[REDACTED]")].slice(0, 2_000).join("")}`);
  await rm(join(scratch, "docs"));
  await mkdir(join(scratch, "docs"));
  await link(hidden, join(scratch, "docs/PLAN.md"));
  expect((await adapter.collect(scratch)).text).toStartWith("TODO.md\n");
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
  expect((await new CodexAdapter(scratch, 1).collect(repo)).text).toBe("opening_goal: Expected first\nuser: Expected second");
});

test("Codex recovers the first scoped user goal from beyond the byte-limited tail", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const sessions = join(scratch, ".codex/sessions");
  await mkdir(sessions, { recursive: true });
  const repo = join(scratch, "repo");
  const other = join(scratch, "other");
  const scope = (type: string, cwd: string) => ({ type, payload: { cwd } });
  const event = (message: string) => ({ type: "event_msg", payload: { type: "user_message", message } });
  const response = (role: string, content: string) => ({ type: "response_item", payload: { type: "message", role, content } });
  await writeFile(join(sessions, "rollout-long.jsonl"), [
    scope("session_meta", other), event("Outside goal"), scope("turn_context", repo),
    response("user", "<environment_context>Injected setup</environment_context>"),
    response("user", "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>Repository rules</INSTRUCTIONS>"),
    event("先修复重试队列 fixture-private-marker\n" + "甲".repeat(900) + "只改引擎。"),
    { type: "tool_output", payload: "x".repeat(530_000) },
    scope("turn_context", other), event("Outside recent turn"), scope("turn_context", repo),
    response("assistant", "队列已经接通"), event("现在补测试"),
  ].map(value => JSON.stringify(value)).join("\n"));
  const { text } = await new CodexAdapter(scratch, 2, new SecretScrubber("fixture-private-marker")).collect(repo);
  const [goal, ...recent] = text.split("\n");
  expect(goal).toStartWith("opening_goal: 先修复重试队列 [REDACTED]");
  expect(goal).toEndWith("只改引擎。");
  expect(goal.length).toBeLessThanOrEqual("opening_goal: ".length + 700);
  expect(recent).toEqual(["assistant: 队列已经接通", "user: 现在补测试"]);
  expect(text).not.toContain("fixture-private-marker");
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

const rollout = (role: string, content: string) => ({ type: "response_item", payload: { type: "message", role, content } });
const sessionMeta = (cwd: string) => ({ type: "session_meta", payload: { cwd } });
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");

async function codexSession(home: string, name: string, cwd: string, prompt: string) {
  const directory = join(home, ".codex/sessions/2026/01/02");
  await mkdir(directory, { recursive: true });
  const path = join(directory, name + ".jsonl");
  await writeFile(path, jsonl(sessionMeta(cwd), rollout("user", prompt), rollout("assistant", "收到，开始处理")));
  return path;
}

type IndexedFixture = {
  id: string; cwd: string; path: string | null; recency: number; title?: string; name?: string;
  archived?: boolean; source?: string; parent?: string;
};

async function writeCodexIndex(home: string, rows: IndexedFixture[]) {
  await mkdir(join(home, ".codex"), { recursive: true });
  const db = new Database(join(home, ".codex/state_5.sqlite"));
  try {
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT,
      recency_at INTEGER, title TEXT, name TEXT, archived INTEGER, source TEXT, attached_thread_parent_id TEXT)`);
    const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const row of rows) {
      insert.run(row.id, row.cwd, row.path, row.recency, row.title ?? null, row.name ?? null,
        Number(row.archived ?? false), row.source ?? "vscode", row.parent ?? null);
    }
  } finally {
    db.close();
  }
}

test.each(["indexed", "legacy"])("Codex recovers recent messages from a large %s rollout with a cwd only in its header", async format => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const path = join(home, ".codex/sessions/rollout-long.jsonl");
  await mkdir(dirname(path), { recursive: true });
  const header = { type: "session_meta", payload: { cwd: root, metadata: "x".repeat(28 * 1024) } };
  const tool = (size: number) => ({ type: "tool_output", payload: "x".repeat(size) });
  const commentary = rollout("assistant", "I started checking Freehand and Pi");
  const final = rollout("assistant", "Freehand and Pi have different trade-offs");
  await writeFile(path, jsonl(
    header, rollout("user", "# AGENTS.md instructions\n<INSTRUCTIONS>Injected rules</INSTRUCTIONS>"),
    rollout("user", "Compare Freehand and Pi"), tool(600 * 1024),
    { ...commentary, payload: { ...commentary.payload, phase: "commentary" } },
    rollout("user", "Check Pi against Freehand on our project"),
    { ...final, payload: { ...final.payload, phase: "final_answer" } }, tool(560 * 1024),
  ));
  if (format === "indexed") {
    await writeCodexIndex(home, [{ id: "long", cwd: root, path, recency: 1, name: "Compare Freehand and Pi" }]);
  }
  const result = await new CodexAdapter(home).collect(root, {
    appBundle: "com.openai.codex", sessionTitle: "Compare Freehand and Pi",
  });
  expect(result.threadMatch).toBe(format === "indexed" ? "exact" : undefined);
  expect(result.text).toBe([
    "user: Compare Freehand and Pi",
    "assistant: I started checking Freehand and Pi",
    "user: Check Pi against Freehand on our project",
    "assistant: Freehand and Pi have different trade-offs",
  ].join("\n"));
});

test("Codex uses the index when rollout rows lack cwd and still honors an explicit foreign scope", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const path = join(home, ".codex/sessions/rollout-index-scope.jsonl");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, jsonl(
    { type: "session_meta", payload: {} },
    rollout("user", "Start with the indexed project"),
    { type: "turn_context", payload: {} },
    rollout("assistant", "Still in the indexed project"),
    { type: "turn_context", payload: { cwd: join(home, "other") } },
    { type: "tool_output", payload: "x".repeat(550 * 1024) },
    rollout("user", "Do not include this foreign request"),
  ));
  const adapter = new CodexAdapter(home);
  expect(await adapter.collect(root)).toEqual({ id: "codex", text: "" });
  await writeCodexIndex(home, [{ id: "index-scope", cwd: root, path, recency: 1 }]);
  expect(await adapter.collect(root)).toEqual({
    id: "codex", activeThreadId: "index-scope", threadMatch: "recent",
    text: "user: Start with the indexed project\nassistant: Still in the indexed project",
  });
});

test("Codex collects a compressed sibling and keeps the bounded transcript windows", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const path = join(home, ".codex/sessions/rollout-compressed.jsonl");
  await mkdir(dirname(path), { recursive: true });
  const scope = { type: "turn_context", payload: { cwd: root } };
  const source = jsonl(sessionMeta(root), rollout("user", "Opening request"), rollout("assistant", "Outside the tail"),
    { type: "tool_output", payload: "x".repeat(530_000) }, scope, rollout("user", "Latest request"));
  await writeFile(path + ".zst", zstdCompressSync(source));
  await writeCodexIndex(home, [{ id: "compressed", cwd: root, path, recency: 1 }]);
  const adapter = new CodexAdapter(home);
  expect(await adapter.collect(root)).toEqual({
    id: "codex", activeThreadId: "compressed", threadMatch: "recent",
    text: "opening_goal: Opening request\nuser: Latest request",
  });
  await writeFile(path, jsonl(sessionMeta(root), rollout("user", "Plain log takes priority")));
  expect((await adapter.collect(root)).text).toBe("user: Plain log takes priority");
});

test("Codex reads indexed compressed archive paths and rejects unsafe compressed files", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const path = join(home, ".codex/archived_sessions/rollout-archived.jsonl.zst");
  const other = join(home, "rollout-outside.jsonl.zst");
  const hidden = join(dirname(path), ".env.fixture");
  await mkdir(dirname(path), { recursive: true });
  const compressed = zstdCompressSync(jsonl(sessionMeta(root), rollout("user", "Archive transcript")));
  await writeFile(path, compressed);
  await writeCodexIndex(home, [
    { id: "archive-path", cwd: root, path, recency: 2 },
    { id: "env-path", cwd: root, path: join(hidden, "rollout-hidden.jsonl.zst"), recency: 1 },
  ]);
  const adapter = new CodexAdapter(home);
  expect((await adapter.collect(root)).text).toBe("user: Archive transcript");
  await link(path, other);
  expect((await adapter.collect(root)).text).toBe("");
  await rm(other);
  await rename(path, other);
  await symlink(other, path);
  expect((await adapter.collect(root)).text).toBe("");
  await rm(path);
  await rename(other, join(dirname(path), "rollout-sibling.jsonl.zst"));
  await symlink("rollout-sibling.jsonl.zst", path);
  expect((await adapter.collect(root)).text).toBe("");
  await mkdir(hidden);
  await writeFile(join(hidden, "rollout-hidden.jsonl.zst"), compressed);
  expect((await adapter.collect(root, { sessionKey: "env-path" })).text).toBe("");
});

test("Codex skips a rollout whose decompressed size exceeds 32 MiB", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const path = join(home, ".codex/sessions/rollout-oversize.jsonl.zst");
  await mkdir(dirname(path), { recursive: true });
  const source = Buffer.alloc(32 * 1024 * 1024 + 1, 0x20);
  const end = "\n" + jsonl(sessionMeta(root), rollout("user", "Valid transcript at the end"));
  source.write(end, source.length - Buffer.byteLength(end));
  await writeFile(path, zstdCompressSync(source));
  await writeCodexIndex(home, [{ id: "oversize", cwd: root, path, recency: 1 }]);
  expect(await new CodexAdapter(home).collect(root)).toEqual({ id: "codex", text: "" });
});

test("Codex ranks indexed matches and falls back only to an eligible thread in the same repo", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const older = await codexSession(home, "rollout-older", root, "Older eligible thread");
  const latest = await codexSession(home, "rollout-latest", root, "Latest eligible thread");
  const otherRepo = join(home, "other");
  const otherId = "01a23a5d-3cd9-77f0-9383-5652adcaf7d4";
  await writeCodexIndex(home, [
    { id: "older", cwd: root, path: older, recency: 1, name: "补齐缓存测试", title: "旧线程" },
    { id: "latest", cwd: root, path: latest, recency: 2, title: "梳理窗口状态" },
    { id: otherId, cwd: otherRepo, path: latest, recency: 3, title: "草稿窗口标题" },
    { id: "archived", cwd: root, path: latest, recency: 4, title: "草稿窗口标题", archived: true },
    { id: "subagent", cwd: root, path: latest, recency: 5, title: "草稿窗口标题", source: "subagent" },
    { id: "delegated", cwd: root, path: latest, recency: 6, source: '{"subagent":{"review":{}}}' },
    { id: "attached", cwd: root, path: latest, recency: 7, parent: "latest" },
  ]);
  const adapter = new CodexAdapter(home);
  expect(await adapter.collect(root, { sessionKey: "desktop|older", sessionTitle: "梳理窗口状态" }))
    .toMatchObject({ activeThreadId: "older", threadMatch: "key" });
  expect(await adapter.collect(root, { sessionKey: otherId, sessionTitle: "补齐缓存测试" }))
    .toMatchObject({ activeThreadId: "older", threadMatch: "exact" });
  expect(await adapter.collect(root, { sessionTitle: "补齐缓存" }))
    .toMatchObject({ activeThreadId: "older", threadMatch: "loose" });
  expect(await adapter.collect(root, { sessionKey: otherId, sessionTitle: "草稿窗口标题" }))
    .toMatchObject({ activeThreadId: "latest", threadMatch: "recent", text: expect.stringContaining("Latest eligible thread") });
  expect((await adapter.collect(join(home, "unrelated"), { sessionTitle: "草稿窗口标题" })).text).toBe("");
});

test("Codex title probes reach a user message beyond 8 KiB of injected instructions", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const prompt = "把真实的用户请求补完";
  const path = await codexSession(home, "rollout-match", root, prompt);
  await writeFile(path, jsonl(sessionMeta(root),
    rollout("user", `# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>${"x".repeat(10_000)}</INSTRUCTIONS>`),
    rollout("user", "<environment_context>Injected context</environment_context>"), rollout("user", prompt)));
  const unrelated = await codexSession(home, "rollout-newer", root, "另一个无关请求");
  await utimes(unrelated, new Date(), new Date(Date.now() + 5_000));
  const result = await new CodexAdapter(home).collect(root, { appBundle: "com.openai.codex", sessionTitle: prompt });
  expect(result.text).toContain(`user: ${prompt}`);
  expect(result.text).not.toContain("另一个无关请求");
});

test("Codex follows the requested session title instead of the newest rollout", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(scratch, "repo");
  const later = "01a23a5d-3cd9-77f0-9383-5652adcaf7d4";
  const earlier = "01a20dce-3fa2-7b00-ad4b-c1a164762acd";
  const older = await codexSession(scratch, `rollout-2026-01-01T00-00-00-${earlier}`, root, "把会话文档补完");
  await Bun.sleep(10);
  await codexSession(scratch, `rollout-2026-01-02T00-00-00-${later}`, root, "给缓存加上会话隔离");
  const adapter = new CodexAdapter(scratch);
  // Without a hint the newest conversation wins.
  expect((await adapter.collect(root)).text).toBe("user: 给缓存加上会话隔离\nassistant: 收到，开始处理");
  // A title hint must beat the newer mtime.
  expect((await adapter.collect(root, { sessionTitle: "把会话文档补完" })).text)
    .toBe("user: 把会话文档补完\nassistant: 收到，开始处理");
  // A rollout id inside sessionKey also identifies the conversation.
  expect((await adapter.collect(root, { sessionKey: earlier })).text)
    .toBe("user: 把会话文档补完\nassistant: 收到，开始处理");
  // An unknown title falls back to the newest rollout.
  expect((await adapter.collect(root, { sessionTitle: "完全不存在的会话标题" })).text)
    .toBe("user: 给缓存加上会话隔离\nassistant: 收到，开始处理");
  expect(await older.endsWith(".jsonl")).toBe(true);
});

test("Codex watch stamps ignore sessions that belong to another repository", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(scratch, "repo");
  const other = join(scratch, "other");
  await Promise.all([mkdir(root), mkdir(other)]);
  const mine = await codexSession(scratch, "rollout-2026-01-02T00-00-00-mine", root, "改我的仓库");
  const foreign = await codexSession(scratch, "rollout-2026-01-02T00-00-01-foreign", other, "改别人的仓库");
  const adapter = new CodexAdapter(scratch);
  const sessions = join(scratch, ".codex/sessions");
  const stamp = await adapter.watchStamp(sessions, root);
  expect(JSON.parse(stamp).map(([path]: [string, number]) => path)).toEqual([mine]);
  expect(JSON.parse(await adapter.watchStamp(sessions, other)).map(([path]: [string, number]) => path)).toEqual([foreign]);
  // Another project's Codex activity must not force this repository to recompute.
  await utimes(foreign, new Date(), new Date(Date.now() + 5_000));
  expect(await adapter.watchStamp(sessions, root)).toBe(stamp);
  // The repository's own session still changes the stamp.
  await utimes(mine, new Date(), new Date(Date.now() + 10_000));
  expect(await adapter.watchStamp(sessions, root)).not.toBe(stamp);
  // Without a repository the generic stamp keeps every session.
  expect(JSON.parse(await adapter.watchStamp(sessions)).length).toBe(2);
});

test("Codex reads a checkpointed index whose -wal and -shm files are gone", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  await mkdir(root, { recursive: true });
  const path = await codexSession(home, "rollout-2026-01-02T00-00-00-closed", root, "Compare Freehand and Pi");
  await writeCodexIndex(home, [{ id: "closed", cwd: root, path, recency: 1, name: "Compare Freehand and Pi" }]);
  const state = join(home, ".codex/state_5.sqlite");
  const wal = new Database(state);
  wal.exec("PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE);");
  wal.close();
  // Codex removes the side files when it closes the database; a read-only open cannot recreate them.
  await rm(state + "-wal", { force: true });
  await rm(state + "-shm", { force: true });
  const chunk = await new CodexAdapter(home).collect(root, {
    sessionTitle: "Compare Freehand and Pi", appBundle: "com.openai.codex",
  });
  expect(chunk).toMatchObject({ id: "codex", activeThreadId: "closed", threadMatch: "exact" });
  expect(chunk.text).toContain("Compare Freehand and Pi");
  expect(await Bun.file(state + "-wal").exists()).toBe(false);
  expect(await Bun.file(state + "-shm").exists()).toBe(false);
});
