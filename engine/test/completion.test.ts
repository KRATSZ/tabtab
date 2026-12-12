import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { HabitStore } from "../src/habits";
import type { ContextAdapter } from "../src/adapters";
import { Completion } from "../src/completion";
import { Precompute } from "../src/precompute";
import { router, serve } from "../src/rpc";

function request(id: number, method: string, params: Record<string, unknown>) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

function stream(...parts: string[]) {
  const bytes = new TextEncoder().encode(parts.map(content =>
    "data: " + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + "\r\n\r\n"
  ).join("") + "data: [DONE]\r\n\r\n");
  return new Response(new ReadableStream({
    start(controller) {
      // Every byte arrives as its own fragment, including UTF-8 and line boundaries.
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }));
}

test("complete.suggest sends only scrubbed compact brief, prefix and three recent same-repo examples", async () => {
  let collects = 0;
  const adapter: ContextAdapter = {
    id: "fixture", watchPaths: () => [],
    async collect() { collects++; return { id: this.id, text: "raw-adapter-context" }; },
  };
  const cloud = { API_KEY: "test-key", MODEL: "brief-model", COMPLETION_MODEL: "continuation-model" };
  const briefFetcher = (async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    compact_brief: "compact context Bearer brief-secret", status_line: "hidden-status", next_prompts: ["hidden-draft"],
  }) } }] })) as typeof fetch;
  let payload: any;
  const fetcher = (async (_: URL, options: RequestInit) => {
    payload = JSON.parse(String(options.body));
    return stream(" then ", "验证");
  }) as typeof fetch;
  const compute = new Precompute([adapter], cloud, 30, 0, briefFetcher);
  const scratch = await mkdtemp(join(tmpdir(), "prompt-tab-completion-"));
  const path = join(scratch, "habits.sqlite");
  const habits = new HabitStore(path);
  const completion = new Completion(cloud, fetcher);
  const dispatch = router(compute, completion, { habits });
  try {
    expect(compute.get("/repo").state).toBe("pending");
    const deadline = Date.now() + 500;
    while (compute.get("/repo").state !== "ready" && Date.now() < deadline) await Bun.sleep(5);
    expect(compute.get("/repo").state).toBe("ready");

    const prompts = ["excluded older example", "older", "Bearer example-secret", "recent"];
    for (const text of prompts) {
      const saved = dispatch(request(1, "feedback.record", {
        repoPath: "/repo", source: "template", id: "test.md", event: "adopted", text, metadata: "hidden-metadata",
      }));
      expect(JSON.parse(saved as string).result).toEqual({ recorded: true });
    }
    dispatch(request(1, "feedback.record", { repoPath: "/other", prompt: "hidden-other-repo" }));
    for (const event of ["ignored", "edited"]) {
      const saved = dispatch(request(1, "feedback.record", {
        repoPath: "/repo", source: "template", id: "test.md", event, text: "hidden-unadopted",
      }));
      expect(JSON.parse(saved as string).result).toEqual({ recorded: true });
    }

    const reply = await dispatch(request(2, "complete.suggest", { repoPath: "/repo/", prefix: "Fix TOKEN=prefix-secret" }));
    expect(JSON.parse(reply!)).toEqual({ jsonrpc: "2.0", id: 2, result: { suffix: " then 验证" } });
    expect(payload.model).toBe("continuation-model");
    expect(payload.temperature).toBe(0.2);
    expect(payload.max_tokens).toBe(60);
    expect(payload.stream).toBe(true);
    expect(payload.messages.map((message: { role: string }) => message.role)).toEqual(["system", "user"]);
    for (const constraint of ["续写用户的草稿", "跟随 prefix 的语言", "参考 compact_brief", "默认使用简体中文", "只返回", "不重复 prefix",
      "衔接空格", "单行、简短", "外层引号、换行或解释"]) {
      expect(payload.messages[0].content).toContain(constraint);
    }
    expect(JSON.parse(payload.messages[1].content)).toEqual({
      compact_brief: "compact context [REDACTED]",
      prefix: "Fix [REDACTED]",
      examples: ["recent", "[REDACTED]", "older"],
    });
    for (const excluded of ["raw-adapter-context", "hidden-", "brief-secret", "prefix-secret", "example-secret", "/repo"]) {
      expect(JSON.stringify(payload)).not.toContain(excluded);
    }
    expect(collects).toBe(1);
  } finally {
    compute.close();
    habits.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("continuations remove prefix echoes and wrapping while preserving meaningful spacing and quotes", async () => {
  const client = new AbortController();
  for (const [prefix, generated, expected] of [
    ["请检查重试队列", "\n“请检查重试队列，并验证取消请求。”\r\n", "，并验证取消请求。"],
    ["请检查重试队列", "「重试队列，并测试 `cancel()`。」", "，并测试 `cancel()`。"],
    ["请检查重试队列，", "，确认是否会重复入队。", "确认是否会重复入队。"],
    ["请更新“", "“重试策略”并验证。", "重试策略”并验证。"],
    ["请检查重试队列", "，验证“并发”场景。", "，验证“并发”场景。"],
    ["请检查重试队列", "，验证取消请求。\n另一行", ""],
    ["请检查重试队列", "请检查重试队列", ""],
    ["Review the queue", '" queue and rerun the checks."', " and rerun the checks."],
    ["Run the test", " tests required by CI", " tests required by CI"],
    ["Run the checks ", " and report failures.", "and report failures."],
  ]) {
    const fetcher = (async () => stream(generated.slice(0, 3), generated.slice(3))) as typeof fetch;
    const completion = new Completion({ API_KEY: crypto.randomUUID() }, fetcher);
    expect(await completion.suggest("重试队列等待验证。", prefix, [], client.signal)).toBe(expected);
  }
});

test("complete.suggest returns an empty result without an API key", async () => {
  let calls = 0;
  const fetcher = (async () => { calls++; return stream(" unexpected"); }) as typeof fetch;
  const compute = new Precompute([], {}, 30, 0);
  try {
    const dispatch = router(compute, new Completion({ MODEL: "brief-model" }, fetcher));
    const result = await dispatch(request(1, "complete.suggest", { repoPath: "/repo", prefix: "Continue" }));
    expect(JSON.parse(result!)).toEqual({ jsonrpc: "2.0", id: 1, result: { suffix: "" } });
    expect(calls).toBe(0);
    expect(compute.cachedCompactBrief("/repo")).toBe("");
  } finally { compute.close(); }
});

test("complete.suggest times out during fetch or a partial stream and aborts each request", async () => {
  const signals: AbortSignal[] = [];
  let streamCancelled = false;
  const fetcher = (async (_: URL, options: RequestInit) => {
    signals.push(options.signal!);
    if (signals.length === 1) return await new Promise<Response>(() => {});
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":" partial"}}]}\n\n'));
      },
      cancel() { streamCancelled = true; },
    }));
  }) as typeof fetch;
  const completion = new Completion({ API_KEY: "test" }, fetcher);
  const client = new AbortController();
  const start = performance.now();
  const results = await Promise.all([
    completion.suggest("", "Run", [], client.signal),
    completion.suggest("", "Build", [], client.signal),
  ]);
  const elapsed = performance.now() - start;
  expect(results).toEqual(["", ""]);
  expect(elapsed).toBeGreaterThanOrEqual(1_450);
  expect(elapsed).toBeLessThan(2_400);
  expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
  expect(streamCancelled).toBe(true);
});

