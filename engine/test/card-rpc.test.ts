import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CodexAdapter } from "../src/adapters";
import { DeepSeekHarnessAdapter } from "../src/desktop-sessions";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";
import { cachePath, PROMPT_VERSION } from "../src/session-card";

const threadId = "01a22bb7-67cb-78e1-983c-1f260aa9816d";
const appBundle = "com.openai.codex";
const card = { title: "整理课程", why: "为了方便复习。", progress: "已完成22/40节。" };
const reply = () => Response.json({ choices: [{ message: { content: JSON.stringify(card) } }] });
let home: string, repoPath: string, path: string, cache: string;
let compute: Precompute, dispatch: ReturnType<typeof router>, calls: number;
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
  fetchModel = async () => reply();
  const mock = (async (_url: unknown, init?: RequestInit) => {
    calls++;
    return fetchModel(init!.signal!);
  }) as unknown as typeof fetch;
  compute = new Precompute([new CodexAdapter(home), new DeepSeekHarnessAdapter(home)],
    { API_KEY: "mock", MODEL: "test-model", BASE_URL: "https://mock.invalid" }, 0, 0, mock);
  dispatch = router(compute);
});
afterEach(async () => { compute.close(); await rm(home, { recursive: true, force: true }); });

async function read(overrides = {}, signal?: AbortSignal) {
  const result = await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "card.read",
    params: { repoPath, threadId, appBundle, ...overrides } }), signal);
  return JSON.parse(result!).result.card;
}

test("card.read serves a matching cache without a model call and exposes only safe text", async () => {
  await writeFile(cache, JSON.stringify({ ...card, session: path, mtimeMs: (await stat(path)).mtimeMs,
    promptVersion: PROMPT_VERSION, why: "查阅 " + path, progress: threadId + " 见 README.md、记录.pdf、session-demo" }));
  const value = await read();
  expect(Object.keys(value).sort()).toEqual(["progress", "title", "why"]);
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
    { repoPath: dirname(path) }, { appBundle: "com.apple.Terminal" }]) expect(await read(params)).toBeNull();
  expect(calls).toBe(0);
});

test("card.read stops at eight seconds even if the model ignores cancellation, without caching a late reply", async () => {
  let finish!: (response: Response) => void;
  let signal!: AbortSignal;
  fetchModel = current => { signal = current; return new Promise(resolve => { finish = resolve; }); };
  const started = performance.now();
  expect(await read()).toMatchObject({ title: "未能生成", degraded: true });
  expect(performance.now() - started).toBeGreaterThanOrEqual(7900);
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
