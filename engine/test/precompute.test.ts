import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GitAdapter, ProgressAdapter, RoadmapAdapter, type ContextAdapter, type ContextChunk, type SessionContext } from "../src/adapters";
import { normalizePrompts, promptLimits } from "../src/brief";
import { Precompute, cacheKey, defaultDebounceMs, defaultPollMs, idleTimeoutMs } from "../src/precompute";

async function until(predicate: () => boolean, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}

function ready(compute: Precompute, repo: string, ctx: SessionContext = {}) {
  const result = compute.get(repo, ctx);
  if (result.state !== "ready") throw new Error("Expected a cached brief");
  return result.brief;
}

const tasksAdapter = (collect: (repo: string, session?: SessionContext) => string[]) => ({
  id: "progress",
  watchPaths: () => [],
  async collect(repo: string, session?: SessionContext) {
    return { id: "progress", text: "", tasks: collect(repo, session) };
  },
}) satisfies ContextAdapter;

test("missing BYOK summarizes progress and suggests TODOs without making a network request", async () => {
  const git: ContextAdapter = {
    id: "git", watchPaths: () => [],
    async collect() { return { id: this.id, text: "branch: fixture\nstatus:\n M file.ts\ndiff --stat:" }; },
  };
  let cloudCalls = 0;
  const fetcher = (async () => { cloudCalls++; throw new Error("unexpected"); }) as typeof fetch;
  const compute = new Precompute([git, new ProgressAdapter()], {}, 30, 0, fetcher);
  const repo = join(import.meta.dir, "fixtures/progress");
  try {
    expect(compute.get(repo)).toEqual({ state: "pending" });
    await until(() => compute.get(repo).state === "ready");
    const brief = ready(compute, repo);
    expect(brief.status_line).toBe("fixture 分支刚改了 1 个文件，改动还没验证");
    expect(brief.next_prompts).toEqual([
      "检查刚改的几个文件并跑测试（涉及 1 个改动文件）",
      "继续处理未完成的待办（验证剪贴板恢复）",
      "继续处理未完成的待办（测试断线重连）",
    ]);
    expect(Buffer.byteLength(brief.compact_brief)).toBeLessThanOrEqual(300);
    expect(brief.compact_brief).toContain("宿主已连上引擎。");
    expect(brief.recap_note).toContain("宿主已连上引擎");
    expect(typeof brief.updated_at).toBe("number");
    expect(brief.updated_at).toBeGreaterThan(0);
    expect(brief.session_key).toBeUndefined();
    expect(cloudCalls).toBe(0);
  } finally { compute.close(); }
});

