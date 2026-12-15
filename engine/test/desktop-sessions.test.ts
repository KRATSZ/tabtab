import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DeepSeekHarnessAdapter, DevinAdapter } from "../src/desktop-sessions";
import { SecretScrubber } from "../src/scrubber";

let home: string;
let repo: string;
let other: string;
beforeEach(async () => {
  home = await mkdtemp(join(import.meta.dir, ".fixture-"));
  repo = join(home, "work/repo");
  other = join(home, "work/repository");
  await Promise.all([repo, other].map(path => mkdir(join(path, ".git"), { recursive: true })));
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

async function put(path: string, data: string | Uint8Array) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

const text = (text: string) => ({ type: "text", text });
const user = (...blocks: unknown[]) => ({ type: "user/message", data: { role: "user", content: blocks } });
const assistant = (...blocks: unknown[]) =>
  ({ type: "assistant/message", data: { message: { role: "assistant", content: blocks } } });

function dshPath(name: string) {
  return join(home, ".dsh/sessions/fixture-bucket", "session-" + name, "session.v4.jsonl.zstd");
}

async function dsh(name: string, cwd: string, date: number, rows: unknown[], seeded = false) {
  const path = dshPath(name);
  const header = { type: "session", version: 4, id: "session-" + name, cwd, isSeeded: seeded };
  const jsonl = [header, ...rows].map(row => typeof row === "string" ? row : JSON.stringify(row)).join("\n");
  await put(path, Bun.zstdCompressSync(jsonl));
  await utimes(path, date, date);
  return path;
}

test("Harness reads the latest repo-scoped v4 text, skipping tools and scrubbing secrets", async () => {
  await dsh("expected", join(repo, "subdir"), 1000, [
    user(text("Earlier check")), "{broken",
    user(text("Check the fixture"), { type: "image", text: "Attachment" }),
    assistant({ type: "reasoning", text: "Private thought" }, text("Done with fixture-secret")),
    { type: "tool/result", data: { role: "user", content: [text("Tool output")] } },
  ]);
  await dsh("other", other, 2000, [user(text("Wrong repo"))]);
  const adapter = new DeepSeekHarnessAdapter(home, 2, new SecretScrubber("fixture-secret"));
  expect(await adapter.collect(repo)).toEqual({
    id: "deepseek-harness", text: "opening_goal: Earlier check\nuser: Check the fixture\nassistant: Done with [REDACTED]",
  });
  expect((await adapter.collect(other)).text).toBe("user: Wrong repo");
  expect((await adapter.collect(join(repo, "nested-other"))).text).toBe("");
});

test("Harness skips a same-workspace transcript for Codex but keeps it for Harness", async () => {
  await dsh("same-workspace", repo, 1000, [user(text("Review the application attachments"))]);
  const adapter = new DeepSeekHarnessAdapter(home);
  expect(await adapter.collect(repo, { appBundle: "com.openai.codex" })).toEqual({
    id: "deepseek-harness", text: "",
  });
  expect(await adapter.collect(repo, { appBundle: "com.deepseek.dsh" })).toEqual({
    id: "deepseek-harness", text: "user: Review the application attachments",
  });
});

test("Harness bounds the newest long message while preserving its final instruction", async () => {
  const fragment = "fixture-private-marker";
  const last = "请只补上取消请求的测试。";
  await dsh("long-message", repo, 1000, [
    user(text(`原目标是检查队列 ${fragment} ${"甲".repeat(750)} 只改引擎。`)), assistant(text("已完成第一轮检查")),
    user(text("请继续验证重试队列。"), text("上下文。".repeat(250)), text(`${fragment} ${last}`)),
  ]);
  const { text: transcript } = await new DeepSeekHarnessAdapter(home, 2, new SecretScrubber(fragment)).collect(repo);
  const [opening, ...recent] = transcript.split("\n");
  expect(opening).toStartWith("opening_goal: 原目标是检查队列 [REDACTED]");
  expect(opening).toEndWith("只改引擎。");
  expect(opening.length).toBeLessThanOrEqual("opening_goal: ".length + 700);
  expect(recent.join("\n")).toStartWith("assistant: 已完成第一轮检查\nuser: 请继续验证重试队列。");
  expect(transcript).toContain(" […] ");
  expect(transcript.endsWith(`[REDACTED] ${last}`)).toBe(true);
  expect(transcript).not.toContain(fragment);
  expect(transcript.split("\nuser: ")[1].length).toBeLessThanOrEqual(700);
});

test("Harness excludes inherited history and follows explicit working-directory changes", async () => {
  const cd = (cwd: string) => ({ type: "working-directory/change", data: { cwd } });
  await dsh("switch", repo, 1000, [
    user(text("Inherited text")),
    { type: "session/end-seed", data: { inherited: true } },
    user(text("First repo turn")), cd(other), assistant(text("Other repo turn")),
    cd(repo), assistant(text("Back in first repo")),
  ], true);
  await put(join(home, ".dsh/storages/fixture-store/sessions/session-switch.json"), JSON.stringify({
    record: { identity: { cwd: repo }, rows: { workingDirectory: { val: repo } } },
  }));
  const adapter = new DeepSeekHarnessAdapter(home);
  expect((await adapter.collect(repo)).text).toBe("user: First repo turn\nassistant: Back in first repo");
  expect((await adapter.collect(other)).text).toBe("assistant: Other repo turn");
  expect((await new DeepSeekHarnessAdapter(home, 1).collect(repo)).text).toBe(
    "opening_goal: First repo turn\nassistant: Back in first repo",
  );
});

test("Harness accepts a standalone UUID session and excludes delegated UUID sessions", async () => {
  const adapter = new DeepSeekHarnessAdapter(home);
  async function uuidSession(index: number, directory: string, delegated: boolean, indexedAsDelegated: boolean) {
    const id = "c3784700-8e72-4874-99e6-00000000000" + index;
    const path = join(home, ".dsh/sessions/fixture-bucket", id, "session.v4.jsonl.zstd");
    await put(path, Bun.zstdCompressSync([
      { type: "session", version: 4, id, cwd: directory, delegationDepth: delegated ? 1 : 0,
        ...(delegated ? { parentSession: "session-parent" } : {}) },
      user(text(delegated ? "Delegated turn" : "Standalone turn")),
    ].map(row => JSON.stringify(row)).join("\n")));
    await utimes(path, index, index);

    const sidecar = join(home, ".dsh/storages/fixture-store/sessions", id + ".json");
    const metadata = {
      version: 7,
      record: { identity: { cwd: directory, formatVersion: 4 },
        rows: { subagent: { val: indexedAsDelegated ? { identity: {} } : {} } } },
    };
    return { sidecar, metadata };
  }

  const standalone = await uuidSession(1, repo, false, false);
  expect((await adapter.collect(repo)).text).toBe("");
  const before = await adapter.watchStamp(adapter.watchPaths()[1]);
  await put(standalone.sidecar, JSON.stringify(standalone.metadata));
  expect(await adapter.watchStamp(adapter.watchPaths()[1])).not.toBe(before);
  for (const [index, directory, delegationInSidecar] of [[2, repo, true], [3, repo, false], [4, other, false]] as const) {
    const delegated = await uuidSession(index, directory, true, delegationInSidecar);
    await put(delegated.sidecar, JSON.stringify(delegated.metadata));
  }
  expect((await adapter.collect(repo)).text).toBe("user: Standalone turn");
  expect((await adapter.collect(other)).text).toBe("");
});

test("Harness skips invalid, oversized compressed and oversized expanded logs", async () => {
  await dsh("valid", repo, 1000, [assistant(text("Fallback text"))]);
  await dsh("expanded", repo, 2000, [user(text("x".repeat(8 * 1024 * 1024)))]);
  await put(dshPath("compressed"), Buffer.alloc(2 * 1024 * 1024 + 1));
  await put(dshPath("bad"), "Invalid zstd");
  await mkdir(dirname(dshPath("linked")), { recursive: true });
  await symlink(dshPath("valid"), dshPath("linked"));
  const adapter = new DeepSeekHarnessAdapter(home);
  expect((await adapter.collect(repo)).text).toBe("assistant: Fallback text");
  const before = await adapter.watchStamp(adapter.watchPaths()[0]);
  await dsh("valid", repo, 3000, [user(text("Updated fixture"))]);
  expect(await adapter.watchStamp(adapter.watchPaths()[0])).not.toBe(before);
  expect((await adapter.collect(repo)).text).toBe("user: Updated fixture");
});

const devin = () => join(home, "Library/Application Support/Devin");
const route = (key: string) => "acp/devin-cli/" + key;

async function itemDatabase(path: string, items: Record<string, unknown>) {
  await mkdir(dirname(path), { recursive: true });
  using db = new Database(path);
  db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
  const insert = db.query("INSERT INTO ItemTable VALUES (?, ?)");
  for (const [key, value] of Object.entries(items)) insert.run(key, JSON.stringify(value));
}

async function devinWorkspace(name: string, location: Record<string, string>, sessions: string[]) {
  const workspace = join(devin(), "User/workspaceStorage", name);
  await put(join(workspace, "workspace.json"), JSON.stringify(location));
  const tab = { entries: sessions.map(key => "/sessions/" + encodeURIComponent(route(key))) };
  await itemDatabase(join(workspace, "state.vscdb"), { "devin.desktopShell.tabs": { tabs: [], closed: [{ tab }] } });
}

async function devinIndex(items: [string, string, number][]) {
  await itemDatabase(join(devin(), "User/globalStorage/state.vscdb"),
    Object.fromEntries(items.map(([key, uuid, lastUpdated]) =>
      ["windsurf.acp.messageStore.session." + route(key), { uuid, lastUpdated }])));
}

function devinPath(id: string) { return join(devin(), "User/acp-messages", id + ".db"); }

async function acp(id: string, messages: [string, unknown][]) {
  const path = devinPath(id);
  await mkdir(dirname(path), { recursive: true });
  using db = new Database(path);
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('schema_version', '6');" +
    "CREATE TABLE messages (position INTEGER PRIMARY KEY, kind TEXT, payload TEXT)");
  const insert = db.query("INSERT INTO messages VALUES (?, ?, ?)");
  for (const [position, [kind, content]] of messages.entries()) {
    insert.run(position, kind, typeof content === "string" ? content : JSON.stringify({ kind, content }));
  }
}

test("Devin joins workspace tabs and the ACP index before collecting scrubbed message text", async () => {
  const expected = "a".repeat(40);
  const foreign = "b".repeat(40);
  const unattached = "c".repeat(40);
  const generated = join(devin(), "Workspaces/fixture/workspace.json");
  await put(generated, JSON.stringify({ folders: [{ path: repo }] }));
  await devinWorkspace("expected", { workspace: pathToFileURL(generated).href }, ["expected"]);
  await devinWorkspace("foreign", { folder: pathToFileURL(other).href }, ["foreign"]);
  await devinIndex([["expected", expected, 1], ["foreign", foreign, 2], ["unattached", unattached, 3]]);
  await acp(expected, [
    ["user_message", [{ content: text("Earlier") }]],
    ["user_message", [{ content: text("Review the fixture") }, { content: { type: "resource", text: "Attachment" } }]],
    ["agent_thought", [{ content: text("Private thought") }]],
    ["agent_message", [{ content: text("Reviewed fixture-secret") }]],
    ["agent_message", '{"broken"'],
  ]);
  await acp(foreign, [["user_message", [{ content: text("Other repo") }]]]);
  await acp(unattached, [["user_message", [{ content: text("Unattached") }]]]);
  const adapter = new DevinAdapter(home, 2, new SecretScrubber("fixture-secret"));
  expect(await adapter.collect(repo)).toEqual({
    id: "devin", text: "user: Review the fixture\nassistant: Reviewed [REDACTED]",
  });
  expect(await adapter.collect(repo, { appBundle: "com.openai.codex" })).toEqual({ id: "devin", text: "" });
  expect((await adapter.collect(repo, { appBundle: "com.exafunction.windsurf" })).text)
    .toContain("user: Review the fixture");
  expect((await adapter.collect(other)).text).toBe("user: Other repo");
  expect((await adapter.collect(join(home, "work/unrelated"))).text).toBe("");
});

test("Devin skips conflicting scopes, bad databases and oversized message stores", async () => {
  const conflicting = "a".repeat(40);
  const corrupt = "b".repeat(40);
  const large = "c".repeat(40);
  const fallback = "d".repeat(40);
  const sharedStore = "e".repeat(40);
  const pending = "f".repeat(40);
  await devinWorkspace("first", { folder: pathToFileURL(repo).href },
    ["conflicting", "corrupt", "large", "fallback", "first-alias", "pending"]);
  await devinWorkspace("second", { folder: pathToFileURL(other).href }, ["conflicting", "second-alias"]);
  await devinIndex([
    ["fallback", fallback, 1], ["large", large, 2], ["corrupt", corrupt, 3], ["conflicting", conflicting, 4],
    ["first-alias", sharedStore, 5], ["second-alias", sharedStore, 6], ["pending", pending, 7],
  ]);
  await acp(conflicting, [["user_message", [{ content: text("Ambiguous scope") }]]]);
  await acp(sharedStore, [["user_message", [{ content: text("Ambiguous store") }]]]);
  await acp(pending, [["user_message", [{ content: text("Uncommitted store") }]]]);
  await put(devinPath(pending) + "-journal", "Fixture journal");
  await put(devinPath(corrupt), "SQLite format 3\0broken");
  await put(devinPath(large), Buffer.alloc(8 * 1024 * 1024 + 1));
  await acp(fallback, [["agent_message", [{ content: text("Older scoped message") }]]]);
  const adapter = new DevinAdapter(home);
  expect((await adapter.collect(repo)).text).toBe("assistant: Older scoped message");
  expect((await adapter.collect(other)).text).toBe("");
  const before = await adapter.watchStamp();
  await utimes(devinPath(fallback), 1000, 1000);
  expect(await adapter.watchStamp()).not.toBe(before);
});

const dshSidecar = (id: string) => join(home, ".dsh/storages/fixture-store/sessions", id + ".json");
const dshTitle = (cwd: string, title: string) => JSON.stringify({
  record: { identity: { cwd }, rows: { workingDirectory: { val: cwd }, title: { val: title } } },
});

test("Harness follows the requested session title even when another session is newer", async () => {
  await dsh("older", repo, 1000, [user(text("旧会话在补文档"))]);
  await dsh("newer", repo, 3000, [user(text("新会话在改缓存"))]);
  await put(dshSidecar("session-older"), dshTitle(repo, "补文档和测试"));
  await put(dshSidecar("session-newer"), dshTitle(repo, "会话缓存隔离"));
  const adapter = new DeepSeekHarnessAdapter(home);
  // Without a hint the newest session still wins.
  expect((await adapter.collect(repo)).text).toBe("user: 新会话在改缓存");
  // The title hint must beat the newer mtime.
  expect(await adapter.collect(repo, { sessionTitle: "补文档和测试" })).toMatchObject({
    text: "user: 旧会话在补文档", activeThreadId: "session-older", threadMatch: "exact", userTurns: ["旧会话在补文档"],
  });
  // A sessionKey that carries the title works the same way.
  expect((await adapter.collect(repo, { sessionKey: "补文档和测试|focus" })).text).toBe("user: 旧会话在补文档");
  // An unknown title degrades to the newest session instead of failing.
  expect(await adapter.collect(repo, { sessionTitle: "查无此会话标题" })).toEqual({ id: "deepseek-harness", text: "user: 新会话在改缓存" });
  // Titles never cross repositories.
  expect((await adapter.collect(other, { sessionTitle: "补文档和测试" })).text).toBe("");
});

test("Harness advisor matches an explicit session key without a sidecar and keeps the latest answer", async () => {
  await dsh("old", repo, 1000, [user(text("同一项目的旧话题")), assistant(text("旧结论"))]);
  await dsh("current", repo, 3000, [user(text("当前话题")), assistant(text("旧助手答复")), user(text("继续核对")), assistant(text("最新助手答复"))]);
  const result = await new DeepSeekHarnessAdapter(home).collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionKey: "com.deepseek.dsh|session-current",
  });
  expect(result).toMatchObject({
    activeThreadId: "session-current", threadMatch: "key", lastAssistant: "最新助手答复", advisorLastAssistant: "最新助手答复",
  });
  expect(result.threadFingerprint).toMatch(/^[a-f0-9]{64}$/u);
  expect(result.recentDialogue).toContain("user: 继续核对");
  expect(result.recentDialogue).toContain("assistant: 最新助手答复");
  const draft = await new DeepSeekHarnessAdapter(home).collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionKey: "session-current", hasDraft: true,
  });
  expect(draft.advisorLastAssistant).toBeUndefined();
});

