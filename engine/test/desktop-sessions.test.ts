import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DeepSeekHarnessAdapter } from "../src/desktop-sessions";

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

const dshSidecar = (id: string) => join(home, ".dsh/storages/fixture-store/sessions", id + ".json");

async function indexDsh(id: string, title?: string, cwd = repo, version = 7, formatVersion = 4) {
  await put(dshSidecar(id), JSON.stringify({
    version, record: { identity: { cwd, formatVersion },
      rows: { workingDirectory: { val: cwd }, title: { val: title } } },
  }));
}

const resolveDsh = (query: Parameters<DeepSeekHarnessAdapter["resolveDshSession"]>[1], path = repo) =>
  new DeepSeekHarnessAdapter(home).resolveDshSession(path, query, new AbortController().signal);

test("DSH card lookup prefers exact titles, recognizes a clipped window title, and never guesses by recency", async () => {
  const folder = join(repo, "subdir");
  const path = await dsh("target", folder, 1000, [user(text("先定具体修改范围。"))]);
  await indexDsh("session-target", "项目调整与优化讨论", folder);
  await dsh("newer", repo, 2000, [user(text("改动另一份材料。"))]);
  await indexDsh("session-newer", "项目调整与优化讨论记录");
  await dsh("outside", other, 3000, [user(text("在另一个目录。"))]);
  await indexDsh("session-outside", "项目调整与优化讨论", other);
  const expected = { status: "matched", sessionId: "session-target", sessionTitle: "项目调整与优化讨论", path, home } as const;
  expect(await resolveDsh({ sessionTitle: "  项目调整 与优化讨论 — DeepSeek Harness " })).toEqual(expected);
  expect(await resolveDsh({ sessionTitle: "项目调整与优化… — DeepSeek Harness" }, folder)).toEqual(expected);
  expect(await resolveDsh({ sessionTitle: "项目调整与优化" })).toEqual({ status: "unmatched" });
  expect(await resolveDsh({ sessionTitle: "不存在的标题", viewportText: "先定具体修改范围。" })).toEqual({ status: "unmatched" });
  expect(await resolveDsh({})).toEqual({ status: "unmatched" });
  expect(await resolveDsh({ sessionTitle: "  " }, folder)).toEqual({ status: "unmatched" });
  expect(await resolveDsh({ threadId: "session-target" }, other)).toEqual({ status: "unmatched" });
  expect(await resolveDsh({ threadId: path, sessionTitle: "项目调整与优化讨论" })).toEqual({ status: "unmatched" });
  expect(await resolveDsh({ sessionKey: "com.deepseek.dsh|session-target", sessionTitle: "别的标题" })).toEqual(expected);
  expect(await resolveDsh({ threadId: "session-target", sessionKey: "com.deepseek.dsh|session-newer" })).toEqual(expected);
});

test("DSH duplicate or absent titles require a unique, meaningful viewport match, never a tie", async () => {
  const common = "先确认预算上限";
  for (const [name, date, answer] of [["train", 10, "已查到周三去杭州的高铁余票"], ["hotel", 20, "湖边酒店只剩最后一间房"]] as const) {
    await dsh(name, repo, date, [user(text(common)), assistant(text(answer))]);
    await indexDsh("session-" + name, "hi");
  }
  for (const viewportText of [undefined, "", " \n  \t", "已查 到周三", "完全无关的内容", common, common + "\n" + common]) {
    expect(await resolveDsh({ sessionTitle: "HI", viewportText })).toEqual({ status: "unmatched" });
  }
  for (const sessionTitle of ["hi", "HI — DeepSeek Harness", undefined, " "]) {
    expect(await resolveDsh({ sessionTitle, viewportText: "用户：先确认预算上限。\n助手：周三去杭州的高铁余票" }))
      .toMatchObject({ status: "matched", sessionId: "session-train", sessionTitle: "hi" });
  }
  expect(await resolveDsh({ viewportText: "湖边酒店只剩" })).toMatchObject({ sessionId: "session-hotel" });
  expect(await resolveDsh({ sessionTitle: "hi", viewportText: "周三去杭州的\n湖边酒店只剩" })).toEqual({ status: "unmatched" });
  expect(await resolveDsh({ sessionTitle: "hi", viewportText: "先确认预算上限\n湖边酒店只剩" })).toEqual({ status: "unmatched" });
  expect(await resolveDsh({ sessionKey: "session-train|session-hotel", sessionTitle: "hi" })).toEqual({ status: "unmatched" });
});