test.each([
  ["package.json", '{"packageManager":"bun@1.4.5","scripts":{"test":"bun test --no-env-file"}}', "bun run test"],
  ["Makefile", ".PHONY: test\ntest:\n\t@true\n", "make test"],
  ["pyproject.toml", '[tool.poe.tasks]\ntest = "pytest -q"\n', "poe test"],
])("offline fallback uses the test entry point declared by %s", async (name, contents, command) => {
  const repo = await mkdtemp(join(tmpdir(), "prompt-tab-test-command-"));
  const compute = new Precompute([new GitAdapter()], {}, 30, 0);
  try {
    await writeFile(join(repo, name), contents);
    await until(() => compute.get(repo).state === "ready");
    const prompts = ready(compute, repo).next_prompts;
    expect(prompts).toEqual([`跑一下项目已有的测试（${command}）`]);
    expect(normalizePrompts(prompts)).toEqual(prompts);
  } finally {
    compute.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("the offline test fallback ignores missing, unusable and linked test declarations", async () => {
  const repo = await mkdtemp(join(tmpdir(), "prompt-tab-test-command-"));
  const compute = new Precompute([new GitAdapter()], {}, 30, 0);
  try {
    await until(() => compute.get(repo).state === "ready");
    expect(ready(compute, repo).next_prompts).toEqual(["先摸清项目从哪跑测试（查找项目已有的测试命令）"]);
    await writeFile(join(repo, "package.json"), '{"scripts":{"test":"echo \"Error: no test specified\" && exit 1"}}');
    await writeFile(join(repo, "Makefile"), "# test:\ntest := unused\n");
    await mkdir(join(repo, "nested"));
    await writeFile(join(repo, "nested/pyproject.toml"), '[tool.poe.tasks]\ntest = "pytest"\n');
    await symlink("nested/pyproject.toml", join(repo, "pyproject.toml"));
    compute.refresh(repo);
    await until(() => compute.get(repo).state === "ready");
    expect(ready(compute, repo).next_prompts).toEqual(["先摸清项目从哪跑测试（查找项目已有的测试命令）"]);
  } finally {
    compute.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("an available repository test command leaves draft, viewport and matched thread suggestions first", async () => {
  const repo = await mkdtemp(join(tmpdir(), "prompt-tab-test-command-"));
  const codex: ContextAdapter = {
    id: "codex", watchPaths: () => [],
    async collect(_, session) {
      return session?.sessionKey === "matched"
        ? { id: this.id, text: "user: 修复会话丢失", activeThreadId: "matched", threadMatch: "key" }
        : { id: this.id, text: "" };
    },
  };
  const compute = new Precompute([new GitAdapter(), codex], {}, 30, 0);
  try {
    await writeFile(join(repo, "Makefile"), "test:\n\t@true\n");
    const cases = [
      [{ sessionKey: "draft", draftText: "修复草稿丢失" }, "先查清并处理这个问题（草稿丢失）"],
      [{ sessionKey: "viewport", viewportText: "修复界面闪烁" }, "先查清并处理这个问题（界面闪烁）"],
      [{ sessionKey: "matched" }, "先查清并处理这个问题（会话丢失）"],
      [{ sessionKey: "visible-filler", viewportText: "谢谢" }, "先摸清项目从哪跑测试（查找项目已有的测试命令）"],
    ] as const;
    for (const [context, expected] of cases) {
      await until(() => compute.get(repo, context).state === "ready");
      expect(ready(compute, repo, context).next_prompts).toEqual([expected]);
    }
  } finally {
    compute.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("filesystem watch detects edits and coalesces bursts", async () => {
  const scratch = await mkdtemp(join(import.meta.dir, ".watch-"));
  let calls = 0;
  const path = join(scratch, "TODO.md");
  const adapter: ContextAdapter = {
    id: "progress", watchPaths: () => [path],
    async collect(repo) { calls++; return new ProgressAdapter().collect(repo); },
  };
  const compute = new Precompute([adapter], {}, 90, 10);
  try {
    await writeFile(path, "- first\n");
    compute.watch(scratch);
    await until(() => compute.get(scratch).state === "ready");
    await Bun.sleep(40);
    await writeFile(path, "- second\n");
    await Bun.sleep(25);
    await writeFile(path, "- third\n");
    await Bun.sleep(25);
    await writeFile(path, "- final\n");
    expect(calls).toBe(1);
    expect(ready(compute, scratch).next_prompts[0]).toContain("first");
    await until(() => compute.cachedCompactBrief(scratch).includes("final"));
    expect(calls).toBe(2);
  } finally {
    compute.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("filesystem watch refreshes the recap when a roadmap is added, edited or removed", async () => {
  const scratch = await mkdtemp(join(import.meta.dir, ".watch-"));
  const compute = new Precompute([new RoadmapAdapter()], {}, 15, 10);
  const ctx = { sessionKey: "roadmap-fixture" };
  const recap = () => {
    const result = compute.get(scratch, ctx);
    return result.state === "ready" ? result.brief.recap_note ?? "" : "";
  };
  try {
    compute.watch(scratch, ctx);
    await until(() => recap().includes("最初的目标还没记录"));
    await mkdir(join(scratch, "docs"));
    await writeFile(join(scratch, "docs/ROADMAP.md"), "下一步：验证重试");
    await until(() => recap().includes("验证重试"));
    const plan = join(scratch, "PLAN.md");
    await writeFile(plan, "下一步：确认首轮范围");
    await until(() => recap().includes("确认首轮范围"));
    await writeFile(plan, "下一步：补上边界检查");
    await until(() => recap().includes("补上边界检查"));
    await rm(plan);
    await until(() => recap().includes("验证重试"));
  } finally {
    compute.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("BYOK requests a plain-language brief with the bracket format and validates JSON limits", async () => {
  const adapter: ContextAdapter = {
    id: "progress", watchPaths: () => [],
    async collect() { return { id: this.id, text: "PASSWORD=weak\n队列已接通", tasks: ["验证并发重试"] }; },
  };
  const drafts = ["请帮我补全队列逻辑", "请帮我验证并发重试", "请帮我整理测试命令"];
  let body = "";
  let endpoint = "";
  const fetcher = (async (input: URL, options: RequestInit) => {
    endpoint = input.toString();
    body = String(options.body);
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      status_line: "重试队列已接通，\n等待验证", next_prompts: [null, drafts[0], drafts[0], " ", ...drafts.slice(1), "多余建议"],
      compact_brief: "界".repeat(150), recap_note: "原本要接好重试队列。队列已接通。接下来验证并发重试。",
    }) } }] });
  }) as typeof fetch;
  const roadmap: ContextAdapter = {
    id: "roadmap", watchPaths: () => [],
    async collect() { return { id: this.id, text: "PLAN.md\n下一步：验证并发重试" }; },
  };
  const compute = new Precompute([adapter, roadmap], { BASE_URL: "https://example.test/v1/", API_KEY: "test-key", MODEL: "test" }, 30, 0, fetcher);
  try {
    await until(() => compute.get("/repo").state === "ready");
    const brief = ready(compute, "/repo");
    expect(endpoint).toBe("https://example.test/v1/chat/completions");
    const payload = JSON.parse(body);
    expect(payload.response_format).toEqual({ type: "json_object" });
    expect(payload.messages.map((message: { role: string }) => message.role)).toEqual(["system", "user"]);
    for (const constraint of ["简体中文", "大白话", "最近会话末尾几轮", "Git 当前改动、最近提交", "未完成待办",
      "严禁编造", "请求语气", "1–3 条", "绝不返回空数组 []", "彼此互补", "单行", "12–28", `${promptLimits.main} 个汉字`, `${promptLimits.total} 个汉字`,
      "全角括号", "禁止回答腔", "viewports", "80 个汉字", "300 个 UTF-8 字节", "roadmap", "opening_goal", "recap_note", "120 个汉字"]) {
      const instruction = constraint === "viewports" ? "viewport" : constraint;
      expect(payload.messages[0].content).toContain(instruction);
    }
    expect(payload.messages[1].content).toContain("未完成待办：\n- 验证并发重试");
    expect(payload.messages[1].content).toContain("[roadmap]\nPLAN.md\n下一步：验证并发重试");
    expect(body).toContain("[REDACTED]");
    expect(body).not.toContain("weak");
    expect(brief.status_line).toBe("重试队列已接通， 等待验证");
    expect(brief.recap_note).toBe("原本要接好重试队列。队列已接通。接下来验证并发重试。");
    expect(brief.next_prompts).toEqual(drafts);
    expect(Buffer.byteLength(brief.compact_brief)).toBe(240);
    expect((brief.compact_brief.match(/\p{Script=Han}/gu) ?? []).length).toBe(80);
  } finally { compute.close(); }
});

const codexWindow = { appBundle: "com.openai.codex" };
const codexRequest = "修复会话里的重复弹窗并补测试";

function threadAdapters(threadMatch: ContextChunk["threadMatch"]): ContextAdapter[] {
  const chunks: ContextChunk[] = [
    { id: "progress", text: "队列已接通", progressLine: "队列已接通", tasks: ["检查重试次数"] },
    { id: "codex", text: `user: ${codexRequest}`, activeThreadId: "test-thread", threadMatch },
    { id: "roadmap", text: "PLAN.md\n目标：完善断线恢复\n下一步：验证并发重试" },
    { id: "git", text: "branch: main\nstatus:\n M queue.ts\ndiff --stat:" },
  ];
  return chunks.map(chunk => ({ id: chunk.id, watchPaths: () => [], collect: async () => chunk }));
}

function captureThreadBriefRequest(threadMatch: ContextChunk["threadMatch"]) {
  const messages = new Map<string, string>();
  const fetcher = (async (_input: URL, options: RequestInit) => {
    const payload = JSON.parse(String(options.body)) as { messages: { role: string; content: string }[] };
    for (const { role, content } of payload.messages) messages.set(role, content);
    return new Response(null, { status: 503 });
  }) as typeof fetch;
  const compute = new Precompute(threadAdapters(threadMatch),
    { BASE_URL: "https://example.test/v1/", API_KEY: "test-key" }, 30, 0, fetcher);
  return { compute, messages };
}

test("an exact Codex match comes before project context and supplies the offline session brief", async () => {
  const { compute, messages } = captureThreadBriefRequest("exact");
  try {
    await until(() => compute.get("/repo", codexWindow).state === "ready");
    const prompt = messages.get("user") ?? "";
    expect(prompt.startsWith(`[codex]\nuser: ${codexRequest}`)).toBe(true);
    expect(prompt).toContain("[progress]");
    expect(prompt).not.toContain("[roadmap]");
    const brief = ready(compute, "/repo", codexWindow);
    // The status names the topic instead of echoing the user's request back verbatim.
    expect(brief.status_line).toBe("正在聊「会话里的重复弹窗」");
    expect(brief.next_prompts).toEqual([
      "先查清并处理这个问题并补测试（会话里的重复弹窗）",
      "检查刚改的几个文件并跑测试（涉及 1 个改动文件）",
      "继续处理未完成的待办（检查重试次数）",
    ]);
    expect(brief.compact_brief).toContain(codexRequest);
  } finally { compute.close(); }
});

test("offline Codex brief compares Freehand and Pi and suggests the final reply's trial", async () => {
  const request = "你调研下看看 freehand 这个 agent 框架对你来说，还有对我们项目来说，靠谱实用吗？和 PI 比呢？";
  const thread: ContextChunk = {
    id: "codex", activeThreadId: "test-thread", threadMatch: "exact",
    text: [
      `user: ${request}`,
      "assistant: 我会先比较两个框架的架构。",
      "assistant: 我会继续查看文档和样例。",
      "assistant: Freehand 值得试。",
      "如果只试一次，我会拿现成的 NMI 预测核验任务，给 Freehand 和 Pi 同一个模型、同一份任务和同一套隐藏测试跑一轮对比，再决定接不接入。",
    ].join("\n"),
  };
  const compute = new Precompute([{ id: thread.id, watchPaths: () => [], collect: async () => thread }], {}, 5, 0);
  try {
    await until(() => compute.get("/repo", codexWindow).state === "ready");
    const { next_prompts } = ready(compute, "/repo", codexWindow);
    expect(next_prompts).toEqual([
      "比较一下两者哪个更合适（freehand 和 PI、项目适用性）",
      "跑一轮对比测试（NMI 预测核验任务）",
    ]);
    expect(normalizePrompts(next_prompts)).toEqual(next_prompts);
  } finally { compute.close(); }
});

test("a recent Codex fallback leaves the offline brief at repository scope", async () => {
  const compute = new Precompute(threadAdapters("recent"), {}, 30, 0);
  try {
    await until(() => compute.get("/repo", codexWindow).state === "ready");
    const brief = ready(compute, "/repo", codexWindow);
    expect(brief.status_line).toBe("main 分支刚改了 1 个文件，改动还没验证");
    expect(brief.next_prompts).toEqual([
      "检查刚改的几个文件并跑测试（涉及 1 个改动文件）",
      "继续处理未完成的待办（检查重试次数）",
    ]);
    expect(brief.compact_brief).toContain("queue.ts");
    expect(brief.recap_note).toContain("完善断线恢复");
    expect(brief.recap_note).toContain("验证并发重试");
    expect(JSON.stringify(brief)).not.toContain(codexRequest);
  } finally { compute.close(); }
});

test("the cloud prompt labels a recent Codex fallback and keeps roadmap and progress ahead of it", async () => {
  const { compute, messages } = captureThreadBriefRequest("recent");
  try {
    await until(() => compute.get("/repo", codexWindow).state === "ready");
    const prompt = messages.get("user") ?? "";
    expect(prompt).toContain(`[codex]\n[未定位] 以下为同仓库最近的一条记录\nuser: ${codexRequest}`);
    expect(prompt).toContain("[roadmap]\nPLAN.md");
    expect(prompt).toContain("[progress]\n队列已接通");
    expect(prompt.indexOf("[roadmap]")).toBeLessThan(prompt.indexOf("[codex]"));
    expect(prompt.indexOf("[progress]")).toBeLessThan(prompt.indexOf("[codex]"));
    const instructions = messages.get("system") ?? "";
    expect(instructions).toContain("标记片段只能作为同仓库的背景参考");
    expect(instructions).toMatch(/status_line 和 next_prompts[^\n]*写仓库整体状态和下一步/u);
  } finally { compute.close(); }
});

test("a forced refresh never falls back to the previous brief while the new one is computed", async () => {
  let version = 1;
  let calls = 0;
  const compute = new Precompute([tasksAdapter(() => { calls++; return [`版本 ${version}`]; })], {}, 5_000, 0);
  try {
    await until(() => compute.get("/repo").state === "ready");
    expect(compute.get("/repo").state).toBe("ready");
    version = 2;
    // An explicit refresh drops the cached brief at once, without waiting for the 5 s debounce.
    expect(compute.refresh("/repo")).toEqual({ state: "pending" });
    expect(compute.get("/repo").state).toBe("pending");
    await until(() => compute.cachedCompactBrief("/repo").includes("版本 2"), 1_000);
    expect(calls).toBe(2);

    version = 3;
    expect(compute.get("/repo", { force: true })).toEqual({ state: "pending" });
    await until(() => compute.cachedCompactBrief("/repo").includes("版本 3"), 1_000);
    expect(ready(compute, "/repo").next_prompts[0]).toContain("版本 3");
  } finally { compute.close(); }
});

test("a burst of forced refreshes coalesces into at most one extra computation", async () => {
  let calls = 0;
  const adapter: ContextAdapter = {
    id: "progress", watchPaths: () => [],
    async collect() { calls++; await Bun.sleep(50); return { id: this.id, text: "", tasks: ["会话刷新"] }; },
  };
  const compute = new Precompute([adapter], {}, 5, 0);
  try {
    await until(() => compute.get("/repo").state === "ready", 1_000);
    calls = 0;
    for (let index = 0; index < 6; index++) {
      compute.get("/repo", { force: true });
      await Bun.sleep(4);
    }
    await until(() => compute.cachedCompactBrief("/repo").length > 0, 2_000);
    await Bun.sleep(120);
    // Identical forced bursts are covered by the run already in flight.
    expect(calls).toBe(1);
    // A forced refresh with a different session context still earns one follow-up run.
    compute.get("/repo", { force: true, viewportText: "换了草稿" });
    await until(() => calls === 2, 2_000);
    await until(() => compute.cachedCompactBrief("/repo").length > 0, 2_000);
    expect(calls).toBe(2);
  } finally { compute.close(); }
});

test("a stale computation cannot overwrite a newer generation", async () => {
  let calls = 0;
  let text = "旧结果";
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const adapter: ContextAdapter = {
    id: "progress", watchPaths: () => [],
    async collect() {
      calls++;
      const snapshot = text;
      if (calls === 1) await blocked;
      return { id: this.id, text: "", tasks: [snapshot] };
    },
  };
  const compute = new Precompute([adapter], {}, 5, 0);
  try {
    compute.get("/repo");
    await Bun.sleep(20);
    text = "新结果";
    compute.refresh("/repo");
    release();
    await until(() => compute.cachedCompactBrief("/repo").length > 0, 2_000);
    expect(compute.cachedCompactBrief("/repo")).toContain("新结果");
    expect(compute.cachedCompactBrief("/repo")).not.toContain("旧结果");
  } finally { compute.close(); }
});

test("the same repository keeps fully isolated briefs per sessionKey", async () => {
  const sessionTasks: Record<string, string[]> = { alpha: ["补上会话缓存隔离"], beta: ["验证切换会话不串台"] };
  const compute = new Precompute([tasksAdapter((_repo, session) => sessionTasks[session?.sessionKey ?? ""] ?? ["默认会话待办"])], {}, 5, 0);
  try {
    expect(compute.get("/repo", { sessionKey: "alpha" }).state).toBe("pending");
    expect(compute.get("/repo", { sessionKey: "beta" }).state).toBe("pending");
    await until(() => compute.get("/repo", { sessionKey: "alpha" }).state === "ready"
      && compute.get("/repo", { sessionKey: "beta" }).state === "ready");
    const alpha = ready(compute, "/repo", { sessionKey: "alpha" });
    const beta = ready(compute, "/repo", { sessionKey: "beta" });
    expect(alpha.session_key).toBe("alpha");
    expect(beta.session_key).toBe("beta");
    expect(alpha.compact_brief).toContain("补上会话缓存隔离");
    expect(alpha.compact_brief).not.toContain("验证切换会话不串台");
    expect(beta.compact_brief).toContain("验证切换会话不串台");
    expect(compute.cachedCompactBrief("/repo", "alpha")).toBe(alpha.compact_brief);
    expect(compute.cachedCompactBrief("/repo", "beta")).toBe(beta.compact_brief);
    // The default (no sessionKey) entry stays separate from both sessions.
    expect(compute.cachedCompactBrief("/repo")).toBe("");
    await until(() => compute.get("/repo").state === "ready");
    expect(compute.cachedCompactBrief("/repo")).toContain("默认会话待办");
    expect(cacheKey("/repo", "alpha")).not.toBe(cacheKey("/repo", "beta"));
    expect(cacheKey("/repo")).toBe("/repo");

    // Refreshing one session leaves the other session's cached brief alone.
    sessionTasks.alpha = ["会话刷新已接上"];
    compute.refresh("/repo", { sessionKey: "alpha" });
    await until(() => compute.cachedCompactBrief("/repo", "alpha").includes("会话刷新已接上"));
    expect(compute.cachedCompactBrief("/repo", "beta")).toBe(beta.compact_brief);
  } finally { compute.close(); }
});

test("switching the session context invalidates the cached brief of that entry", async () => {
  let calls = 0;
  const compute = new Precompute([tasksAdapter((_repo, session) => {
    calls++;
    return [session?.sessionTitle ?? session?.sessionKey ?? "无标题"];
  })], {}, 5, 0);
  try {
    await until(() => compute.get("/repo", { sessionKey: "one", sessionTitle: "会话一" }).state === "ready");
    expect(compute.cachedCompactBrief("/repo", "one")).toContain("会话一");
    const before = calls;
    // Same sessionKey, different title: the stale brief must not be served as final.
    compute.get("/repo", { sessionKey: "one", sessionTitle: "会话二" });
    await until(() => compute.cachedCompactBrief("/repo", "one").includes("会话二"));
    expect(calls).toBeGreaterThan(before);
  } finally { compute.close(); }
});

test("context.unwatch and the idle window stop background polling", async () => {
  const scratch = await mkdtemp(join(import.meta.dir, ".idle-"));
  const path = join(scratch, "TODO.md");
  let calls = 0;
  const adapter: ContextAdapter = {
    id: "progress", watchPaths: () => [path],
    async collect(repo) { calls++; return new ProgressAdapter().collect(repo); },
  };
  const compute = new Precompute([adapter], {}, 20, 15, fetch, 5 * 60_000);
  const idle = new Precompute([adapter], {}, 20, 15, fetch, 120);
  try {
    await writeFile(path, "- 验证剪贴板恢复\n");
    expect(compute.watch(scratch)).toEqual({ watching: true });
    await until(() => compute.get(scratch).state === "ready");
    expect(compute.isWatching(scratch)).toBe(true);
    expect(compute.unwatch(scratch)).toEqual({ watching: false });
    expect(compute.isWatching(scratch)).toBe(false);
    const before = calls;
    await writeFile(path, "- 换一条待办\n");
    await Bun.sleep(150);
    expect(calls).toBe(before);
    // The cached brief survives unwatch, so completion still has its context.
    expect(compute.cachedCompactBrief(scratch)).toContain("验证剪贴板恢复");

    idle.watch(scratch);
    await until(() => idle.get(scratch).state === "ready");
    expect(idle.isWatching(scratch)).toBe(true);
    await Bun.sleep(400);
    expect(idle.isWatching(scratch)).toBe(false);
    const idleCalls = calls;
    await writeFile(path, "- 空闲后不该再算\n");
    await Bun.sleep(150);
    expect(calls).toBe(idleCalls);
  } finally {
    compute.close();
    idle.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("viewportText is a top-priority chunk, changes the fingerprint and follows the active app", async () => {
  let body = "";
  const fetcher = (async (_input: URL, options: RequestInit) => {
    body = String(options.body);
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      status_line: "还在草稿阶段，没定方案", next_prompts: [], compact_brief: "草稿：会话刷新",
    }) } }] });
  }) as unknown as typeof fetch;
  const adapters: ContextAdapter[] = [
    { id: "progress", watchPaths: () => [], async collect() { return { id: "progress", text: "进度：无" }; } },
    { id: "codex", watchPaths: () => [], async collect() { return { id: "codex", text: "assistant: 旧对话" }; } },
    { id: "deepseek-harness", watchPaths: () => [], async collect() { return { id: "deepseek-harness", text: "user: 当前对话" }; } },
  ];
  const compute = new Precompute(adapters, { BASE_URL: "https://example.test/v1/", API_KEY: "k", MODEL: "m" }, 5, 0, fetcher);
  const ctx = { viewportText: "把会话刷新那块加上\n顺便补测试", appBundle: "ai.deepseek.harness" };
  try {
    await until(() => compute.get("/repo", ctx).state === "ready");
    const payload = JSON.parse(body);
    const prompt = payload.messages[1].content as string;
    expect(prompt.startsWith("[viewport]\n把会话刷新那块加上\n顺便补测试\n\n[deepseek-harness]\nuser: 当前对话\n\n")).toBe(true);
    expect(prompt).toContain("[codex]\nassistant: 旧对话");
    expect(prompt).toContain("[progress]\n进度：无");
    expect(payload.messages[0].content).toContain("viewport");

    const first = await compute.fingerprintOf("/repo", ctx);
    expect(await compute.fingerprintOf("/repo", ctx)).toBe(first);
    const changed = await compute.fingerprintOf("/repo", { ...ctx, viewportText: "把会话刷新那块加上，再加个取消" });
    expect(changed).not.toBe(first);
    const switched = await compute.fingerprintOf("/repo", { ...ctx, appBundle: "com.openai.codex" });
    expect(switched).not.toBe(first);
  } finally { compute.close(); }
});

test("the cloud brief sees scrubbed draft text before the viewport and matched thread", async () => {
  const { compute, messages } = captureThreadBriefRequest("exact");
  const draftStart = "增加会话刷新取消按钮\r\nPASSWORD=hidden-draft-value\r补状态测试\n";
  const ctx = { ...codexWindow, draftText: draftStart + "长".repeat(4_100), viewportText: "屏幕里显示的旧消息" };
  try {
    await until(() => compute.get("/repo", ctx).state === "ready");
    const prompt = messages.get("user") ?? "";
    const cleaned = "增加会话刷新取消按钮\n[REDACTED]\n补状态测试\n";
    const draft = (cleaned + "长".repeat(4_100)).slice(0, 4_000);
    expect(prompt.startsWith(`[draft]\n${draft}\n\n[viewport]\n${ctx.viewportText}\n\n[codex]\n`)).toBe(true);
    expect(prompt).not.toContain("hidden-draft-value");
    expect(prompt).not.toContain("[roadmap]");
    const instructions = messages.get("system") ?? "";
    expect(instructions).toContain("[draft] 是输入框里的草稿，可信度最高");
    expect(instructions).toContain("[viewport] 是屏幕上可见的其他文字");
  } finally { compute.close(); }
});

test("a watched draft change bypasses a pending viewport debounce and publishes new suggestions", async () => {
  const compute = new Precompute(threadAdapters("exact"), {}, 5_000, 0);
  const first = { ...codexWindow, draftText: "修复 CSV 导出乱码", viewportText: "旧消息" };
  try {
    compute.watch("/repo", first);
    await until(() => compute.get("/repo", first).state === "ready");
    const original = ready(compute, "/repo", first);
    expect(original.next_prompts).toEqual([
      "先查清并处理这个问题（CSV 导出乱码）",
    ]);
    const viewportChanged = { ...first, viewportText: "整理重连步骤" };
    expect(ready(compute, "/repo", viewportChanged)).toBe(original);
    const second = { ...viewportChanged, draftText: "增加会话刷新取消按钮，补上取消后的状态测试" };
    expect(await compute.fingerprintOf("/repo", second)).not.toBe(await compute.fingerprintOf("/repo", viewportChanged));
    compute.watch("/repo", second);
    await until(() => ready(compute, "/repo", second).next_prompts[0].includes("取消按钮"), 500);
    const updated = ready(compute, "/repo", second);
    expect(updated.next_prompts).toEqual([
      "先把这个功能加上并补测试（会话刷新取消按钮、取消后的状态测试）",
    ]);
    expect(updated.next_prompts).toEqual(normalizePrompts(updated.next_prompts));
    expect(updated.updated_at).toBeGreaterThan(original.updated_at);

    const cleared = { ...second, draftText: undefined };
    compute.get("/repo", cleared);
    await until(() => ready(compute, "/repo", cleared).next_prompts[0].includes("整理重连步骤"), 500);
  } finally { compute.close(); }
});

test("new draft text cancels the obsolete model request and publishes while the viewport catches up", async () => {
  const seen: string[] = [];
  let aborted = false;
  let finishDraft!: (response: Response) => void;
  const draftResponse = new Promise<Response>(resolve => { finishDraft = resolve; });
  const fetcher = (async (_input: URL, options: RequestInit) => {
    const prompt: string = JSON.parse(String(options.body)).messages[1].content;
    seen.push(prompt);
    if (prompt.includes("修复旧导出")) {
      return new Promise<Response>((_resolve, reject) => {
        const signal = options.signal!;
        signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
      });
    }
    if (seen.length === 2) return draftResponse;
    return new Response(null, { status: 503 });
  }) as typeof fetch;
  const compute = new Precompute([], { BASE_URL: "https://example.test/v1/", API_KEY: "test-key" }, 5_000, 0, fetcher);
  const first = { draftText: "修复旧导出", viewportText: "屏幕消息" };
  const second = { ...first, draftText: "补上新导出的测试" };
  try {
    compute.get("/repo", first);
    await until(() => seen.length === 1, 500);
    expect(ready(compute, "/repo", second).next_prompts[0]).toContain("旧导出");
    await until(() => seen.length === 2, 500);
    const latest = { ...second, viewportText: "屏幕消息更新了" };
    expect(ready(compute, "/repo", latest).next_prompts[0]).toBe("补上这块的测试（新导出的测试）");
    finishDraft(new Response(null, { status: 503 }));
    await until(() => seen.length === 3, 500);
    expect(aborted).toBe(true);
    expect(seen).toHaveLength(3);
    expect(seen[1]).toContain(`[draft]\n${second.draftText}`);
    expect(seen[2]).toContain(`[viewport]\n${latest.viewportText}`);
    expect(ready(compute, "/repo", latest).next_prompts[0]).toBe("补上这块的测试（新导出的测试）");
  } finally {
    finishDraft(new Response(null, { status: 503 }));
    compute.close();
  }
});

test("an explicit refresh with a new draft clears a viewport timer during background computation", async () => {
  let requests = 0;
  const fetcher = (async (_input: URL, options: RequestInit) => {
    requests++;
    if (requests === 2) {
      return new Promise<Response>((_resolve, reject) => {
        const signal = options.signal!;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return new Response(null, { status: 503 });
  }) as typeof fetch;
  const compute = new Precompute([], { BASE_URL: "https://example.test/v1/", API_KEY: "test-key" }, 200, 0, fetcher);
  const initial = { draftText: "修复默认导出", viewportText: "上一次消息" };
  try {
    await until(() => compute.get("/repo", initial).state === "ready");
    compute.notifyChange("/repo");
    await until(() => requests === 2);
    const scrolled = { ...initial, viewportText: "新消息" };
    expect(compute.get("/repo", scrolled).state).toBe("ready");

    const latest = { ...scrolled, draftText: "更新文件导出说明" };
    expect(compute.refresh("/repo", latest).state).toBe("pending");
    await until(() => compute.get("/repo", latest).state === "ready", 500);
    expect(requests).toBe(3);
    expect(ready(compute, "/repo", latest).next_prompts[0]).toContain(latest.draftText);
  } finally { compute.close(); }
});

const draftCloudConfig = { BASE_URL: "https://example.test/v1/", API_KEY: "test-key" };
const exportCloudBrief = {
  status_line: "表格导出已定位到编码问题",
  next_prompts: ["核对各平台表格的编码（CSV 导出）"],
  compact_brief: "云端定位到 CSV 编码问题。",
  recap_note: "先核对表格的编码。",
  chain: [{ label: "核对输入格式", state: "done" }, { label: "查找编码问题", state: "current" },
    { label: "验证各平台读法", state: "next" }],
};

function modelResponse(brief: unknown) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(brief) } }] });
}

function controlledCloud() {
  const requests: { signal: AbortSignal; respond: (value: Response) => void; fail: (reason: Error) => void }[] = [];
  // Intentionally leave cancellation to the test so it can deliver a late reply after an abort.
  const fetcher = ((_input, options) => new Promise<Response>((respond, fail) => {
    requests.push({ signal: options!.signal!, respond, fail });
  })) as typeof fetch;
  return { fetcher, requests };
}

test("cloud drift from the DSH BOM CSV draft keeps the draft brief in front", async () => {
  const { fetcher, requests } = controlledCloud();
  const thread: ContextChunk = {
    id: "deepseek-harness", activeThreadId: "bom-csv", threadMatch: "exact",
    text: "opening_goal: 定抗体验证方案\nuser: 设计下一批抗体验证\nassistant: 这块和之前算法文档冲突。",
  };
  const stale = {
    status_line: "在定抗体验证方案，刚聊到怎么设计下一批这块和之前算法文档冲突",
    next_prompts: ["把算法文档和抗体验证方案摆一起看冲突", "给我一页抗体验证执行表", "按算力涨百倍标准过一遍剩下的候选方向"],
    compact_brief: "在讨论下一批抗体验证和算法文档的冲突。",
    chain: [{ label: "整理算法文档", state: "done" }, { label: "定抗体验证方案", state: "current" },
      { label: "过剩下的候选方向", state: "next" }],
  };
  const adapter = { id: thread.id, watchPaths: () => [], collect: async () => thread };
  const compute = new Precompute([adapter], draftCloudConfig, 5, 0, fetcher);
  const ctx = { sessionKey: "bom-csv", appBundle: "com.deepseek.dsh", draftText: "帮我把导出表格改成带 BOM 的 CSV" };
  try {
    compute.get("/repo", ctx);
    await until(() => requests.length === 1);
    const fast = ready(compute, "/repo", ctx);
    expect(fast.status_line).toContain(ctx.draftText);
    expect(fast.chain?.find(step => step.state === "current")?.label).toBe("导出表格改成带 BOM 的 CSV");
    expect(fast.next_prompts[0]).toBe("导出表格改成带BOM的CSV");

    requests[0].respond(modelResponse(stale));
    await until(() => ready(compute, "/repo", ctx).next_prompts.length === 3);
    const merged = ready(compute, "/repo", ctx);
    expect(merged.status_line).toBe(fast.status_line);
    expect(merged.chain).toEqual(fast.chain);
    expect(merged.next_prompts).toEqual([fast.next_prompts[0], ...stale.next_prompts.slice(0, 2)]);
    expect(new Set(merged.next_prompts).size).toBe(merged.next_prompts.length);
    expect(merged.compact_brief).toBe(fast.compact_brief);
    expect(merged.recap_note).toBe(fast.recap_note);
    expect(merged.session_key).toBe(fast.session_key);
    expect(merged.updated_at).toBeGreaterThan(fast.updated_at);

    compute.notifyChange("/repo", ctx.sessionKey);
    await until(() => requests.length === 2);
    requests[1].respond(modelResponse({ ...stale, next_prompts: [stale.next_prompts[1], stale.next_prompts[0]] }));
    await Bun.sleep(5);
    expect(ready(compute, "/repo", ctx)).toBe(merged);
  } finally { compute.close(); }
});

test("an inferred cloud current cannot qualify a stale first suggestion", async () => {
  const { fetcher, requests } = controlledCloud();
  const compute = new Precompute([], draftCloudConfig, 5, 0, fetcher);
  const ctx = { sessionKey: "export", draftText: "修复 CSV 导出乱码" };
  try {
    compute.get("/repo", ctx);
    await until(() => requests.length === 1);
    const fast = ready(compute, "/repo", ctx);
    const stale = "核对抗体验证方案";
    const cloud = { ...exportCloudBrief, status_line: fast.status_line,
      next_prompts: [stale, fast.next_prompts[0]],
      chain: [{ label: ctx.draftText, state: "current" }] };
    requests[0].respond(modelResponse(cloud));
    await until(() => ready(compute, "/repo", ctx).next_prompts[0] === stale);
    const accepted = ready(compute, "/repo", ctx);

    compute.notifyChange("/repo", ctx.sessionKey);
    await until(() => requests.length === 2);
    requests[1].respond(modelResponse({ ...cloud, chain: [{ label: ctx.draftText, state: "next" }] }));
    await until(() => ready(compute, "/repo", ctx).next_prompts[0] === fast.next_prompts[0]);
    const merged = ready(compute, "/repo", ctx);
    expect(merged.chain).toEqual(fast.chain);
    expect(merged.next_prompts).toEqual([fast.next_prompts[0], stale]);
    expect(merged.session_key).toBe(accepted.session_key);
    expect(merged.updated_at).toBeGreaterThan(accepted.updated_at);
  } finally { compute.close(); }
});

test("a punctuation-only draft shares the no-draft cache and cloud publication", async () => {
  const { fetcher, requests } = controlledCloud();
  const compute = new Precompute([], draftCloudConfig, 5, 0, fetcher);
  const ctx = { sessionKey: "export" };
  const empty = { ...ctx, draftText: "　！？…… \n" };
  try {
    expect(compute.get("/repo", empty)).toEqual({ state: "pending", session_key: "export" });
    await until(() => requests.length === 1);
    expect(compute.get("/repo", ctx)).toEqual({ state: "pending", session_key: "export" });
    requests[0].respond(modelResponse(exportCloudBrief));
    await until(() => compute.get("/repo", empty).state === "ready");
    const published = ready(compute, "/repo", ctx);
    expect(published.status_line).toBe(exportCloudBrief.status_line);
    expect(published.next_prompts).toEqual(exportCloudBrief.next_prompts);
    expect(ready(compute, "/repo", empty)).toBe(published);
    expect(requests).toHaveLength(1);
  } finally { compute.close(); }
});

test("an empty cloud suggestion list keeps the complete draft brief even when current matches", async () => {
  const { fetcher, requests } = controlledCloud();
  const compute = new Precompute([], draftCloudConfig, 5, 0, fetcher);
  const ctx = { sessionKey: "export", draftText: "修复 CSV 导出乱码" };
  try {
    compute.get("/repo", ctx);
    await until(() => requests.length === 1);
    const fast = ready(compute, "/repo", ctx);
    requests[0].respond(modelResponse({ ...exportCloudBrief, next_prompts: [],
      chain: [{ label: ctx.draftText, state: "current" }] }));
    await Bun.sleep(5);
    expect(ready(compute, "/repo", ctx)).toBe(fast);
  } finally { compute.close(); }
});

test("a changed draft is ready before a 500 ms model reply and is then upgraded", async () => {
  const cloudStatus = exportCloudBrief.status_line;
  const fetcher = (async (_input: URL, options: RequestInit) => {
    if (!String(options.body).includes("[draft]")) return new Response(null, { status: 503 });
    await Bun.sleep(500);
    return modelResponse(exportCloudBrief);
  }) as typeof fetch;
  const compute = new Precompute(threadAdapters("exact"), draftCloudConfig, 5, 0, fetcher);
  const previous = { ...codexWindow, sessionKey: "export" };
  const ctx = { ...previous, draftText: "修复 CSV 导出乱码" };
  try {
    await until(() => compute.get("/repo", previous).state === "ready");
    const started = performance.now();
    expect(compute.get("/repo", { ...ctx, force: true })).toEqual({ state: "pending", session_key: "export" });
    await until(() => compute.cachedCompactBrief("/repo", "export").includes(ctx.draftText), 500);
    const fast = ready(compute, "/repo", ctx);
    expect(performance.now() - started).toBeLessThan(500);
    expect(fast.status_line).toBe("正在聊「CSV 导出乱码」");
    expect(fast.next_prompts.length).toBeGreaterThanOrEqual(1);
    expect(fast.next_prompts[0]).toContain("CSV 导出乱码");
    expect(fast.compact_brief).toContain(ctx.draftText);
    expect(fast.chain!.length).toBeWithin(3, 7);
    expect(fast.chain!.filter(step => step.state === "current").map(step => step.label)).toEqual([ctx.draftText]);
    expect(fast.session_key).toBe("export");
    expect(compute.get("/repo", { ...ctx, force: true }).state).toBe("pending");
    expect(ready(compute, "/repo", ctx)).toBe(fast);

    await until(() => ready(compute, "/repo", ctx).status_line === cloudStatus);
    const upgraded = ready(compute, "/repo", ctx);
    expect(performance.now() - started).toBeGreaterThanOrEqual(500);
    expect(upgraded.next_prompts).toEqual(exportCloudBrief.next_prompts);
    expect(upgraded.chain?.find(step => step.state === "current")?.label).toBe(ctx.draftText);
    expect(upgraded.session_key).toBe(fast.session_key);
    expect(upgraded.updated_at).toBeGreaterThan(fast.updated_at);
  } finally { compute.close(); }
});

test.each(["failed", "invalid", "identical"] as const)("a %s model reply leaves the draft brief as published", async outcome => {
  const { fetcher, requests } = controlledCloud();
  const compute = new Precompute([], draftCloudConfig, 5, 0, fetcher);
  const ctx = { sessionKey: "export", draftText: "修复 CSV 导出乱码" };
  try {
    compute.get("/repo", ctx);
    await until(() => requests.length === 1);
    const fast = ready(compute, "/repo", ctx);
    expect(fast.next_prompts[0]).toContain("CSV 导出乱码");
    if (outcome === "failed") requests[0].fail(new Error("fixture offline"));
    else requests[0].respond(modelResponse(outcome === "identical" ? fast : { status_line: "", next_prompts: [] }));
    await Bun.sleep(5);
    expect(ready(compute, "/repo", ctx)).toBe(fast);
    expect(ready(compute, "/repo", { ...ctx, draftText: ` ${ctx.draftText}\n` })).toBe(fast);
    expect(requests).toHaveLength(1);
  } finally { compute.close(); }
});

test("a Git update with the same draft leaves the previous brief visible until the cloud reply", async () => {
  const { fetcher, requests } = controlledCloud();
  let path = "export.ts";
  const git: ContextAdapter = {
    id: "git", watchPaths: () => [],
    async collect() { return { id: this.id, text: `branch: main\nstatus:\n M ${path}\ndiff --stat:` }; },
  };
  const compute = new Precompute([git], draftCloudConfig, 5, 0, fetcher);
  const ctx = { sessionKey: "export", draftText: "修复 CSV 导出乱码" };
  const change = { ...exportCloudBrief, status_line: "已修正导出编码，等待回归" };
  try {
    compute.get("/repo", ctx);
    await until(() => requests.length === 1);
    requests[0].respond(modelResponse(exportCloudBrief));
    await until(() => ready(compute, "/repo", ctx).status_line === exportCloudBrief.status_line);
    const previous = ready(compute, "/repo", ctx);
    path = "encoding.ts";
    compute.notifyChange("/repo", ctx.sessionKey);
    await until(() => requests.length === 2);
    expect(ready(compute, "/repo", ctx)).toBe(previous);
    requests[1].respond(modelResponse(change));
    await until(() => ready(compute, "/repo", ctx).status_line === change.status_line);
    expect(requests).toHaveLength(2);
  } finally { compute.close(); }
});

test("a session switch waits for its single publication even if it carries different draft text", async () => {
  const { fetcher, requests } = controlledCloud();
  const compute = new Precompute([], draftCloudConfig, 5, 0, fetcher);
  const first = { sessionKey: "export", sessionTitle: "导出准备" };
  const next = { ...first, sessionTitle: "导出检查", draftText: "修复 CSV 导出乱码" };
  try {
    compute.get("/repo", first);
    await until(() => requests.length === 1);
    requests[0].respond(modelResponse(exportCloudBrief));
    await until(() => compute.get("/repo", first).state === "ready");
    expect(compute.get("/repo", next).state).toBe("pending");
    await until(() => requests.length === 2);
    expect(compute.get("/repo", next).state).toBe("pending");
    requests[1].respond(modelResponse(exportCloudBrief));
    await until(() => compute.get("/repo", next).state === "ready");
    expect(ready(compute, "/repo", next).status_line).toBe(exportCloudBrief.status_line);
    expect(ready(compute, "/repo", next).chain?.find(step => step.state === "current")?.label).toBe(next.draftText);
  } finally { compute.close(); }
});

test("a new draft publishes while an obsolete model request is still unresolved", async () => {
  const { fetcher, requests } = controlledCloud();
  const compute = new Precompute([], draftCloudConfig, 5, 0, fetcher);
  const old = { draftText: "修复 CSV 导出乱码" };
  const latest = { draftText: "补上日期格式测试" };
  const latestCloud = { ...exportCloudBrief, status_line: "日期格式待验收", next_prompts: ["验证临界日期格式"] };
  try {
    compute.get("/repo", old);
    await until(() => requests.length === 1);
    expect(ready(compute, "/repo", old).next_prompts[0]).toContain("CSV 导出乱码");
    compute.get("/repo", latest);
    await until(() => requests.length === 2, 500);
    expect(requests[0].signal.aborted).toBe(true);
    const fast = ready(compute, "/repo", latest);
    expect(fast.next_prompts[0]).toContain("日期格式测试");

    requests[0].respond(modelResponse(exportCloudBrief));
    await Bun.sleep(5);
    expect(ready(compute, "/repo", latest)).toBe(fast);
    requests[1].respond(modelResponse(latestCloud));
    await until(() => ready(compute, "/repo", latest).status_line === latestCloud.status_line);
    expect(ready(compute, "/repo", latest).next_prompts).toEqual(latestCloud.next_prompts);
  } finally { compute.close(); }
});

test("late context from an obsolete draft cannot publish a brief or start a model request", async () => {
  const { fetcher, requests } = controlledCloud();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let collectingOld = false;
  const old = { draftText: "修复旧表格" };
  const latest = { draftText: "验证新表格" };
  const adapter: ContextAdapter = {
    id: "progress", watchPaths: () => [],
    async collect(_repo, session) {
      if (session?.draftText === old.draftText) { collectingOld = true; await blocked; }
      return { id: this.id, text: "" };
    },
  };
  const compute = new Precompute([adapter], draftCloudConfig, 5, 0, fetcher);
  try {
    compute.get("/repo", old);
    await until(() => collectingOld);
    compute.get("/repo", latest);
    await until(() => requests.length === 1, 500);
    const fast = ready(compute, "/repo", latest);
    expect(fast.next_prompts[0]).toContain("新表格");
    release();
    await Bun.sleep(5);
    expect(ready(compute, "/repo", latest)).toBe(fast);
    expect(requests).toHaveLength(1);
  } finally {
    release();
    requests[0]?.respond(new Response(null, { status: 503 }));
    compute.close();
  }
});

test.each([["deepseek-harness", "com.deepseek.dsh"], ["devin", "com.exafunction.windsurf"]])(
  "%s drafts drive all three local recommendations and the current chain step", async (id, appBundle) => {
    const thread: ContextChunk = {
      id, text: "user: 修复离线重连\nassistant: 建议先整理缓存文档。", activeThreadId: "export", threadMatch: "exact",
    };
    const adapter = { id, watchPaths: () => [], collect: async () => thread };
    const compute = new Precompute([adapter, tasksAdapter(() => ["清理旧缓存"])], {}, 5, 0);
    const ctx = { sessionKey: "export", appBundle, viewportText: "继续修复旧会话",
      draftText: "修复 CSV 导出乱码。验证空表导出。更新导出文档。" };
    try {
      await until(() => compute.get("/repo", ctx).state === "ready");
      const brief = ready(compute, "/repo", ctx);
      expect(brief.next_prompts).toEqual([
        "先查清并处理这个问题（CSV 导出乱码）", "先核对这件事（空表导出）", "整理这块的文档（导出文档）",
      ]);
      expect(brief.chain?.filter(step => step.state === "current").map(step => step.label)).toEqual(["修复 CSV 导出乱码"]);
      expect(brief.chain?.map(step => step.label)).not.toContain("整理缓存文档");
    } finally { compute.close(); }
  },
);

test("an unsaved chat draft alone can trigger a recompute of a watched repo", async () => {
  let calls = 0;
  const adapter: ContextAdapter = {
    id: "progress", watchPaths: () => [],
    async collect() { calls++; return { id: this.id, text: "", tasks: [`第 ${calls} 次`] }; },
  };
  const compute = new Precompute([adapter], {}, 20, 15);
  try {
    compute.watch("/repo", { viewportText: "第一版草稿" });
    await until(() => compute.get("/repo", { viewportText: "第一版草稿" }).state === "ready");
    const before = calls;
    compute.get("/repo", { viewportText: "第二版草稿，多了取消按钮" });
    await until(() => calls > before, 1_000);
    expect(compute.cachedCompactBrief("/repo")).toContain(`第 ${calls} 次`);
  } finally { compute.close(); }
});

test("viewport bursts keep the current brief visible and queue only one compute after typing settles", async () => {
  const seen: (string | undefined)[] = [];
  const compute = new Precompute([tasksAdapter((_repo, session) => {
    seen.push(session?.viewportText);
    return [session?.viewportText ?? "初始草稿"];
  })], {}, 30, 10);
  const session = { sessionKey: "harness", appBundle: "com.deepseek.dsh" };
  try {
    const initial = { ...session, viewportText: "初始草稿" };
    compute.watch("/repo", initial);
    await until(() => compute.get("/repo", initial).state === "ready");
    const first = ready(compute, "/repo", initial);
    compute.get("/repo", { ...session, viewportText: " \n初始草稿 \n" });
    await Bun.sleep(120);
    expect(seen).toEqual(["初始草稿"]);

    for (const viewportText of ["第一版草稿", "第二版草稿", "补齐最终验收草稿"]) {
      expect(ready(compute, "/repo", { ...session, viewportText })).toBe(first);
      await Bun.sleep(40);
      expect(seen).toHaveLength(1);
    }
    await until(() => compute.cachedCompactBrief("/repo", session.sessionKey).includes("补齐最终验收草稿"));
    await Bun.sleep(120);
    expect(seen).toEqual(["初始草稿", "补齐最终验收草稿"]);
  } finally { compute.close(); }
});

test("a refresh keeps the published suggestion order and timestamp until visible content changes", async () => {
  const prompts = ["核对菜单栏唤起流程", "验证切换窗口后的焦点"];
  let body = {
    status_line: "唤起流程已经接通，等待验证", next_prompts: prompts,
    compact_brief: "需要核对唤起流程", recap_note: "先核对菜单栏唤起流程。",
  };
  const fetcher = (async () => {
    return Response.json({ choices: [{ message: { content: JSON.stringify(body) } }] });
  }) as unknown as typeof fetch;
  const compute = new Precompute([], { BASE_URL: "https://example.test/v1/", API_KEY: "k" }, 10, 0, fetcher);
  const ctx = { sessionKey: "fixture" };
  try {
    await until(() => compute.get("/repo", ctx).state === "ready");
    const initial = ready(compute, "/repo", ctx);

    body = { ...body, next_prompts: [...prompts].reverse(), compact_brief: "已记录本轮测试环境",
      recap_note: "已经记录测试环境。" };
    compute.notifyChange("/repo", ctx.sessionKey);
    await until(() => compute.cachedCompactBrief("/repo", ctx.sessionKey) === body.compact_brief);
    const refreshed = ready(compute, "/repo", ctx);
    expect(refreshed.next_prompts).toEqual(prompts);
    expect(refreshed.updated_at).toBe(initial.updated_at);
    expect(refreshed.recap_note).toBe(body.recap_note);

    compute.refresh("/repo", ctx);
    await until(() => compute.get("/repo", ctx).state === "ready");
    expect(ready(compute, "/repo", ctx).updated_at).toBe(initial.updated_at);

    body = { ...body, status_line: "唤起流程已经验证完毕" };
    compute.notifyChange("/repo", ctx.sessionKey);
    await until(() => ready(compute, "/repo", ctx).status_line === body.status_line);
    const statusChanged = ready(compute, "/repo", ctx);
    expect(statusChanged.next_prompts).toEqual(prompts);
    expect(statusChanged.updated_at).toBeGreaterThan(initial.updated_at);

    body = { ...body, next_prompts: ["确认建议点击后可以回填"] };
    compute.notifyChange("/repo", ctx.sessionKey);
    await until(() => ready(compute, "/repo", ctx).next_prompts[0] === body.next_prompts[0]);
    expect(ready(compute, "/repo", ctx).updated_at).toBeGreaterThan(statusChanged.updated_at);
  } finally { compute.close(); }
});

test("an empty cloud suggestion list uses local TODOs and fills in a missing recap", async () => {
  const fetcher = (async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    status_line: "刚报错，还没看清你要改哪一块", next_prompts: [], compact_brief: "等你确认改哪块",
  }) } }] })) as unknown as typeof fetch;
  const codex: ContextAdapter = {
    id: "codex", watchPaths: () => [],
    async collect() { return { id: this.id, text: "user: 清理旧缓存" }; },
  };
  const compute = new Precompute([codex, tasksAdapter(() => ["核对断线原因"])],
    { BASE_URL: "https://example.test/v1/", API_KEY: "k", MODEL: "m" }, 5, 0, fetcher);
  const ctx = { appBundle: "ai.deepseek.harness" };
  try {
    await until(() => compute.get("/repo", ctx).state === "ready");
    const brief = ready(compute, "/repo", ctx);
    expect(brief.next_prompts).toEqual(["继续处理未完成的待办（核对断线原因）"]);
    expect(brief.status_line).toBe("刚报错，还没看清你要改哪一块");
    expect(brief.recap_note).toContain("核对断线原因");
  } finally { compute.close(); }
});

