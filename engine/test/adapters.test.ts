import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CodexAdapter } from "../src/adapters";

let scratch: string | undefined;
afterEach(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }); scratch = undefined; });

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

const cardId = (index: number) => "01a28275-3439-7ef2-b7c9-" + String(index).padStart(12, "0");
async function cardFixture() {
  const home = scratch = await mkdtemp(join(import.meta.dir, ".fixture-"));
  const root = join(home, "repo");
  const state = join(home, ".codex/state_5.sqlite");
  const index = join(home, ".codex/session_index.jsonl");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(dirname(state));
  const adapter = new CodexAdapter(home);
  const lookup = (query: Parameters<CodexAdapter["resolveCodexSession"]>[1]) =>
    adapter.resolveCodexSession(root, query, new AbortController().signal);
  return { home, root, state, index, adapter, lookup };
}

test("Codex cards match the latest name or first question in a subdirectory, with exact before prefix", async () => {
  const { home, root, index, lookup, adapter } = await cardFixture();
  const cwd = join(root, "src");
  const id = cardId(1);
  const path = await codexSession(home, `rollout-date-${id}_${cardId(9)}`, cwd, "第一条用户提问");
  const other = await codexSession(home, "rollout-date-" + cardId(2), root, "别的主题");
  await writeCodexIndex(home, [
    { id, cwd, path, recency: 1, name: "FLEX-physicalAGI", title: "第一条用户提问" },
    { id: cardId(2), cwd: root, path: other, recency: 3, name: "FLEX-physicalAGI 实验记录" },
    { id: cardId(3), cwd: join(home, "repo-other"), path: other, recency: 2, name: "FLEX-physicalAGI" },
  ]);
  await writeFile(index, jsonl(
    { id, thread_name: "重命名后的对话", updated_at: "2026-12-17T02:00:00Z" },
    { id, thread_name: "过期的名称", updated_at: "2026-12-16T02:00:00Z" },
    { id: cardId(7), thread_name: "没有记录" },
  ));
  const expected = { status: "matched" as const, sessionId: id, sessionTitle: "重命名后的对话", home, path };
  for (const sessionTitle of ["FLEX-physicalAGI — Codex", "重命名后的对话 - Codex", "重命名后…", "第一条用户提问"]) {
    expect(await lookup({ sessionTitle })).toEqual(expected);
  }
  for (const sessionTitle of ["过期的名称", "没有记录", "FLEX…", "完全不同", "FLEXphysicalAGI"]) {
    expect(await lookup({ sessionTitle })).toEqual({ status: "unmatched" });
  }
  expect(await lookup({ threadId: id, sessionTitle: "不同标题" })).toEqual(expected);
  expect(await lookup({ sessionKey: "com.openai.codex|" + id })).toEqual(expected);
  expect(await lookup({ threadId: path, sessionTitle: "FLEX-physicalAGI" })).toEqual({ status: "unmatched" });
  expect(await lookup({ threadId: cardId(3) })).toEqual({ status: "unmatched" });
  expect(await lookup({ sessionKey: id + "|" + cardId(2) })).toEqual({ status: "unmatched" });
  expect(await adapter.resolveCodexSession(root, { threadId: id }, AbortSignal.abort())).toEqual({ status: "unmatched" });
});

test("Codex card eligibility cannot be bypassed by ID, session key, title or a leftover rollout", async () => {
  const { home, root, index, lookup } = await cardFixture();
  const filters = [{ archived: true }, { source: "subagent" }, { source: '{"nested":{"SubAgent":{}}}' },
    { source: "exec" }, { source: "worker-subagent-review" }, { parent: cardId(8) }];
  const rows = await Promise.all(filters.map(async (fields, index) => ({
    id: cardId(index), cwd: root, path: await codexSession(home, "rollout-date-" + cardId(index), root, "不能读到的对话"),
    name: "不可用" + index, recency: index, ...fields,
  })));
  await writeCodexIndex(home, rows);
  await writeFile(index, jsonl(...rows.map(row => ({ id: row.id, thread_name: "改名" + row.name }))));
  for (const row of rows) {
    for (const query of [{ threadId: row.id }, { sessionKey: "window|" + row.id }, { sessionTitle: row.name },
      { sessionTitle: "改名" + row.name }, { viewportText: "不能读到的对话" }]) {
      expect(await lookup(query)).toEqual({ status: "unmatched" });
    }
  }
});

test("Codex cards reject a different thread's filename or session header, even with an exact index hit", async () => {
  const { home, root, lookup } = await cardFixture();
  const id = cardId(1), foreign = cardId(2);
  const path = await codexSession(home, "rollout-" + foreign, root, "另一段对话的内容");
  const own = await codexSession(home, "rollout-" + cardId(3), root, "自己的内容");
  await writeFile(own, jsonl({ type: "session_meta", payload: { id: foreign, cwd: root } }, rollout("user", "不同会话")));
  await writeCodexIndex(home, [
    { id, cwd: root, path, name: "错误路径", recency: 1 },
    { id: cardId(3), cwd: root, path: own, name: "错误标识", recency: 2 },
  ]);
  expect(await lookup({ threadId: id })).toEqual({ status: "unmatched" });
  expect(await lookup({ sessionTitle: "错误标识" })).toEqual({ status: "unmatched" });
});

