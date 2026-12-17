import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CardService } from "../src/precompute";
import { router } from "../src/rpc";
import { noteContentHash, notePath } from "../src/session-notes";
import { cachePath, degradedCard, PROMPT_VERSION } from "../src/session-card";

const threadId = "01a22bb7-67cb-78e1-983c-1f260aa9816d";
const appBundle = "com.openai.codex";
const card = { title: "整理课程", why: "为了方便复习。", progress: "已完成22/40节。", remind: "先核对下一节课的时间。" };
const reply = () => Response.json({ choices: [{ message: { content: JSON.stringify(card) } }] });
let home: string, repoPath: string, path: string, cache: string;
let dispatch: ReturnType<typeof router>, calls: number;
let lastRequest: string;
let fetchModel: (signal: AbortSignal) => Promise<Response>;

beforeEach(async () => {
  home = await mkdtemp(join(import.meta.dir, ".card-rpc-"));
  repoPath = join(home, "repo");
  path = join(home, ".codex/sessions/2026/12/01", "rollout-2026-12-01-" + threadId + ".jsonl");
  cache = cachePath(home, threadId);
  for (const dir of [dirname(path), dirname(cache), join(repoPath, ".git")]) await mkdir(dir, { recursive: true });
  await writeFile(path, [
    { type: "session_meta", payload: { cwd: repoPath } },
    { type: "response_item", payload: { type: "message", role: "user", content: "帮我整理课程。" } },
  ].map(row => JSON.stringify(row)).join("\n"));
  calls = 0;
  lastRequest = "";
  fetchModel = async () => reply();
  const mock = (async (_url: unknown, init?: RequestInit) => {
    calls++;
    lastRequest = String(init?.body);
    return fetchModel(init!.signal!);
  }) as unknown as typeof fetch;
  dispatch = router(new CardService(home,
    { API_KEY: "mock", MODEL: "test-model", BASE_URL: "https://mock.invalid" }, mock));
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

async function read(overrides = {}, signal?: AbortSignal) {
  const result = await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "card.read",
    params: { repoPath, threadId, appBundle, ...overrides } }), signal);
  return JSON.parse(result!).result.card;
}

test("card.read serves a matching cache without a model call and exposes only safe text", async () => {
  await writeFile(cache, JSON.stringify({ ...card, session: path, mtimeMs: (await stat(path)).mtimeMs,
    promptVersion: PROMPT_VERSION, why: "查阅 " + path, progress: threadId + " 见 README.md、记录.pdf、session-demo" }));
  const value = await read();
  expect(Object.keys(value).sort()).toEqual(["progress", "remind", "title", "why"]);
  expect(value.title).toBe(card.title);
  for (const hidden of [path, threadId, "README.md", "记录.pdf", "session-demo", "jsonl", "/"]) expect(JSON.stringify(value)).not.toContain(hidden);
  expect(calls).toBe(0);
});

test("card.read generates on miss, reuses the card, and refreshes on version or mtime changes", async () => {
  expect(await read()).toEqual(card);
  expect(await read()).toEqual(card);
  expect(calls).toBe(1);
  const old = await Bun.file(cache).json();
  await writeFile(cache, JSON.stringify({ ...old, promptVersion: "old" }));
  expect(await read()).toEqual(card);
  await utimes(path, 1000, 1000);
  expect(await read()).toEqual(card);
  expect(calls).toBe(3);
});

test("card.read resolves only the matching Harness session and project", async () => {
  const id = "session-course";
  const file = join(home, ".dsh/sessions/bucket", id, "session.v4.jsonl.zstd");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, Bun.zstdCompressSync([
    { type: "session", version: 4, id, cwd: repoPath },
    { type: "user/message", data: { role: "user", content: [{ type: "text", text: "帮我复习。" }] } },
  ].map(row => JSON.stringify(row)).join("\n")));
  const params = { threadId: id, appBundle: "com.deepseek.dsh" };
  expect(await read(params)).toEqual(card);
  expect(await read({ ...params, repoPath: dirname(path) })).toBeNull();
  expect(await read({ threadId: id })).toBeNull();
  expect(calls).toBe(1);
});

test("card.read never guesses a missing conversation or accepts a path as its identity", async () => {
  for (const params of [{ threadId: threadId.replace("01", "02") }, { threadId: path },
    { repoPath: dirname(path) }]) expect(await read(params)).toBeNull();
  expect(calls).toBe(0);
});

