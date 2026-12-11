import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { CodexAdapter, GitAdapter, ProgressAdapter, RoadmapAdapter } from "../src/adapters";
import type { ContextAdapter, SessionContext } from "../src/adapters";
import { Completion } from "../src/completion";
import { HabitStore } from "../src/habits";
import { Precompute } from "../src/precompute";
import { router, serve } from "../src/rpc";

test("feedback.suggestion validates params, normalizes the repo and clears samples through RPC", () => {
  const habits = new HabitStore(":memory:");
  const compute = new Precompute([], {}, 10, 0);
  const dispatch = router(compute, undefined, { habits });
  const params = { repoPath: "/sample/sub/../", event: "adopted", text: "Check the latest test results." };
  const call = (method: string, params?: object) =>
    JSON.parse(String(dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))));
  try {
    for (const invalid of [
      { repoPath: "relative" }, { repoPath: "/bad\0path" }, { repoPath: undefined },
      { event: "edited" }, { event: null }, { event: undefined },
      { text: undefined }, { text: 1 }, { text: "x".repeat(65_537) },
      { eventId: "" }, { eventId: "has\nnewline" }, { eventId: "x".repeat(257) }, { eventId: null },
    ]) expect(call("feedback.suggestion", { ...params, ...invalid }).error.code).toBe(-32602);

    for (const event of ["adopted", "dismissed", "ignored", "corrected"]) {
      expect(call("feedback.suggestion", { ...params, event, text: `Fixture ${event}`, eventId: `event-${event}` }).result)
        .toEqual({ recorded: true });
    }
    expect(call("feedback.suggestion", { ...params, event: "ignored", text: "x".repeat(65_536) }).result)
      .toEqual({ recorded: true });
    expect(habits.briefSamples("/sample", 6).map(sample => sample.text)).toEqual(["Fixture corrected", "Fixture adopted"]);
    expect(call("habits.clear").result).toEqual({ ok: true });
    expect(habits.briefSamples("/sample", 6)).toEqual([]);
    expect(habits.recentExamples("/sample")).toEqual([]);
  } finally { compute.close(); habits.close(); }
});