test("new completion and Unix socket disconnect abort outstanding model requests", async () => {
  const scratch = await mkdtemp(join(import.meta.dir, ".rpc-"));
  const path = relative(process.cwd(), join(scratch, "e.sock"));
  const compute = new Precompute([], {}, 30, 0);
  const started = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const replaced = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  let calls = 0;
  const fetcher = (async (_: URL, options: RequestInit) => {
    calls++;
    const abort = calls === 1 ? replaced : disconnected;
    if (calls === 1) started.resolve();
    else secondStarted.resolve();
    options.signal!.addEventListener("abort", () => abort.resolve(), { once: true });
    return await new Promise<Response>(() => {});
  }) as typeof fetch;
  const completion = new Completion({ API_KEY: "test" }, fetcher);
  let server: Awaited<ReturnType<typeof serve>> | undefined;
  let socket: ReturnType<typeof createConnection> | undefined;
  try {
    const dispatch = router(compute, completion);
    server = await serve(path, dispatch);
    socket = createConnection(path);
    socket.setEncoding("utf8");
    await once(socket, "connect");
    socket.write(request(1, "complete.suggest", { repoPath: "/repo", prefix: "First" }) + "\n");
    await started.promise;
    const firstReply = once(socket, "data");
    socket.write(request(2, "complete.suggest", { repoPath: "/repo", prefix: "Second" }) + "\n");
    await secondStarted.promise;
    const [superseded] = await firstReply;
    expect(JSON.parse(superseded)).toEqual({ jsonrpc: "2.0", id: 1, result: { suffix: "" } });
    expect(await Promise.race([replaced.promise.then(() => true), Bun.sleep(500).then(() => false)])).toBe(true);
    socket.destroy();
    expect(await Promise.race([disconnected.promise.then(() => true), Bun.sleep(500).then(() => false)])).toBe(true);
  } finally {
    socket?.destroy();
    await server?.close();
    compute.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