test("card.read stops at eight seconds even if the model ignores cancellation, without caching a late reply", async () => {
  let finish!: (response: Response) => void;
  let signal!: AbortSignal;
  fetchModel = current => { signal = current; return new Promise(resolve => { finish = resolve; }); };
  const started = performance.now();
  expect(await read()).toMatchObject({ title: "未能生成", degraded: true });
  const elapsed = performance.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(7900);
  expect(elapsed).toBeLessThan(9_500);
  expect(signal.aborted).toBe(true);
  finish(reply());
  await Bun.sleep(30);
  expect(await Bun.file(cache).exists()).toBe(false);
}, 12_000);

test("card.read hides provider errors, never caches a failure and can retry", async () => {
  fetchModel = async () => { throw new Error(path); };
  const failed = await read();
  expect(failed).toMatchObject({ title: "未能生成", degraded: true });
  expect(JSON.stringify(failed)).not.toContain(path);
  expect(await Bun.file(cache).exists()).toBe(false);
  fetchModel = async () => reply();
  expect(await read()).toEqual(card);
});

const dshBundle = "com.deepseek.dsh";
const courseId = "session-course";
const courseTitle = "复习课程";

async function call(method: string, params: object, client?: AbortSignal) {
  const reply = await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 9, method, params }), client);
  return JSON.parse(reply!);
}

async function dshRead(query: object = {}, client?: AbortSignal) {
  const reply = await call("card.read", { repoPath, appBundle: dshBundle, ...query }, client);
  expect(reply.error).toBeUndefined();
  return reply.result;
}

async function harness(id: string, title: string, content?: string) {
  const file = join(home, ".dsh/sessions/bucket", id, "session.v4.jsonl.zstd");
  const meta = join(home, ".dsh/storages/session_projcache/sessions", id + ".json");
  await mkdir(dirname(meta), { recursive: true });
  await writeFile(meta, JSON.stringify({ version: 7, record: {
    identity: { cwd: repoPath, formatVersion: 4 }, rows: { title: { val: title } },
  } }));
  if (content !== undefined) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, Bun.zstdCompressSync([
      { type: "session", version: 4, id, cwd: repoPath },
      { type: "user/message", data: { role: "user", content: [{ type: "text", text: content }] } },
    ].map(row => JSON.stringify(row)).join("\n")));
  }
  return file;
}

test("card.read validates the directory, bundle and optional hints before dispatch", async () => {
  for (const invalid of [
    { repoPath: "relative" }, { repoPath: join(home, "missing") }, { repoPath: path }, { appBundle: undefined },
    { appBundle: "" }, { appBundle: "unknown", threadId }, { threadId: 42 }, { threadId: "" }, { threadId: "bad\nid" }, { force: "true" },
    { sessionKey: "x".repeat(513) }, { sessionTitle: "x\ny" }, { viewportText: "x".repeat(4001) }, { viewportText: "a\0b" },
  ]) {
    const res = await call("card.read", { repoPath, appBundle: dshBundle, ...invalid });
    expect(res.error.code).toBe(-32602);
  }
  const empty = { status: "unmatched", sessionId: null, sessionTitle: null, card: null, note: "" };
  expect(await dshRead()).toEqual(empty);
  expect((await call("card.read", { repoPath, appBundle })).result).toEqual(empty);
  expect(await dshRead({ viewportText: "a\n\t" + "长".repeat(3997), force: false })).toEqual(empty);
  expect(calls).toBe(0);
});

test("card.read never leaks a same-title note or sends other candidates and viewport text to the model", async () => {
  await harness(courseId, "hi", "已复习到第二十二节。");
  await harness("session-other", "hi", "另一堂压根不相关的课。");
  const note = "下次优先复习第三章。";
  await call("note.write", { sessionId: courseId, content: note });
  await call("note.write", { sessionId: "session-other", content: "不该出现的便签。" });
  for (const query of [{ sessionTitle: "hi" }, { sessionTitle: "重复不了" }, { viewportText: "未知内容" }]) {
    expect(await dshRead(query)).toEqual({ status: "unmatched", sessionId: null, sessionTitle: null, card: null, note: "" });
  }
  expect(calls).toBe(0);
  const viewportText = "窗口按钮私有文字\n已复习到第二十二节。";
  const expected = { status: "ready", sessionId: courseId, sessionTitle: "hi", card, note };
  expect(await dshRead({ sessionTitle: "hi", viewportText })).toEqual(expected);
  expect(await dshRead({ viewportText })).toEqual(expected);
  expect(await dshRead({ sessionKey: dshBundle + "|" + courseId })).toEqual(expected);
  expect(calls).toBe(1);
  for (const hidden of ["另一堂压根不相关的课", "不该出现的便签", "窗口按钮私有文字", courseId, repoPath]) {
    expect(lastRequest).not.toContain(hidden);
  }
  expect(lastRequest).toContain(note);
});