test("Codex duplicate and absent titles rely on visible text, reject ties and never default to the latest thread", async () => {
  const { home, root, lookup } = await cardFixture();
  const title = "出行的共同标题";
  const common = "先核对预算上限";
  const rows = await Promise.all(["周三去杭州的高铁票", "湖边酒店只剩一间房"].map(async (answer, index) => {
    const id = cardId(index);
    const path = await codexSession(home, "rollout-" + id, root, common);
    await writeFile(path, jsonl(sessionMeta(root), rollout("user", common), rollout("assistant", answer)));
    return { id, cwd: root, path, recency: index, name: title };
  }));
  await writeCodexIndex(home, rows);
  for (const sessionTitle of [undefined, "", title, title + " — Codex"]) {
    for (const viewportText of [undefined, "湖边 酒店只", common, "周三去杭州的\n湖边酒店只剩", "未出现的正文", title]) {
      expect(await lookup({ sessionTitle, viewportText })).toEqual({ status: "unmatched" });
    }
    expect(await lookup({ sessionTitle, viewportText: "用户：" + common + "。\n周三去杭州的高铁票" }))
      .toMatchObject({ status: "matched", sessionId: rows[0].id });
    expect(await lookup({ sessionTitle, viewportText: "湖边酒店只剩" })).toMatchObject({ sessionId: rows[1].id });
  }
  expect(await lookup({ sessionTitle: "不存在", viewportText: common + "。周三去杭州的高铁票" })).toEqual({ status: "unmatched" });
});

test("Codex card lookup reads a live WAL without name or parent columns and limits viewport probes to 12", async () => {
  const { home, root, state, lookup } = await cardFixture();
  using db = new Database(state);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE threads(id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, updated_at INTEGER, title TEXT, archived INTEGER, source TEXT)`);
  for (let i = 0; i < 13; i++) {
    const id = cardId(i);
    const path = await codexSession(home, "rollout-" + id, root, i === 0 ? "最老一条证据独有" : i === 12 ? "最新一条证据独有" : "没有相关材料");
    db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, 0, 'vscode')").run(id, root, path, i, "对话名称" + i);
  }
  expect(await lookup({ viewportText: "最老一条证据独有" })).toEqual({ status: "unmatched" });
  expect(await lookup({ viewportText: "最新一条证据独有" })).toMatchObject({ status: "matched", sessionId: cardId(12) });
  expect(await lookup({ sessionTitle: "对话名称0" })).toMatchObject({ status: "matched", sessionId: cardId(0) });
});

test("Codex unstarted cards retain IDs, verify replacement logs, and reject unsafe paths and foreign turns", async () => {
  const { home, root, lookup, adapter } = await cardFixture();
  const id = cardId(1);
  const path = await codexSession(home, "rollout-original-" + id, root, "第一条用户提问");
  const named = { id, cwd: root, path, recency: 1, name: "刚建的对话" };
  const outside = join(home, "rollout-outside.jsonl");
  await writeFile(outside, jsonl(sessionMeta(root), rollout("user", "越界正文")));
  await writeCodexIndex(home, [named, { ...named, id: cardId(2), name: "越界", path: outside }]);
  expect(await lookup({ threadId: cardId(2) })).toEqual({ status: "unmatched" });
  await rm(path);
  const expected = { status: "unstarted" as const, sessionId: id, sessionTitle: named.name };
  expect(await lookup({ sessionTitle: named.name })).toEqual(expected);
  for (const body of ["", jsonl(sessionMeta(root), rollout("assistant", "欢迎回来")),
    jsonl(sessionMeta(root), rollout("user", "<environment_context>自动注入</environment_context>"), rollout("user", "pong"))]) {
    await writeFile(path, body);
    expect(await lookup({ threadId: id })).toEqual(expected);
  }
  await rm(path);
  await symlink(outside, path);
  expect(await lookup({ threadId: id })).toEqual({ status: "unmatched" });
  await rm(path);
  await link(outside, path);
  expect(await lookup({ threadId: id })).toEqual({ status: "unmatched" });
  await rm(path);
  const replacement = await codexSession(home, "rollout-new-" + id, root, "找回移动过的日志");
  await writeFile(replacement, jsonl(sessionMeta(root), rollout("user", "保留当前项目内容"),
    { type: "turn_context", payload: { cwd: join(home, "other") } }, rollout("user", "别的项目"),
    { type: "turn_context", payload: { cwd: root } }, rollout("assistant", "已经回到项目")));
  const match = await adapter.resolveCodexSession(root, { threadId: id }, new AbortController().signal, true);
  expect(match).toMatchObject({ status: "matched", sessionId: id, path: replacement, messages: [
    { role: "user", text: "保留当前项目内容" }, { role: "assistant", text: "已经回到项目" },
  ] });
});
