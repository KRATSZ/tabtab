import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { ClaudeCodeAdapter, CodexAdapter, extractIntentTriad, GitAdapter, lastTurnChunk, ProgressAdapter, recentChangesLimit, RoadmapAdapter } from "../src/adapters";
import { SecretScrubber } from "../src/scrubber";

const fixtures = join(import.meta.dir, "fixtures");
const home = join(fixtures, "home");
const repo = "/prompt-tab-fixture/repo";
test.each([
  ["user: 导出 CSV 时会报错 EACCES。", { problem: "导出 CSV 时会报错 EACCES" }],
  ["user: 我试过改了 export.ts，也跑了 bun test。", { action: "我试过改了 export.ts，也跑了 bun test" }],
  ["user: 我想确认原因。先验证含中文的导出。", { goal: "先验证含中文的导出" }],
  ["user: 中文导出乱码，已经改了 export.ts，我想验证修复效果。\nassistant: 我也试过重装。",
    { problem: "中文导出乱码", action: "已经改了 export.ts", goal: "我想验证修复效果" }],
  ["user: 没有报错。\nassistant: 构建失败。", {}],
])("extracts triad from %s", (transcript, expected) => {
  expect(extractIntentTriad(transcript)).toEqual(expected);
});
let scratch: string | undefined;
afterEach(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }); scratch = undefined; });

test.each([
  ["ending question", "已经查到原因。**要我直接改吗？**", ["要我直接改吗？"]],
  ["numbered options", "可以选这两种\n1. 先回滚\n2. 先补测试", ["1. 先回滚", "2. 先补测试"]],
  ["lettered and named options", "- **A：**保留旧界面\n- **方案二**：合并页面", ["A：保留旧界面", "方案二：合并页面"]],
  ["pending confirmation", "首轮已完成。\n待你确认发布范围。", ["待你确认发布范围。"]],
  ["failed test", "预览已打开。\n测试失败：重连后收到两次事件。", ["测试失败：重连后收到两次事件。"]],
  ["plain report", "更新已经完成。\n测试 0 失败，预览可打开。", []],
])("last_turn extracts %s", (_label, reply, points) => {
  const chunk = lastTurnChunk(reply, new SecretScrubber());
  const pending = points.length ? "\n\n等你回应的点\n" + points.map(point => "- " + point).join("\n") : "";
  expect(chunk).toEqual({ id: "last_turn", text: "AI 最后说的\n" + reply + pending });
});

test("last_turn scrubs the original reply before taking the tail and extracting response points", () => {
  const secret = "fixture-local-credential";
  const reply = "开头".repeat(400) + "\nPASSWORD=example-credential\n要用 " + secret + " 重试吗？";
  const text = lastTurnChunk(reply, new SecretScrubber(secret))!.text;
  expect(text).toEndWith("[REDACTED]\n要用 [REDACTED] 重试吗？\n\n等你回应的点\n- 要用 [REDACTED] 重试吗？");
  expect(text).not.toContain(secret);
  expect(text).not.toContain("example-credential");
  expect(text.split("\n\n等你回应的点")[0].slice("AI 最后说的\n".length).length).toBeLessThanOrEqual(600);
});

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