test("Harness advisor does not carry an earlier answer past the current user turn", async () => {
  await dsh("waiting", repo, 1000, [user(text("先前问题")), assistant(text("先前回答")), user(text("当前还在等回复"))]);
  const result = await new DeepSeekHarnessAdapter(home).collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionKey: "session-waiting",
  });
  expect(result).toMatchObject({ activeThreadId: "session-waiting", lastAssistant: "先前回答", advisorLastAssistant: "" });
});

test("Harness advisor keeps the beginning and conclusion of a long latest answer", async () => {
  const long = `结论先行：先停手 ${"中间证据。".repeat(900)} 最后动作：只补一条回归测试。`;
  await dsh("long-answer", repo, 1000, [user(text("当前问题")), assistant(text(long))]);
  const result = await new DeepSeekHarnessAdapter(home).collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionKey: "session-long-answer",
  });
  expect(result.advisorLastAssistant).toStartWith("结论先行：先停手");
  expect(result.advisorLastAssistant).toEndWith("最后动作：只补一条回归测试。");
  expect(result.advisorLastAssistant.length).toBeLessThanOrEqual(4_000);
});

test("Harness streams a compressed frame above 2MiB without retaining its transcript", async () => {
  let state = 0x12345678;
  const chunks: unknown[] = [];
  for (let index = 0; index < 80; index++) {
    let body = "";
    for (let offset = 0; offset < 64 * 1024; offset++) {
      state = (Math.imul(state, 1664525) + 1013904223) | 0;
      body += String.fromCharCode(97 + ((state >>> 24) % 26));
    }
    chunks.push(user(text(body)));
  }
  const path = await dsh("streamed", repo, 1000, [
    ...chunks, assistant(text("流式读取后仍保留最终结论。")),
  ]);
  expect((await stat(path)).size).toBeGreaterThan(2 * 1024 * 1024);
  const result = await new DeepSeekHarnessAdapter(home).collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionKey: "session-streamed",
  });
  expect(result).toMatchObject({
    activeThreadId: "session-streamed", lastAssistant: "流式读取后仍保留最终结论。", advisorLastAssistant: "流式读取后仍保留最终结论。",
  });
  expect(result.text).toContain("流式读取后仍保留最终结论。");
});