test("card.read retains the note before the first real user message and while cloud access is disabled", async () => {
  const identity = { sessionId: courseId, sessionTitle: courseTitle, note: "先定复习时间。" };
  await call("note.write", { sessionId: courseId, content: identity.note });
  dispatch = router(new CardService(home));
  for (const content of [undefined, "", "pong", "<system-reminder>系统文字</system-reminder>"]) {
    await harness(courseId, courseTitle, content);
    expect(await dshRead({ sessionTitle: courseTitle })).toEqual({ status: "unstarted", ...identity, card: null });
  }
  await harness(courseId, courseTitle, "整理今天的复习计划。");
  expect(await dshRead({ threadId: courseId })).toEqual({
    status: "unavailable", reason: "unconfigured", ...identity, card: null,
  });
  expect(await Bun.file(cachePath(home, courseId)).exists()).toBe(false);
  expect(calls).toBe(0);
});

test("card.read uses the full note hash, mtime and prompt version; force refresh replaces the cached card", async () => {
  const file = await harness(courseId, courseTitle, "帮我整理一份复习计划。");
  const query = { sessionTitle: courseTitle + " — DeepSeek Harness" };
  const sessionId = courseId;
  const note = "先核对第三章。\nPASSWORD=private-note\nmock";
  await call("note.write", { sessionId, content: note });
  const expected = { status: "ready", sessionTitle: courseTitle, sessionId, note, card };
  expect(await dshRead(query)).toEqual(expected);
  expect(await dshRead(query)).toEqual(expected);
  expect(calls).toBe(1);
  expect(lastRequest).toContain("【用户的本对话笔记】");
  expect(lastRequest).toContain("先核对第三章");
  expect(lastRequest).not.toContain("private-note");
  expect(lastRequest).not.toContain("mock");
  const cached = Bun.file(cachePath(home, courseId));
  expect((await cached.json()).noteHash).toBe(noteContentHash(note));
  await call("note.write", { sessionId, content: "改了想法" });
  expect(await dshRead(query)).toEqual({ ...expected, note: "改了想法" });
  expect((await cached.json()).noteHash).toBe(noteContentHash("改了想法"));
  expect(calls).toBe(2);
  await utimes(file, 1000, 1000);
  expect((await dshRead(query)).status).toBe("ready");
  expect(calls).toBe(3);
  await writeFile(cachePath(home, courseId), JSON.stringify({ ...await cached.json(), promptVersion: "card-v3" }));
  expect((await dshRead(query)).status).toBe("ready");
  expect(calls).toBe(4);
  const refreshed = { ...card, remind: "先看上次漏掉的那一节。" };
  fetchModel = async () => Response.json({ choices: [{ message: { content: JSON.stringify(refreshed) } }] });
  expect((await dshRead({ ...query, force: true })).card).toEqual(refreshed);
  expect((await dshRead(query)).card).toEqual(refreshed);
  expect(calls).toBe(5);
  await call("note.write", { sessionId, content: " " });
  expect((await dshRead(query)).note).toBe("");
  expect(JSON.parse(lastRequest).messages[1].content).not.toContain("【用户的本对话笔记】");
  expect(calls).toBe(6);
});

test("card.read reports invalid JSON, missing reminders and provider errors without losing the note", async () => {
  await harness(courseId, courseTitle, "核对复习进度。");
  const note = "我的草稿";
  await call("note.write", { sessionId: courseId, content: note });
  for (const response of ["broken", JSON.stringify({ ...card, remind: undefined }), undefined]) {
    fetchModel = async () => {
      if (!response) throw new Error("private error");
      return Response.json({ choices: [{ message: { content: response } }] });
    };
    expect(await dshRead({ sessionTitle: courseTitle })).toEqual({
      status: "unavailable", reason: "failed", sessionId: courseId, sessionTitle: courseTitle, note, card: degradedCard(),
    });
    expect(await Bun.file(cachePath(home, courseId)).exists()).toBe(false);
  }
  expect(calls).toBe(3);
});

