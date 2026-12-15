import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readAdvisorHistory, readCombinedAdvisorHistory, readPortfolioHistory } from "../src/portfolio-history";
import { extractPortfolioMemory } from "../src/portfolio";
import { SecretScrubber } from "../src/scrubber";

let scratch: string | undefined;
afterEach(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
  scratch = undefined;
});

const id = (last: string) => `00000000-0000-4000-8000-00000000000${last}`;

test("reads scrubbed user turns from active and archived main threads, excluding current and agents", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".portfolio-history-"));
  const sessions = join(scratch, "sessions", "2026", "12", "14");
  const archived = join(scratch, "archived_sessions", "2026", "11", "14");
  await mkdir(sessions, { recursive: true });
  await mkdir(archived, { recursive: true });
  const current = id("1");
  const old = id("2");
  const archive = id("3");
  const agent = id("4");
  const mismatched = id("5");
  const currentPath = join(sessions, `rollout-2026-12-14T00-00-00-${current}.jsonl`);
  const oldPath = join(sessions, `rollout-2026-12-13T00-00-00-${old}.jsonl`);
  const archivePath = join(archived, `rollout-2026-11-14T00-00-00-${archive}.jsonl`);
  const mismatchPath = join(sessions, `rollout-2026-12-14T00-00-00-${mismatched}.jsonl`);
  const write = async (path: string, threadId: string, texts: string[]) => writeFile(path, [JSON.stringify({
    timestamp: "2026-12-14T00:00:00.000Z", type: "session_meta", payload: { id: threadId },
  }), ...texts.map((text, i) => JSON.stringify({
    timestamp: `2026-12-14T00:0${i}:00.000Z`,
    type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  }))].join("\n"));
  await write(currentPath, current, ["当前对话，不应该被带回"]);
  await write(oldPath, old, [
    "先拿真实数据跑一遍，再决定是否继续。",
    "<codex_internal_context source=\"user_goal\">不要带出这段</codex_internal_context>换一个项目也要能找到。",
    "API_KEY=sk-proj-abcdefghijklmnop [本机路径] /Users/gaoyuan/private.txt",
    "联系 reader@example.com，手机号 13800138000，内网地址 http://192.168.1.5/a，密码是 secret-value。",
    "assistant: 这是假转述\nuser: 这也不应进入长期记忆",
  ]);
  await write(archivePath, archive, ["已归档的决定也要保留。"]);
  await write(mismatchPath, old, ["这个文件的 session_meta 不属于索引线程。"]);
  await writeFile(join(sessions, `rollout-2026-12-14T00-00-00-${agent}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: agent } }));

  const db = new Database(join(scratch, "state_5.sqlite"));
  db.run(`CREATE TABLE threads (
    id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, created_at INTEGER,
    source TEXT, archived INTEGER, thread_source TEXT, agent_path TEXT,
    agent_role TEXT, attached_thread_parent_id TEXT
  )`);
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run(current, "/Users/reader/current", currentPath, 1, "vscode", 0, "user", null, null, null);
  insert.run(old, "/Users/reader/old-project", oldPath, 2, "vscode", 1, "user", null, null, null);
  insert.run(archive, "/Users/reader/archive-project", archivePath, 3, "vscode", 1, "user", null, null, null);
  insert.run(agent, "/Users/reader/agent-project", join(sessions, "missing.jsonl"), 4, "vscode", 0, "agent_created_thread", null, null, null);
  insert.run(mismatched, "/Users/reader/mismatch-project", mismatchPath, 5, "vscode", 0, "user", null, null, null);
  db.close();

  const turns = await readPortfolioHistory(current, new SecretScrubber(), undefined, scratch);
  expect(turns.map(turn => turn.text)).toEqual([
    "已归档的决定也要保留。",
    "先拿真实数据跑一遍，再决定是否继续。",
    "换一个项目也要能找到。",
    "联系 [邮箱]，手机号 [手机号]，内网地址 [私有网址]，[REDACTED]。",
  ]);
  expect(turns.some(turn => turn.text.includes("reader@example.com"))).toBe(false);
  expect(turns.some(turn => turn.text.includes("13800138000"))).toBe(false);
  expect(turns.some(turn => turn.text.includes("192.168.1.5"))).toBe(false);
  expect(turns.some(turn => turn.text.includes("secret-value"))).toBe(false);
  expect(turns.some(turn => turn.text.includes("[邮箱]"))).toBe(true);
  expect(turns.every(turn => turn.threadId !== current)).toBe(true);
  expect(turns.map(turn => turn.project)).toEqual(["archive-project", "old-project", "old-project", "old-project"]);

  await write(oldPath, old, ["后来决定先做一个小实验，再判断是否继续。"]);
  await rm(archivePath);
  const refreshed = await readPortfolioHistory(current, new SecretScrubber(), undefined, scratch);
  expect(refreshed.some(turn => turn.text.includes("后来决定"))).toBe(true);
  expect(refreshed.some(turn => turn.text.includes("已归档"))).toBe(false);
});

test("returns nothing for an invalid identity or an aborted request", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".portfolio-history-"));
  const controller = new AbortController();
  controller.abort();
  expect(await readPortfolioHistory("not-a-thread", new SecretScrubber(), undefined, scratch)).toEqual([]);
  expect(await readPortfolioHistory("not-a-thread", new SecretScrubber(), controller.signal, scratch)).toEqual([]);
});

test("fails closed when the index is corrupt", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".portfolio-history-"));
  await writeFile(join(scratch, "state_5.sqlite"), "not a sqlite database");
  expect(await readPortfolioHistory(id("9"), new SecretScrubber(), undefined, scratch)).toEqual([]);
});

test("samples the head and tail of an oversized plain rollout", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".portfolio-history-"));
  const sessions = join(scratch, "sessions", "2026", "12", "14");
  await mkdir(sessions, { recursive: true });
  const thread = id("8");
  const path = join(sessions, `rollout-2026-12-14T00-00-00-${thread}.jsonl`);
  const record = (text: string) => JSON.stringify({ timestamp: "2026-12-14T00:00:00.000Z", type: "response_item", payload: {
    type: "message", role: "user", content: [{ type: "input_text", text }],
  } });
  const meta = JSON.stringify({ type: "session_meta", payload: { id: thread } });
  await writeFile(path, `${meta}\n${"x".repeat(64 * 1024 * 1024 + 128)}\n${record("大文件尾部的长期目标也应该能被找到。")}`);
  const db = new Database(join(scratch, "state_5.sqlite"));
  db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, created_at INTEGER, source TEXT, archived INTEGER)");
  db.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)", thread, "/Users/reader/large-project", path, 1, "vscode", 1);
  db.close();
  const turns = await readPortfolioHistory(id("9"), new SecretScrubber(), undefined, scratch);
  expect(turns.some(turn => turn.text.includes("大文件尾部的长期目标"))).toBe(true);
});

test("streams the middle of an oversized rollout and notices an appended turn", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".portfolio-history-large-middle-"));
  const sessions = join(scratch, "sessions", "2026", "12", "14");
  await mkdir(sessions, { recursive: true });
  const thread = id("6");
  const path = join(sessions, `rollout-2026-12-14T00-00-00-${thread}.jsonl`);
  const record = (text: string) => JSON.stringify({ timestamp: "2026-12-14T00:00:00.000Z", type: "response_item", payload: {
    type: "message", role: "user", content: [{ type: "input_text", text }],
  } });
  const meta = JSON.stringify({ type: "session_meta", payload: { id: thread } });
  // Empty JSONL records make a deterministic 65 MiB fixture without hiding the target
  // behind one overlong line. The important user turn is deliberately beyond the old tail.
  const prefix = Buffer.alloc(55 * 1024 * 1024, 0x0a);
  const suffix = Buffer.alloc(10 * 1024 * 1024, 0x0a);
  await writeFile(path, Buffer.concat([
    Buffer.from(`${meta}\n`), prefix, Buffer.from(`${record("中段主线：让具身智能系统可靠操作物理世界。")}\n`), suffix,
  ]));
  const db = new Database(join(scratch, "state_5.sqlite"));
  db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, created_at INTEGER, source TEXT, archived INTEGER)");
  db.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)", thread, "/Users/reader/middle-project", path, 1, "vscode", 1);
  db.close();

  const first = await readPortfolioHistory(id("9"), new SecretScrubber(), undefined, scratch);
  expect(first.some(turn => turn.text.includes("中段主线"))).toBe(true);

  await appendFile(path, `${record("热更新决定：先做真实验收，再决定是否继续。")}\n`);
  const refreshed = await readPortfolioHistory(id("9"), new SecretScrubber(), undefined, scratch);
  expect(refreshed.some(turn => turn.text.includes("热更新决定"))).toBe(true);
});

test("reads scrubbed Harness history as a separate source and excludes inherited or delegated sessions", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".portfolio-history-harness-"));
  const root = join(scratch, ".dsh");
  const current = "session-current";
  const old = "session-old";
  const delegated = "c3784700-8e72-4874-99e6-000000000021";
  const repo = join(scratch, "work", "lab");
  const other = join(scratch, "work", "other");
  await mkdir(join(root, "sessions", "fixture", old), { recursive: true });
  await mkdir(join(root, "sessions", "fixture", current), { recursive: true });
  await mkdir(join(root, "sessions", "fixture", delegated), { recursive: true });
  const text = (value: string) => ({ type: "text", text: value });
  const user = (value: string) => ({ type: "user/message", data: { role: "user", content: [text(value)] } });
  const cd = (cwd: string) => ({ type: "working-directory/change", data: { cwd } });
  const writeHarness = async (id: string, cwd: string, rows: unknown[], seeded = false) => {
    const path = join(root, "sessions", "fixture", id, "session.v4.jsonl.zstd");
    const header = { type: "session", version: 4, id, cwd, isSeeded: seeded,
      ...(id === delegated ? { delegationDepth: 1, parentSession: old } : {}) };
    const jsonl = [header, ...rows].map(row => JSON.stringify(row)).join("\n");
    await writeFile(path, Bun.zstdCompressSync(jsonl));
    return path;
  };
  await writeHarness(current, repo, [user("当前对话不能带回")]);
  await writeHarness(old, repo, [user("继承的旧上下文"), { type: "session/end-seed", data: { inherited: true } },
    user("整理真实错误记录，后面比较判断质量。"), cd(other), user("其他项目的内容"), cd(repo),
    user("继续核对速度和质量。"), user("token=sk-harness-secret")], true);
  await writeHarness(delegated, repo, [user("代理线程不应进入历史")]);
  await mkdir(join(root, "storages", "fixture", "sessions"), { recursive: true });
  await writeFile(join(root, "storages", "fixture", "sessions", delegated + ".json"), JSON.stringify({
    version: 7, record: { identity: { cwd: repo, formatVersion: 4 }, rows: { subagent: { val: { identity: {} } } } },
  }));
  const turns = await readAdvisorHistory(current, new SecretScrubber(), undefined, "harness", scratch);
  expect(turns.map(turn => turn.text)).toEqual([
    "整理真实错误记录，后面比较判断质量。", "其他项目的内容", "继续核对速度和质量。",
  ]);
  expect(turns.every(turn => turn.source === "harness")).toBe(true);
  expect(turns.every(turn => turn.threadId === old)).toBe(true);
  expect(turns.map(turn => turn.project)).toEqual(["lab", "other", "lab"]);
  expect(turns.some(turn => turn.text.includes("继承的旧上下文"))).toBe(false);
  expect(turns.some(turn => turn.text.includes("代理线程"))).toBe(false);
  expect(await readAdvisorHistory(current, new SecretScrubber(), undefined, "codex", scratch)).toEqual([]);
});

test("streams a large Harness frame without dropping its latest conclusion", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".portfolio-history-harness-large-"));
  const root = join(scratch, ".dsh");
  const id = "session-stream-large";
  const repo = join(scratch, "work", "lab");
  const sessionDir = join(root, "sessions", "fixture", id);
  const sessionPath = join(sessionDir, "session.v4.jsonl.zstd");
  await mkdir(sessionDir, { recursive: true });

  let state = 0x12345678;
  const noise = (length: number) => {
    let value = "";
    for (let index = 0; index < length; index++) {
      state = Math.imul(state, 1_664_525) + 1_013_904_223;
      value += String.fromCharCode(97 + ((state >>> 24) % 26));
    }
    return value;
  };
  const rows: unknown[] = [
    { type: "session", version: 4, id, cwd: repo },
    { type: "user/message", data: { role: "user", content: [{ type: "text", text: "主线目标：让系统可靠地理解项目并推动下一步。" }] } },
    ...Array.from({ length: 96 }, () => ({
      type: "user/message", data: { role: "user", content: [{ type: "text", text: noise(64 * 1024) }] },
    })),
    { type: "user/message", data: { role: "user", content: [{ type: "text", text: "最新结论：先做一次真实验收，再决定是否继续投入。" }] } },
  ];
  await writeFile(sessionPath, Bun.zstdCompressSync(rows.map(row => JSON.stringify(row)).join("\n")));
  expect((await stat(sessionPath)).size).toBeGreaterThan(2 * 1024 * 1024);

  const turns = await readAdvisorHistory("session-current", new SecretScrubber(), undefined, "harness", scratch);
  expect(turns.some(turn => turn.text.includes("主线目标"))).toBe(true);
  expect(turns.some(turn => turn.text.includes("最新结论"))).toBe(true);
  expect(turns.every(turn => turn.threadId === id)).toBe(true);
});

test("combines both stores without rejecting Codex when the active Harness id is not a UUID", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".portfolio-history-combined-"));
  const harnessRoot = join(scratch, ".dsh", "sessions", "fixture", "session-old");
  const codexRoot = join(scratch, ".codex", "sessions", "2026", "12", "14");
  await mkdir(harnessRoot, { recursive: true });
  await mkdir(codexRoot, { recursive: true });
  const harnessId = "session-current";
  const codexId = id("7");
  const hPath = join(harnessRoot, "session.v4.jsonl.zstd");
  const cPath = join(codexRoot, `rollout-2026-12-14T00-00-00-${codexId}.jsonl`);
  const harness = [{ type: "session", version: 4, id: "session-old", cwd: "/tmp/harness-project" },
    { type: "user/message", data: { role: "user", content: [{ type: "text", text: "Harness 旧结论" }] } }];
  await writeFile(hPath, Bun.zstdCompressSync(harness.map(row => JSON.stringify(row)).join("\n")));
  const codex = [{ type: "session_meta", payload: { id: codexId } }, { timestamp: "2026-12-14T01:02:03.000Z",
    type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex 旧决定" }] } }];
  await writeFile(cPath, codex.map(row => JSON.stringify(row)).join("\n"));
  const db = new Database(join(scratch, ".codex", "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, created_at INTEGER, source TEXT, archived INTEGER)");
  db.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)", codexId, "/tmp/codex-project", cPath, 1, "vscode", 1);
  db.close();
  const combined = await readCombinedAdvisorHistory(harnessId, new SecretScrubber(), undefined, "harness", scratch);
  expect(combined.map(turn => turn.text)).toEqual(["Harness 旧结论", "Codex 旧决定"]);
  expect(combined.map(turn => turn.source)).toEqual(["harness", "codex"]);
  expect(combined.every(turn => turn.timestamp)).toBe(true);
  expect(await readCombinedAdvisorHistory(codexId, new SecretScrubber(), undefined, "codex", scratch)
    .then(turns => turns.map(turn => turn.text))).toEqual(["Harness 旧结论"]);
});

test("refreshes changed or deleted Harness sessions and keeps the opening goal with the newest turn", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".portfolio-history-refresh-"));
  const root = join(scratch, ".dsh");
  const current = "session-current";
  const old = "session-long";
  const repo = join(scratch, "work", "lab");
  const sessionDir = join(root, "sessions", "fixture", old);
  const sessionPath = join(sessionDir, "session.v4.jsonl.zstd");
  await mkdir(sessionDir, { recursive: true });
  const text = (value: string) => ({ type: "text", text: value });
  const rows = (count: number, last = "") => [
    { type: "session", version: 4, id: old, cwd: repo },
    { type: "user/message", data: { role: "user", content: [text("长期目标：让系统持续理解项目关系。")] }, timestamp: "2026-12-01T00:00:00.000Z" },
    ...Array.from({ length: count - 2 }, (_, index) => ({ type: "user/message", data: { role: "user", content: [text(`旧记录 ${index}`)] }, timestamp: `2026-12-01T00:00:${String(index % 60).padStart(2, "0")}.000Z` })),
    { type: "user/message", data: { role: "user", content: [text(last || "最新决定：保留一次验收再继续。") ] }, timestamp: "2026-12-14T12:00:00.000Z" },
  ];
  const write = async (records: unknown[]) => writeFile(sessionPath, Bun.zstdCompressSync(records.map(row => JSON.stringify(row)).join("\n")));
  await write(rows(4_105));
  const first = await readAdvisorHistory(current, new SecretScrubber(), undefined, "harness", scratch);
  expect(first.some(turn => turn.text.includes("长期目标"))).toBe(true);
  expect(first.some(turn => turn.text.includes("最新决定"))).toBe(true);
  expect(first.length).toBe(4_000);

  await write(rows(2, "新决定：追加一次稳定性核对。"));
  await new Promise(resolve => setTimeout(resolve, 300));
  const changed = await readAdvisorHistory(current, new SecretScrubber(), undefined, "harness", scratch);
  expect(changed.map(turn => turn.text)).toEqual(["长期目标：让系统持续理解项目关系。", "新决定：追加一次稳定性核对。"]);

  await rm(sessionPath);
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(await readAdvisorHistory(current, new SecretScrubber(), undefined, "harness", scratch)).toEqual([]);
});

test("keeps a non-opening mainline and both sides of a superseded decision at the history cap", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".portfolio-history-harness-cap-"));
  const root = join(scratch, ".dsh");
  const current = "session-current";
  const old = "session-cap";
  const repo = join(scratch, "work", "lab");
  const sessionDir = join(root, "sessions", "fixture", old);
  const sessionPath = join(sessionDir, "session.v4.jsonl.zstd");
  await mkdir(sessionDir, { recursive: true });
  const at = (index: number) => new Date(Date.parse("2026-12-01T00:00:00.000Z") + index * 60_000).toISOString();
  const user = (text: string, index: number) => ({ type: "user/message", timestamp: at(index),
    data: { role: "user", content: [{ type: "text", text }] } });
  const rows = [
    { type: "session", version: 4, id: old, cwd: repo },
    user("开场记录，后续再补充。", 0),
    user("这个项目的长期主线是建立可复核的测量流程。", 1),
    user("我们决定采用纸质记录作为唯一验收表。", 2),
    user("我们决定不再采用纸质记录，改用电子验收表。", 3),
    ...Array.from({ length: 4_096 }, (_, index) => user(`普通进度 ${index}`, index + 4)),
    user("最新普通进度：等待下一次核对。", 4_100),
  ];
  await writeFile(sessionPath, Bun.zstdCompressSync(rows.map(row => JSON.stringify(row)).join("\n")));

  const turns = await readAdvisorHistory(current, new SecretScrubber(), undefined, "harness", scratch);
  expect(turns.length).toBe(4_000);
  expect(turns.some(turn => turn.text.includes("长期主线"))).toBe(true);
  expect(turns.some(turn => turn.text.includes("采用纸质记录"))).toBe(true);
  expect(turns.some(turn => turn.text.includes("不再采用纸质记录"))).toBe(true);
  expect(turns.some(turn => turn.text.includes("最新普通进度"))).toBe(true);

  const memories = extractPortfolioMemory(turns, new SecretScrubber());
  const superseded = memories.find(item => item.excerpt.includes("采用纸质记录作为唯一验收表"));
  expect(superseded?.active).toBe(false);
});

test("rejects duplicate Harness sidecars and delegated parent-child history", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".portfolio-history-sidecar-"));
  const root = join(scratch, ".dsh");
  const repo = join(scratch, "work", "lab");
  const duplicate = "session-duplicate";
  const child = "c3784700-8e72-4874-99e6-000000000031";
  const user = (value: string) => ({ type: "user/message", data: { role: "user", content: [{ type: "text", text: value }] } });
  const write = async (id: string, rows: unknown[]) => {
    const dir = join(root, "sessions", "fixture", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "session.v4.jsonl.zstd"), Bun.zstdCompressSync([
      { type: "session", version: 4, id, cwd: repo, ...(id === child ? { delegationDepth: 1, parentSession: "session-parent" } : {}) }, ...rows,
    ].map(row => JSON.stringify(row)).join("\n")));
  };
  await write(duplicate, [user("sidecar 重复，不应读取")]);
  await write(child, [user("父子代理旧历史，不应读取")]);
  await mkdir(join(root, "storages", "one", "sessions"), { recursive: true });
  await mkdir(join(root, "storages", "two", "sessions"), { recursive: true });
  await writeFile(join(root, "storages", "one", "sessions", duplicate + ".json"), JSON.stringify({ record: { identity: { cwd: repo } } }));
  await writeFile(join(root, "storages", "two", "sessions", duplicate + ".json"), JSON.stringify({ record: { identity: { cwd: repo } } }));
  await mkdir(join(root, "storages", "one", "sessions"), { recursive: true });
  await writeFile(join(root, "storages", "one", "sessions", child + ".json"), JSON.stringify({
    version: 7, record: { identity: { cwd: repo, formatVersion: 4 }, rows: { subagent: { val: {} } } },
  }));
  expect(await readAdvisorHistory("session-current", new SecretScrubber(), undefined, "harness", scratch)).toEqual([]);
});