test("Claude exports user turns only for a title or key match in the current repository", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const adapter = new ClaudeCodeAdapter(home, 1);
  const [dir] = adapter.watchPaths(root);
  await mkdir(dir, { recursive: true });
  const id = "481586ac-cee0-4918-afd5-82afaaf43d94";
  const put = async (name: string, date: number, turns: [string, string][]) => {
    const path = join(dir, name + ".jsonl");
    await writeFile(path, turns.map(([role, content]) => JSON.stringify({ cwd: root, type: role, message: { role, content } })).join("\n"));
    await utimes(path, date, date);
  };
  await put(id, 1000, [["user", "核对保存失败时的错误提示"], ["assistant", "已经做了初步检查"]]);
  await put("newer", 2000, [["user", "检查重复通知"]]);
  const appBundle = "com.anthropic.claude";
  expect(await adapter.collect(root, { appBundle, sessionTitle: "核对保存失败" })).toMatchObject({
    activeThreadId: id, threadMatch: "loose", userTurns: ["核对保存失败时的错误提示"],
    text: "assistant: 已经做了初步检查",
  });
  expect((await adapter.collect(root, { appBundle, sessionKey: `window|${id}` })).threadMatch).toBe("key");
  expect(await adapter.collect(root, { appBundle, sessionTitle: "别的窗口" })).toEqual({ id: "claude", text: "user: 检查重复通知" });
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

test("Git recent changes summarize staged and unstaged edits, scrub secrets and cap work by file and line", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = scratch;
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-C", root, ...args]);
    if (run.exitCode) throw new Error(run.stderr.toString());
  };
  git("init", "-b", "fixture");
  const files = ["old.ts", "small.ts", "long.ts", "many.ts", "focus.ts"];
  const skipped = ["package-lock.json", "generated/output.ts", ".env.local", "blob.bin", "huge.ts"];
  await mkdir(join(root, "generated"));
  await Promise.all([...files, ...skipped].map(name => writeFile(join(root, name),
    name === "blob.bin" ? Buffer.from([0, 0, 1]) : name === "huge.ts" ? "x".repeat(130 * 1024) : "const base = false;\n")));
  // Stage a baseline in an unborn repository. The staged file introduced below has no working-tree diff.
  git("add", ".");
  await writeFile(join(root, "focus.ts"), "\nimport staged from 'omitted';\n}\nconst stagedRequest = 'fixture-key-fragment';\n");
  git("add", "focus.ts");
  await writeFile(join(root, "focus.ts"), "\nimport current from 'omitted';\n};\nconst worktreeRequest = true;\nPASSWORD=example-hidden-value\n");
  await writeFile(join(root, "many.ts"), Array.from({ length: 20 }, (_, i) => `const change${i} = true;`).join("\n"));
  await writeFile(join(root, "long.ts"), "long line " + "🚦".repeat(400) + "\n");
  await writeFile(join(root, "small.ts"), "const smallSection = true;\n");
  await writeFile(join(root, "old.ts"), "const oldest = true;\n");
  await writeFile(join(root, "huge.ts"), "const shrunken = true;\n");
  await writeFile(join(root, "blob.bin"), Buffer.from([0, 2, 3]));
  await Promise.all([...files, ...skipped].map((name, index) => utimes(join(root, name), 1000 + index, 1000 + index)));

  const chunk = await new GitAdapter(new SecretScrubber("fixture-key-fragment")).recentChanges(root);
  expect(chunk.id).toBe("recent_changes");
  const sections = chunk.text.split("\n\n");
  expect(sections.map(section => section.split("\n")[0])).toEqual(["focus.ts", "many.ts", "long.ts", "small.ts"]);
  expect(sections[0]).toContain("stagedRequest = '[REDACTED]'");
  expect(sections[0]).toContain("worktreeRequest = true");
  expect(sections[0]).not.toMatch(/example-hidden-value|fixture-key-fragment|import |^[-+] \}[;]?$/mu);
  expect(sections[1].split("\n").slice(1)).toHaveLength(12);
  expect(sections[2]).toEndWith("…");
  expect(chunk.text.isWellFormed()).toBe(true);
  expect(chunk.text.length).toBeLessThanOrEqual(recentChangesLimit);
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

test("a matched Codex log keeps five user-led exchanges and a 600-character answer tail when there is no draft", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const id = "481586ac-cee0-4918-afd5-82afaaf43d94";
  const path = await codexSession(home, "rollout-last-turn-" + id, root, "开头的旧请求");
  const rows = Array.from({ length: 7 }, (_, i) => [
    rollout("user", `第 ${i + 1} 轮请求`),
    rollout("assistant", i === 6 ? "头".repeat(300) + "尾".repeat(570) + "\n先复查吗？" : `第 ${i + 1} 轮回复`),
  ]).flat();
  await writeFile(path, jsonl(sessionMeta(root), ...rows));
  const adapter = new CodexAdapter(home, 2);
  const sessionKey = `window|${id}`;
  const noDraft = await adapter.collect(root, { sessionKey, draftText: "  \n" });
  expect(noDraft.recentDialogue?.match(/^user: /gmu)).toHaveLength(5);
  expect(noDraft.recentDialogue).toStartWith("user: 第 3 轮请求");
  expect(noDraft.recentDialogue).toEndWith("先复查吗？");
  expect(noDraft.lastAssistant).toHaveLength(600);
  expect(noDraft.lastAssistant).toEndWith("先复查吗？");
  const withDraft = await adapter.collect(root, { sessionKey, draftText: "准备调整校验" });
  expect(withDraft.text).toEqual(noDraft.text);
  expect(withDraft.lastAssistant).toBeUndefined();
  expect(withDraft.recentDialogue).toBeUndefined();
});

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
  expect(result.threadMatch).toBe(format === "indexed" ? "exact" : "loose");
  expect(result.userTurns).toEqual(["Compare Freehand and Pi", "Check Pi against Freehand on our project"]);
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