test("DSH archive changes take effect immediately; an explicit threadId cannot reopen an archived log", async () => {
  const adapter = new DeepSeekHarnessAdapter(home);
  const workspace = join(home, ".dsh/storages/workspace.json");
  const resolve = (query: { sessionTitle?: string; threadId?: string; sessionKey?: string; viewportText?: string }) =>
    adapter.resolveDshSession(repo, query, new AbortController().signal);
  for (const [name, date, message] of [["live", 50, "新会话继续核对日期"], ["old", 100, "原会话只检查酒店房型"]] as const) {
    await dsh(name, repo, date, [user(text(message))]);
    await indexDsh("session-" + name, "Greeting");
  }
  await put(workspace, "invalid JSON");
  expect(await resolve({ sessionTitle: "Greeting" })).toEqual({ status: "unmatched" });
  await put(workspace, JSON.stringify({ global: { archivedSessionIds: ["session-old", 42, null] } }));
  expect(await resolve({ sessionTitle: "Greeting" })).toMatchObject({ status: "matched", sessionId: "session-live" });
  expect(await resolve({ viewportText: "原会话只检查酒店房型" })).toEqual({ status: "unmatched" });
  expect(await resolve({ sessionKey: "com.deepseek.dsh|session-old", sessionTitle: "Greeting" })).toEqual({ status: "unmatched" });
  expect(await resolve({ threadId: "session-old" })).toEqual({ status: "unmatched" });
  await put(workspace, JSON.stringify({ global: { archivedSessionIds: ["session-live", "session-old"] } }));
  expect(await resolve({ sessionTitle: "Greeting" })).toEqual({ status: "unmatched" });
});

test("DSH retains the ID of a new session, including missing logs and logs with no human request", async () => {
  const sessionId = "session-new";
  const sessionTitle = "刚建的对话";
  expect(await resolveDsh({ threadId: sessionId })).toEqual({ status: "unstarted", sessionId });
  await indexDsh(sessionId, sessionTitle);
  const fresh = { status: "unstarted", sessionId, sessionTitle } as const;
  expect(await resolveDsh({ sessionTitle })).toEqual(fresh);
  for (const rows of [[], [user(text("   "))], [assistant(text("欢迎回来。"))],
    [user(text("<environment_context>自动注入的内容</environment_context>")), user(text("pong"))]]) {
    await dsh("new", repo, 1000, rows);
    expect(await resolveDsh({ threadId: sessionId })).toEqual(fresh);
  }
  await dsh("new", repo, 1000, [user(text("继承来的请求不算")), { type: "session/end-seed", data: { inherited: true } }], true);
  expect(await resolveDsh({ sessionTitle })).toEqual(fresh);
  await dsh("new", repo, 1000, [user(text("新写的一条发言"))]);
  expect(await resolveDsh({ sessionTitle })).toMatchObject({ status: "matched", sessionId });
});

test("DSH skips malformed or unsupported sidecars, enforces the header and honors cancellation", async () => {
  const title = "会话核对";
  await put(dshSidecar("session-broken"), "{");
  await indexDsh("session-future", title, repo, 8);
  await indexDsh("session-wrong", title, repo, 7, 3);
  await indexDsh("session-ok", title);
  await dsh("ok", repo, 10, [user(text("读到这个才对"))]);
  expect(await resolveDsh({ sessionTitle: title })).toMatchObject({ sessionId: "session-ok" });
  expect(await resolveDsh({ threadId: "session-wrong" })).toEqual({ status: "unmatched" });
  const adapter = new DeepSeekHarnessAdapter(home);
  expect(await adapter.resolveDshSession(repo, { sessionTitle: title }, AbortSignal.abort())).toEqual({ status: "unmatched" });
  for (const header of [{ id: "session-unrelated" }, { version: 3 }, { parentSession: "session-parent" },
    { delegationDepth: 1 }, { cwd: other }]) {
    await put(dshPath("ok"), Bun.zstdCompressSync([
      { type: "session", version: 4, id: "session-ok", cwd: repo, ...header }, user(text("不应被读到")),
    ].map(row => JSON.stringify(row)).join("\n")));
    expect(await resolveDsh({ sessionTitle: title })).toEqual({ status: "unmatched" });
  }
  await put(dshPath("ok"), "bad zstd");
  expect(await resolveDsh({ sessionTitle: title })).toEqual({ status: "unmatched" });
});