test("Harness advisor uses an opening turn when an older sidecar has no title and does not fall back", async () => {
  await dsh("older", repo, 1000, [user(text("补文档和测试")), assistant(text("旧进度"))]);
  await dsh("newer", repo, 3000, [user(text("会话缓存隔离")), assistant(text("新进度"))]);
  const adapter = new DeepSeekHarnessAdapter(home);
  expect(await adapter.collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionTitle: "补文档和测试",
  })).toMatchObject({ activeThreadId: "session-older", threadMatch: "exact", lastAssistant: "旧进度" });
  expect(await adapter.collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionTitle: "不存在的会话",
  })).toEqual({ id: "deepseek-harness", text: "" });
});

test("Harness advisor treats an explicit ID as the only candidate, even with a duplicate title", async () => {
  await dsh("wanted", repo, 1000, [user(text("当前会话")), assistant(text("当前答复"))]);
  await dsh("other", repo, 2000, [user(text("另一会话")), assistant(text("另一答复"))]);
  await put(dshSidecar("session-wanted"), dshTitle(repo, "同一个标题"));
  await put(dshSidecar("session-other"), dshTitle(repo, "同一个标题"));
  const adapter = new DeepSeekHarnessAdapter(home);
  expect(await adapter.collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionKey: "com.deepseek.dsh|session-wanted", sessionTitle: "同一个标题",
  })).toMatchObject({ activeThreadId: "session-wanted", threadMatch: "key" });
  expect(await adapter.collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionKey: "com.deepseek.dsh|session-missing", sessionTitle: "同一个标题",
  })).toEqual({ id: "deepseek-harness", text: "" });
});