test("Codex advisor mode requires an exact identity and exposes only local peer excerpts", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const current = "481586ac-cee0-4918-afd5-82afaaf43d94";
  const peer = "581586ac-cee0-4918-afd5-82afaaf43d94";
  const duplicate = "681586ac-cee0-4918-afd5-82afaaf43d94";
  const currentPath = await codexSession(home, `rollout-current-${current}`, root, "当前对话的目标");
  const peerPath = await codexSession(home, `rollout-peer-${peer}`, root, "其他对话的重要结论");
  const duplicatePath = await codexSession(home, `rollout-duplicate-${duplicate}`, root, "重复标题的对话");
  await writeCodexIndex(home, [
    { id: current, cwd: root, path: currentPath, recency: 3, title: "当前项目参谋" },
    { id: "alias", cwd: root, path: currentPath, recency: 4, title: "同一条记录的别名" },
    { id: peer, cwd: root, path: peerPath, recency: 2, title: "重复标题" },
    { id: duplicate, cwd: root, path: duplicatePath, recency: 1, title: "重复标题" },
    { id: "archived", cwd: root, path: peerPath, recency: 9, title: "归档结论", archived: true },
    { id: "delegated", cwd: root, path: peerPath, recency: 8, title: "委派结论", source: "subagent" },
  ]);
  const adapter = new CodexAdapter(home);
  const matched = await adapter.collect(root, {
    advisor: true, appBundle: "com.openai.codex", sessionKey: `window|${current}`, sessionTitle: "完全不同的标题",
  });
  expect(matched).toMatchObject({ activeThreadId: current, threadMatch: "key" });
  expect(matched.text).toContain("当前对话的目标");
  expect(matched.peerDialogues?.length).toBeGreaterThanOrEqual(1);
  expect(matched.peerDialogues?.length).toBeLessThanOrEqual(3);
  expect(matched.peerDialogues?.[0]).toContain("其他对话的重要结论");
  expect(matched.peerDialogues?.[0]).not.toContain("归档结论");
  const watch = JSON.parse(await adapter.watchStamp(join(home, ".codex/sessions"), root, {
    advisor: true, appBundle: "com.openai.codex", sessionKey: `window|${current}`,
  }));
  expect(watch.length).toBeGreaterThanOrEqual(2);

  // A missing UUID is a hard miss, even when the window also exposes a valid title.
  expect(await adapter.collect(root, {
    advisor: true, appBundle: "com.openai.codex", sessionKey: "window|781586ac-cee0-4918-afd5-82afaaf43d94",
    sessionTitle: "当前项目参谋",
  })).toEqual({ id: "codex", text: "" });
  // No identity never falls back to the newest project thread.
  expect(await adapter.collect(root, { advisor: true, appBundle: "com.openai.codex" }))
    .toEqual({ id: "codex", text: "" });
  expect(await adapter.watchStamp(join(home, ".codex/sessions"), root, {
    advisor: true, appBundle: "com.openai.codex",
  })).toBe("[]");

  // Complete titles must be unique. A duplicate is treated as unknown.
  const duplicateTitle = await adapter.collect(root, { advisor: true, sessionTitle: "重复标题" });
  expect(duplicateTitle).toEqual({ id: "codex", text: "" });
});

test("Codex advisor title matching preserves symbols and fails closed on an incomplete index schema", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const plus = "781586ac-cee0-4918-afd5-82afaaf43d94";
  const plain = "881586ac-cee0-4918-afd5-82afaaf43d94";
  const plusPath = await codexSession(home, `rollout-plus-${plus}`, root, "A 加号对话");
  const plainPath = await codexSession(home, `rollout-plain-${plain}`, root, "AB 对话");
  await writeCodexIndex(home, [
    { id: plus, cwd: root, path: plusPath, recency: 2, title: "A+B1" },
    { id: plain, cwd: root, path: plainPath, recency: 1, title: "AB1" },
  ]);
  const adapter = new CodexAdapter(home);
  expect(await adapter.collect(root, { advisor: true, sessionTitle: "A+B1" }))
    .toMatchObject({ activeThreadId: plus, threadMatch: "exact" });

  const incompleteHome = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const incompleteRoot = join(incompleteHome, "repo");
  const incompletePath = await codexSession(incompleteHome, `rollout-incomplete-${plus}`, incompleteRoot, "不完整索引");
  await mkdir(join(incompleteHome, ".codex"), { recursive: true });
  const db = new Database(join(incompleteHome, ".codex/state_5.sqlite"));
  try {
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, recency_at INTEGER, title TEXT, name TEXT)");
    db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)").run(plus, incompleteRoot, incompletePath, 1, "不完整索引", null);
  } finally { db.close(); }
  expect(await new CodexAdapter(incompleteHome).collect(incompleteRoot, {
    advisor: true, sessionKey: `window|${plus}`, sessionTitle: "不完整索引",
  })).toEqual({ id: "codex", text: "" });
  await rm(incompleteHome, { recursive: true, force: true });
});

test("Codex advisor rejects a legacy UUID whose session metadata marks it as a subagent object", async () => {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const id = "981586ac-cee0-4918-afd5-82afaaf43d94";
  const path = join(home, ".codex/sessions/2026/01/02", `rollout-subagent-${id}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, jsonl(
    { type: "session_meta", payload: { cwd: root, source: { subagent: { review: {} } } } },
    rollout("user", "不应读入的委派对话"), rollout("assistant", "委派回复"),
  ));
  expect(await new CodexAdapter(home).collect(root, {
    advisor: true, appBundle: "com.openai.codex", sessionKey: `window|${id}`,
  })).toEqual({ id: "codex", text: "" });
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