test("Unix socket exchanges fragmented and batched newline frames, with mode 0600", async () => {
  const scratch = await mkdtemp(join(import.meta.dir, ".rpc-"));
  // Relative paths keep fixtures below the macOS sockaddr_un length limit.
  const path = relative(process.cwd(), join(scratch, "e.sock"));
  const compute = new Precompute([], {}, 10, 0);
  let server: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    server = await serve(path, router(compute));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const responses = await new Promise<any[]>((resolve, reject) => {
      const client = createConnection(path);
      const replies: any[] = [];
      let buffer = "";
      client.setTimeout(2_000, () => { client.destroy(); reject(new Error("Timeout")); });
      client.on("error", reject);
      client.on("connect", () => {
        client.write('{"jsonrpc":"2.0","id":1,"method":"heal');
        client.write('th"}\n{"jsonrpc":"2.0","id":2,"method":"context.get","params":{"repoPath":"/repo"}}\n' +
          '{"jsonrpc":"2.0","id":3,"method":"complete.suggest"}\n{bad json}\n' +
          '[{"jsonrpc":"2.0","method":"health"},{"jsonrpc":"2.0","id":4,"method":"health"}]\n' +
          '{"jsonrpc":"2.0","id":5,"method":"context.refresh","params":{"repoPath":"/repo","sessionKey":"wire"}}\n' +
          '{"jsonrpc":"2.0","id":6,"method":"context.unwatch","params":{"repoPath":"/repo","sessionKey":"wire"}}\n' +
          '{"jsonrpc":"2.0","id":7,"method":"context.watch","params":{"repoPath":"/repo","sessionKey":"wire","viewportText":"草稿第二行"}}\n');
      });
      client.on("data", chunk => {
        buffer += chunk.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        replies.push(...lines.map(line => JSON.parse(line)));
        if (replies.length === 8) { client.destroy(); resolve(replies); }
      });
    });
    expect(responses[0]).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    expect(responses[1].result).toEqual({ state: "pending" });
    expect(responses[2].error.code).toBe(-32602);
    expect(responses[3].error.code).toBe(-32700);
    expect(responses[4]).toEqual([{ jsonrpc: "2.0", id: 4, result: { ok: true } }]);
    expect(responses[5]).toEqual({ jsonrpc: "2.0", id: 5, result: { state: "pending", session_key: "wire" } });
    expect(responses[6]).toEqual({ jsonrpc: "2.0", id: 6, result: { watching: false } });
    expect(responses[7]).toEqual({ jsonrpc: "2.0", id: 7, result: { watching: true } });
    expect(compute.isWatching("/repo", "wire")).toBe(true);
  } finally {
    await server?.close();
    compute.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("invalid UTF-8, non-finite IDs and oversized frames do not affect healthy clients", async () => {
  const scratch = await mkdtemp(join(import.meta.dir, ".rpc-"));
  const path = relative(process.cwd(), join(scratch, "e.sock"));
  const compute = new Precompute([], {}, 10, 0);
  const server = await serve(path, router(compute));
  function exchange(wire: string | Buffer) {
    return new Promise<string>((resolve, reject) => {
      const socket = createConnection(path);
      let buffer = "";
      socket.on("connect", () => socket.write(wire));
      socket.on("data", chunk => {
        buffer += chunk.toString("utf8");
        if (buffer.includes("\n")) socket.destroy();
      });
      socket.on("error", error => {
        if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
      });
      socket.on("close", () => resolve(buffer));
      socket.setTimeout(2_000, () => socket.destroy(new Error("Fixture socket timed out")));
    });
  }
  try {
    const nonFinite = await exchange('{"jsonrpc":"2.0","id":1e999,"method":"health"}\n');
    expect(JSON.parse(nonFinite).error?.code).toBe(-32600);
    const invalid = await exchange(Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","id":"'), Buffer.from([0xff]), Buffer.from('","method":"health"}\n'),
    ]));
    expect(JSON.parse(invalid).error?.code).toBe(-32700);
    for (const ending of ["", "\n"]) {
      expect(await exchange("x".repeat(512 * 1024 + 1) + ending)).toBe("");
    }
    expect(JSON.parse(await exchange('{"jsonrpc":"2.0","id":1,"method":"health"}\n')).result.ok).toBe(true);
  } finally {
    await server.close();
    compute.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

const sessionAdapter = (calls: { count: number; sessions: (SessionContext | undefined)[] }) => ({
  id: "progress",
  watchPaths: () => [],
  async collect(_repo: string, session?: SessionContext) {
    calls.count++;
    calls.sessions.push(session);
    return { id: "progress", text: "", tasks: [`会话 ${session?.sessionKey ?? "默认"} 第 ${calls.count} 次`] };
  },
}) satisfies ContextAdapter;

function dispatcher(precompute: Precompute, completion?: Completion) {
  const dispatch = router(precompute, completion);
  return async (method: string, params?: object) =>
    JSON.parse(String(await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))));
}

test("Codex context RPC builds and refreshes briefs for ordinary directories", async () => {
  const home = await mkdtemp(join(tmpdir(), "prompttab-codex-"));
  const project = join(home, "工作区");
  const other = join(home, "另一个工作区");
  const sessions = join(home, ".codex/sessions");
  const git = new GitAdapter();
  const compute = new Precompute([new RoadmapAdapter(), git, new CodexAdapter(home), new ProgressAdapter()], {}, 15, 20);
  const call = dispatcher(compute);
  const params = (repoPath: string) => ({ repoPath, appBundle: "com.openai.codex", sessionKey: "codex-session" });
  const rollout = (cwd: string, goal: string, reply: string) => [
    { type: "session_meta", payload: { cwd } },
    { type: "event_msg", payload: { type: "user_message", message: goal } },
    { type: "event_msg", payload: { type: "agent_message", message: reply } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  const otherLog = join(sessions, "rollout-other.jsonl");
  async function waitForBrief(repoPath: string, recap: string) {
    const deadline = Date.now() + 2_000;
    do {
      const { result } = await call("context.get", params(repoPath));
      if (result?.brief?.recap_note.includes(recap)) return result.brief;
      await Bun.sleep(10);
    } while (Date.now() < deadline);
    throw new Error(`Expected a ready Codex brief containing ${recap}`);
  }
  try {
    await Promise.all([mkdir(project), mkdir(other), mkdir(sessions, { recursive: true })]);
    await Promise.all([
      writeFile(join(sessions, "rollout-project.jsonl"), rollout(project, "整理访谈记录", "已完成首轮访谈")),
      writeFile(otherLog, rollout(other, "准备活动清单", "已列出候选活动")),
      writeFile(join(project, "PLAN.md"), "下一步：核对访谈提纲\n"),
      writeFile(join(project, "progress.md"), "已整理三份记录\n"),
      writeFile(join(project, "TODO.md"), "- [ ] 补录剩余访谈\n"),
    ]);
    expect(await git.collect(project)).toEqual({ id: "git", text: "" });
    expect(await git.fingerprint(project)).toBe("");
    expect((await call("context.watch", params(project))).result).toMatchObject({ watching: true });
    expect((await call("context.watch", params(other))).result).toMatchObject({ watching: true });
    const brief = await waitForBrief(project, "整理访谈记录");
    expect(brief.session_key).toBe("codex-session");
    expect(brief.recap_note).toContain("已整理三份记录");
    expect(brief.recap_note).toContain("核对访谈提纲");
    expect(brief.next_prompts).toEqual(["继续处理未完成的待办，补录剩余访谈"]);
    const otherBrief = await waitForBrief(other, "已列出候选活动");
    expect(otherBrief.recap_note).toContain("准备活动清单");
    await writeFile(otherLog, rollout(other, "准备活动清单", "已确认两项主要活动"));
    await waitForBrief(other, "已确认两项主要活动");
  } finally {
    compute.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("context.refresh, context.unwatch and session hints travel over JSON-RPC", async () => {
  const calls = { count: 0, sessions: [] as (SessionContext | undefined)[] };
  const compute = new Precompute([sessionAdapter(calls)], {}, 5_000, 0);
  const call = dispatcher(compute);
  try {
    const viewportText = "把会话刷新那块加上\n顺便补测试\t（缩进保留）";
    const first = await call("context.get", { repoPath: "/repo", sessionKey: "k1", sessionTitle: "会话一",
      appBundle: "ai.deepseek.harness", viewportText, force: true });
    expect(first.result).toEqual({ state: "pending", session_key: "k1" });
    const deadline = Date.now() + 2_000;
    while (!calls.sessions.length && Date.now() < deadline) await Bun.sleep(5);
    expect(calls.sessions[0]).toEqual({ sessionKey: "k1", sessionTitle: "会话一",
      appBundle: "ai.deepseek.harness", viewportText });

    let brief: any;
    while (!brief && Date.now() < deadline) {
      brief = (await call("context.get", { repoPath: "/repo", sessionKey: "k1" })).result.brief;
      if (!brief) await Bun.sleep(5);
    }
    expect(brief.session_key).toBe("k1");
    expect(brief.apply_mode).toBe("append");
    expect(brief.next_prompts[0]).toContain("会话 k1");

    // refresh ignores the 5 s debounce and starts a brand new computation.
    const before = calls.count;
    expect((await call("context.refresh", { repoPath: "/repo", sessionKey: "k1" })).result)
      .toEqual({ state: "pending", session_key: "k1" });
    while (calls.count === before && Date.now() < deadline) await Bun.sleep(5);
    expect(calls.count).toBeGreaterThan(before);

    expect((await call("context.unwatch", { repoPath: "/repo", sessionKey: "k1" })).result)
      .toEqual({ watching: false });
    expect(compute.isWatching("/repo", "k1")).toBe(false);
    expect((await call("context.watch", { repoPath: "/repo", sessionKey: "k1" })).result).toMatchObject({ watching: true });
    expect(compute.isWatching("/repo", "k1")).toBe(true);

    // Contract violations are rejected before they reach the cache.
    for (const params of [
      { repoPath: "/repo", sessionKey: "k".repeat(513) },
      { repoPath: "/repo", sessionTitle: "标题\n换行" },
      { repoPath: "/repo", appBundle: "a".repeat(257) },
      { repoPath: "/repo", viewportText: "长".repeat(4_001) },
      { repoPath: "/repo", viewportText: "空\u0000字符" },
      { repoPath: "/repo", force: "true" },
      { repoPath: "relative/path", sessionKey: "k1" },
    ]) {
      expect((await call("context.get", params)).error.code).toBe(-32602);
    }
    expect((await call("context.unwatch", { sessionKey: "k1" })).error.code).toBe(-32602);
    expect((await call("context.refresh", { repoPath: "/repo", sessionTitle: "x".repeat(513) })).error.code).toBe(-32602);
  } finally { compute.close(); }
});

test("context RPC accepts a multiline draft and rejects drafts outside the viewport contract", async () => {
  const calls = { count: 0, sessions: [] as (SessionContext | undefined)[] };
  const compute = new Precompute([sessionAdapter(calls)], {}, 5, 0);
  const call = dispatcher(compute);
  const prefix = "草稿第一行\n\t草稿第二行";
  const draftText = prefix + "长".repeat(4_000 - prefix.length);
  const viewportText = "屏幕上显示的上一条消息";
  try {
    for (const method of ["context.get", "context.watch", "context.refresh"]) {
      const params = { repoPath: "/repo", sessionKey: method, draftText, viewportText };
      const count = calls.count;
      expect((await call(method, params)).error).toBeUndefined();
      const deadline = Date.now() + 500;
      while (calls.count === count && Date.now() < deadline) await Bun.sleep(5);
      expect(calls.sessions[count]).toMatchObject({ sessionKey: method, draftText, viewportText });
      for (const invalid of [draftText + "长", 42, "控制\u0000字符", "回车\r字符"]) {
        expect((await call(method, { ...params, draftText: invalid })).error.code).toBe(-32602);
      }
      expect(calls.count).toBe(count + 1);
    }
  } finally { compute.close(); }
});

test("complete.suggest reads the compact brief of the requested session", async () => {
  const bodies: string[] = [];
  const fetcher = (async (_url: URL, options: RequestInit) => {
    bodies.push(String(options.body));
    return new Response('data: {"choices":[{"delta":{"content":" 继续"}}]}\n\ndata: [DONE]\n\n');
  }) as unknown as typeof fetch;
  const tasks: Record<string, string[]> = { a: ["会话 A 的待办"], b: ["会话 B 的待办"] };
  const adapter: ContextAdapter = {
    id: "progress", watchPaths: () => [],
    async collect(_repo, session) { return { id: this.id, text: "", tasks: tasks[session?.sessionKey ?? "a"] }; },
  };
  const compute = new Precompute([adapter], {}, 5, 0);
  const completion = new Completion({ BASE_URL: "https://example.test/v1/", API_KEY: "k" }, fetcher);
  const call = dispatcher(compute, completion);
  try {
    for (const key of ["a", "b"]) {
      const deadline = Date.now() + 2_000;
      while (compute.cachedCompactBrief("/repo", key) === "" && Date.now() < deadline) {
        await call("context.get", { repoPath: "/repo", sessionKey: key });
        await Bun.sleep(5);
      }
    }
    expect(compute.cachedCompactBrief("/repo", "a")).toContain("会话 A 的待办");
    expect(compute.cachedCompactBrief("/repo", "b")).toContain("会话 B 的待办");
    expect((await call("complete.suggest", { repoPath: "/repo", prefix: "先", sessionKey: "b" })).result)
      .toEqual({ suffix: " 继续" });
    expect(JSON.parse(bodies[0]).messages[1].content).toContain("会话 B 的待办");
    expect((await call("complete.suggest", { repoPath: "/repo", prefix: "先", sessionKey: "z".repeat(513) })).error.code)
      .toBe(-32602);
  } finally { compute.close(); }
});