test("Harness advisor fails closed when an exact-title sibling is damaged", async () => {
  await dsh("healthy", repo, 1000, [user(text("健康会话")), assistant(text("健康答复"))]);
  await put(dshPath("damaged"), Buffer.from("not a zstd session"));
  await put(dshSidecar("session-healthy"), dshTitle(repo, "同名会话"));
  await put(dshSidecar("session-damaged"), dshTitle(repo, "同名会话"));
  expect(await new DeepSeekHarnessAdapter(home).collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionTitle: "同名会话",
  })).toEqual({ id: "deepseek-harness", text: "" });
});

test("Harness rejects delegated legacy session IDs", async () => {
  await dsh("delegated-legacy", repo, 1000, [user(text("委托会话")), assistant(text("委托答复"))]);
  await put(dshSidecar("session-delegated-legacy"), JSON.stringify({
    version: 7,
    record: { identity: { cwd: repo, formatVersion: 4 }, rows: {
      workingDirectory: { val: repo }, title: { val: "委托会话" }, subagent: { val: { identity: {} } },
    } },
  }));
  expect(await new DeepSeekHarnessAdapter(home).collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionKey: "session-delegated-legacy", sessionTitle: "委托会话",
  })).toEqual({ id: "deepseek-harness", text: "" });
  const headerDelegated = dshPath("delegated-header");
  await put(headerDelegated, Bun.zstdCompressSync([
    { type: "session", version: 4, id: "session-delegated-header", cwd: repo, delegationDepth: 1, parentSession: "session-parent" },
    user(text("委托头会话")), assistant(text("委托头答复")),
  ].map(row => JSON.stringify(row)).join("\n")));
  expect(await new DeepSeekHarnessAdapter(home).collect(repo, {
    advisor: true, appBundle: "com.deepseek.dsh", sessionKey: "session-delegated-header", sessionTitle: "委托头会话",
  })).toEqual({ id: "deepseek-harness", text: "" });
});