test("card.read aborts DSH model work on disconnect and drops a provider's late result", async () => {
  await harness(courseId, courseTitle, "核对复习进度。");
  const client = new AbortController();
  let finish!: (response: Response) => void;
  let signal!: AbortSignal;
  fetchModel = current => {
    signal = current;
    client.abort();
    return new Promise(resolve => { finish = resolve; });
  };
  expect(await dshRead({ threadId: courseId }, client.signal)).toMatchObject({ status: "unavailable", reason: "failed" });
  expect(signal.aborted).toBe(true);
  finish(reply());
  await Bun.sleep(30);
  expect(await Bun.file(cachePath(home, courseId)).exists()).toBe(false);
});

test("Codex card.read still accepts a thread ID and returns that thread's note", async () => {
  const note = "只看这一课。";
  await call("note.write", { sessionId: threadId, content: note });
  expect((await call("card.read", { appBundle, repoPath, threadId })).result).toEqual({
    status: "ready", sessionId: threadId, sessionTitle: null, card, note,
  });
  expect(await Bun.file(notePath(home, threadId)).text()).toBe(note);
});

function indexCodex(title: string) {
  using db = new Database(join(home, ".codex/state_5.sqlite"));
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, updated_at INTEGER,
    name TEXT, title TEXT, archived INTEGER, source TEXT, attached_thread_parent_id TEXT)`);
  db.prepare("INSERT INTO threads VALUES (?, ?, ?, 1, ?, '首句提问', 0, 'vscode', NULL)").run(threadId, repoPath, path, title);
}

test("Codex card.read without a threadId keeps the four fields, cache and UUID note separate from Harness", async () => {
  indexCodex(courseTitle);
  await harness(courseId, courseTitle, "只核对练习题的答案。");
  const note = "先检查自己的进度。";
  const otherNote = "只复习练习题。";
  await call("note.write", { sessionId: threadId, content: note });
  await call("note.write", { sessionId: courseId, content: otherNote });
  const params = { appBundle, repoPath, sessionTitle: courseTitle + " — Codex", viewportText: "仅用于本地消歧的文字" };
  const value = { status: "ready", sessionId: threadId, sessionTitle: courseTitle, card, note };
  expect((await call("card.read", params)).result).toEqual(value);
  expect(lastRequest).toContain(note);
  for (const hidden of [otherNote, "只核对练习题的答案", params.viewportText, repoPath, threadId]) expect(lastRequest).not.toContain(hidden);
  expect(await Bun.file(join(home, ".tabtab/notes", threadId + ".md")).text()).toBe(note);
  const otherCard = { ...card, title: "核对练习题", remind: "先找出上次错的题。" };
  fetchModel = async () => Response.json({ choices: [{ message: { content: JSON.stringify(otherCard) } }] });
  expect(await dshRead({ sessionTitle: courseTitle })).toEqual({
    status: "ready", sessionId: courseId, sessionTitle: courseTitle, card: otherCard, note: otherNote,
  });
  expect(lastRequest).not.toContain(note);
  expect(lastRequest).not.toContain("帮我整理课程");
  expect((await call("card.read", { appBundle, repoPath, sessionKey: appBundle + "|" + threadId })).result).toEqual(value);
  expect((await call("card.read", { ...params, sessionTitle: "不存在的课" })).result)
    .toEqual({ status: "unmatched", sessionId: null, sessionTitle: null, card: null, note: "" });
  expect(calls).toBe(2);
});

test("Codex unstarted and offline cards retain the UUID note without calling a model", async () => {
  indexCodex(courseTitle);
  const identity = { sessionId: threadId, sessionTitle: courseTitle, note: "未完成的便签", card: null };
  await call("note.write", { sessionId: threadId, content: identity.note });
  const params = { repoPath, appBundle, sessionTitle: courseTitle };
  dispatch = router(new CardService(home));
  expect((await call("card.read", params)).result).toEqual({ ...identity, status: "unavailable", reason: "unconfigured" });
  await rm(path);
  expect((await call("card.read", params)).result).toEqual({ ...identity, status: "unstarted" });
  expect(await Bun.file(cache).exists()).toBe(false);
  expect(calls).toBe(0);
});