test("answer-tone openers are stripped from cloud prompts instead of being shown", async () => {
  const fetcher = (async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    status_line: "缓存隔离做完了，还差刷新验证",
    next_prompts: ["好的，我来跑测试（看缓存隔离的测试是否全过）", "当然可以！以下是建议", "太好了", "继续", "谢谢"],
    compact_brief: "缓存隔离 precompute.ts 待验证",
  }) } }] })) as unknown as typeof fetch;
  const compute = new Precompute([], { BASE_URL: "https://example.test/v1/", API_KEY: "k", MODEL: "m" }, 5, 0, fetcher);
  try {
    await until(() => compute.get("/repo").state === "ready");
    expect(ready(compute, "/repo").next_prompts).toEqual(["跑测试（看缓存隔离的测试是否全过）"]);
  } finally { compute.close(); }
});

test("a cloud brief whose prompts are all noise gets a fallback even without local context", async () => {
  const fetcher = (async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    status_line: "刚报错，还没看清你要改哪一块",
    next_prompts: ["当然可以！以下是三条建议", "继续", "太好了", "谢谢"],
    compact_brief: "等你确认改哪块",
    recap_note: "刚报错，等你确认先改哪块。",
  }) } }] })) as unknown as typeof fetch;
  const compute = new Precompute([], { BASE_URL: "https://example.test/v1/", API_KEY: "k", MODEL: "m" }, 5, 0, fetcher);
  try {
    await until(() => compute.get("/repo").state === "ready");
    const brief = ready(compute, "/repo");
    expect(brief.next_prompts).toEqual(["先摸清项目从哪跑测试（查找项目已有的测试命令）"]);
    expect(brief.recap_note).toBe("刚报错，等你确认先改哪块。");
  } finally { compute.close(); }
});

