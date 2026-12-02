import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProgressAdapter, type ContextAdapter } from "../src/adapters";
import { Precompute } from "../src/precompute";

async function until(predicate: () => boolean, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}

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
    const result = compute.get(repo);
    if (result.state !== "ready") throw new Error("Expected a cached brief");
    expect(result.brief.status_line).toBe("fixture 分支有 1 个改动文件 · 宿主已连上引擎。");
    expect(result.brief.next_prompts).toEqual([
      "请帮我继续处理待办：验证剪贴板恢复", "请帮我继续处理待办：测试断线重连",
    ]);
    expect(Buffer.byteLength(result.brief.compact_brief)).toBeLessThanOrEqual(300);
    expect(result.brief.compact_brief).toContain("宿主已连上引擎。");
    expect(cloudCalls).toBe(0);
  } finally { compute.close(); }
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
    const cached = compute.get(scratch);
    expect(cached.state === "ready" && cached.brief.next_prompts[0]).toContain("first");
    await until(() => {
      const current = compute.get(scratch);
      return current.state === "ready" && current.brief.next_prompts[0].includes("final");
    });
    expect(calls).toBe(2);
  } finally {
    compute.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("BYOK requests a grounded Simplified Chinese brief and validates JSON limits", async () => {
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
      compact_brief: "界".repeat(150),
    }) } }] });
  }) as typeof fetch;
  const compute = new Precompute([adapter], { BASE_URL: "https://example.test/v1/", API_KEY: "test-key", MODEL: "test" }, 30, 0, fetcher);
  try {
    await until(() => compute.get("/repo").state === "ready");
    const result = compute.get("/repo");
    if (result.state !== "ready") throw new Error("Expected cached cloud result");
    expect(endpoint).toBe("https://example.test/v1/chat/completions");
    const payload = JSON.parse(body);
    expect(payload.response_format).toEqual({ type: "json_object" });
    expect(payload.messages.map((message: { role: string }) => message.role)).toEqual(["system", "user"]);
    for (const constraint of ["简体中文", "原样保留", "最近会话末尾几轮", "Git 当前改动、最近提交", "未完成待办",
      "严禁编造", "第一人称", "1–3 条", "彼此互补", "单行", "12–28", "12–48", "80 个汉字", "300 个 UTF-8 字节"]) {
      expect(payload.messages[0].content).toContain(constraint);
    }
    expect(payload.messages[1].content).toContain("未完成待办：\n- 验证并发重试");
    expect(body).toContain("[REDACTED]");
    expect(body).not.toContain("weak");
    expect(result.brief.status_line).toBe("重试队列已接通， 等待验证");
    expect(result.brief.next_prompts).toEqual(drafts);
    expect(Buffer.byteLength(result.brief.compact_brief)).toBe(300);
  } finally { compute.close(); }
});

test("warming and refreshing one repository preserves the other repository's cached brief", async () => {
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

test("a repo without TODOs still gets a draft grounded in changed files", async () => {
  const git: ContextAdapter = {
    id: "git", watchPaths: () => [],
    async collect() {
      return { id: this.id, text: "branch: retry-queue\nstatus:\n M src/scheduler.ts\n?? test/retry burst.test.ts\ndiff --stat:" };
    },
  };
  const compute = new Precompute([git], {}, 30, 0);
  try {
    await until(() => compute.get("/fixture").state === "ready");
    const result = compute.get("/fixture");
    if (result.state !== "ready") throw new Error("Expected a cached brief");
    expect(result.brief.status_line).toBe("retry-queue 分支有 2 个改动文件");
    expect(result.brief.next_prompts).toEqual([
      "请帮我检查“src/scheduler.ts”、“test/retry burst.test.ts”的改动，确认剩余工作并运行对应测试。",
    ]);
    expect(result.brief.compact_brief).toContain("src/scheduler.ts");
  } finally { compute.close(); }
});

test("a clean repo gets a Chinese draft grounded in its latest commit when available", async () => {
  const git: ContextAdapter = {
    id: "git", watchPaths: () => [],
    async collect(repo) {
      const history = repo === "/new" ? "" : "a1b2c3d 添加并发重试测试\n0a1b2c3 初始化队列";
      return { id: this.id, text: `branch: main\nstatus:\n\ndiff --stat:\n\nrecent commits:\n${history}` };
    },
  };
  const compute = new Precompute([git], {}, 30, 0);
  try {
    await until(() => compute.get("/clean").state === "ready" && compute.get("/new").state === "ready");
    expect(compute.get("/clean")).toEqual({ state: "ready", brief: {
      status_line: "main 分支未检测到 Git 改动",
      next_prompts: ["请帮我核对最新提交 a1b2c3d 的改动，确认需要运行哪些测试。"],
      compact_brief: "main 分支未检测到 Git 改动 · 最新提交 a1b2c3d 添加并发重试测试",
    } });
    expect(compute.get("/new")).toMatchObject({ state: "ready", brief: {
      next_prompts: ["请帮我查看项目的测试入口，确认可以先运行哪些检查。"],
    } });
  } finally { compute.close(); }
});