test("DSH exact UUID keys and prefixed IDs cannot select each other", async () => {
  const id = "c3784700-8e72-4874-99e6-000000000003";
  await dsh(id, repo, 2000, [user(text("另一段更近的对话"))]);
  await indexDsh("session-" + id, "同名对话");
  const path = join(home, ".dsh/sessions/fixture-bucket", id, "session.v4.jsonl.zstd");
  await put(path, Bun.zstdCompressSync([
    { type: "session", version: 4, id, cwd: repo }, user(text("要找的会话内容")),
  ].map(row => JSON.stringify(row)).join("\n")));
  await indexDsh(id, "同名对话");
  expect(await resolveDsh({ sessionKey: "com.deepseek.dsh|" + id })).toEqual({
    status: "matched", sessionId: id, sessionTitle: "同名对话", path, home,
  });
  expect(await resolveDsh({ threadId: "session-" + id })).toMatchObject({ status: "matched", sessionId: "session-" + id });
});

test("DSH viewport checks at most twelve recent logs and never considers inherited, foreign or tool text", async () => {
  for (let i = 0; i < 13; i++) {
    const name = "bounded-" + i;
    await indexDsh("session-" + name, "同名");
    await dsh(name, repo, 1000 + i, [
      user(text("继承来的绝密记录")), { type: "session/end-seed", data: { inherited: true } },
      { type: "working-directory/change", data: { cwd: other } }, user(text("另一个项目的结果")),
      { type: "working-directory/change", data: { cwd: repo } },
      { type: "tool/result", data: { role: "user", content: [text("来自工具的记录")] } },
      user(text(i === 0 ? "只有最老会话提到车票" : i === 1 ? "第十二个会话独有的车次" : "其余消息")),
    ], true);
  }
  for (const viewportText of ["只有最老会话提到车票", "继承来的绝密记录", "另一个项目的结果", "来自工具的记录"]) {
    expect(await resolveDsh({ sessionTitle: "同名", viewportText })).toEqual({ status: "unmatched" });
  }
  expect(await resolveDsh({ sessionTitle: "同名", viewportText: "第十二个会话独有的车次" }))
    .toMatchObject({ status: "matched", sessionId: "session-bounded-1" });
});

test("DSH short titles and punctuation cannot alias another conversation or app chrome", async () => {
  await indexDsh("session-languages", "C++");
  await indexDsh("session-history", "History");
  await dsh("languages", repo, 2000, [user(text("DeepSeek Harness")), assistant(text("这段话讨论的是语言选择"))]);
  await dsh("history", repo, 1000, [user(text("这段话讨论的是版本历史"))]);
  expect(await resolveDsh({ sessionTitle: "C#" })).toEqual({ status: "unmatched" });
  expect(await resolveDsh({ sessionTitle: "C++" })).toMatchObject({ sessionId: "session-languages" });
  expect(await resolveDsh({ sessionTitle: "hi" })).toEqual({ status: "unmatched" });
  expect(await resolveDsh({ sessionTitle: "Hi… — DeepSeek Harness" })).toMatchObject({ sessionId: "session-history" });
  expect(await resolveDsh({ viewportText: "DeepSeek Harness\nNew Chat" })).toEqual({ status: "unmatched" });
});

test("DSH treats an empty file with a verified sidecar as a new conversation", async () => {
  await indexDsh("session-empty", "新建对话");
  await put(dshPath("empty"), "");
  expect(await resolveDsh({ sessionTitle: "新建对话" })).toEqual({
    status: "unstarted", sessionId: "session-empty", sessionTitle: "新建对话",
  });
});