for (const [failure, respond] of [
  ["request failure", () => { throw new Error("fixture offline"); }],
  ["HTTP error", () => new Response(null, { status: 503 })],
  ["unparseable HTTP body", () => new Response("broken JSON")],
  ["unparseable model JSON", () => Response.json({ choices: [{ message: { content: "broken JSON" } }] })],
  ["empty model suggestions", () => Response.json({ choices: [{ message: { content: JSON.stringify({
    status_line: "当前改动需要核对", compact_brief: "等待下一步", recap_note: "进度待核对。", next_prompts: [],
  }) } }] })],
] as const) {
  test(`uses a normalized fallback after ${failure} when local candidates are filtered out`, async () => {
    const fetcher = (async () => respond()) as typeof fetch;
    const compute = new Precompute([tasksAdapter(() => ["。。"])],
      { BASE_URL: "https://example.test/v1/", API_KEY: "test-key" }, 5, 0, fetcher);
    try {
      await until(() => compute.get("/repo").state === "ready");
      const { next_prompts } = ready(compute, "/repo");
      expect(next_prompts).toEqual(["先摸清项目从哪跑测试（查找项目已有的测试命令）"]);
      expect(normalizePrompts(next_prompts)).toEqual(next_prompts);
    } finally { compute.close(); }
  });
}

test("the same repository's sessions stay warm while the default entry keeps its own brief", async () => {
  const tasks = new Map([["/work/one", "First repo"], ["/work/two", "Second repo"]]);
  const adapter: ContextAdapter = {
    id: "progress", watchPaths: () => [],
    async collect(repo) { return { id: this.id, text: "", tasks: [tasks.get(repo)!] }; },
  };
  const compute = new Precompute([adapter], {}, 5, 0);
  try {
    for (const repo of tasks.keys()) {
      expect(compute.get(repo).state).toBe("pending");
      await until(() => compute.cachedCompactBrief(repo).includes(tasks.get(repo)!));
    }
    tasks.set("/work/one", "First repo refreshed");
    compute.notifyChange("/work/one");
    await until(() => compute.cachedCompactBrief("/work/one").includes("First repo refreshed"));
    expect(compute.cachedCompactBrief("/work/two")).toContain("Second repo");
    expect(compute.cachedCompactBrief("/work/two")).not.toContain("First");
  } finally { compute.close(); }
});

test("the default timings match the faster refresh contract", () => {
  expect(defaultDebounceMs).toBe(800);
  expect(defaultPollMs).toBe(800);
  expect(idleTimeoutMs).toBe(300_000);
});

test("a new viewportText during computation discards the in-flight result", async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const seen: (string | undefined)[] = [];
  const adapter: ContextAdapter = {
    id: "progress", watchPaths: () => [],
    async collect(_repo, session) {
      seen.push(session?.viewportText);
      if (seen.length === 1) await blocked;
      return { id: this.id, text: "", tasks: [`草稿 ${session?.viewportText ?? "空"}`] };
    },
  };
  const compute = new Precompute([adapter], {}, 5, 0);
  try {
    compute.get("/repo", { viewportText: "第一版草稿" });
    await Bun.sleep(20);
    compute.get("/repo", { viewportText: "第二版草稿" });
    release();
    await until(() => compute.cachedCompactBrief("/repo").length > 0, 2_000);
    expect(compute.cachedCompactBrief("/repo")).toContain("第二版草稿");
    expect(compute.cachedCompactBrief("/repo")).not.toContain("第一版草稿");
    expect(seen).toContain("第二版草稿");
  } finally { compute.close(); }
});
