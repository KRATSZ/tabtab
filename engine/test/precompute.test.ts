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
    expect(result.brief.status_line).toBe("fixture · 1 changed path · The shell connects to the engine.");
    expect(result.brief.next_prompts).toEqual([
      "Continue this TODO: Verify clipboard restoration", "Continue this TODO: Test reconnect",
    ]);
    expect(Buffer.byteLength(result.brief.compact_brief)).toBeLessThanOrEqual(300);
    expect(result.brief.compact_brief).toContain("The shell connects to the engine.");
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

test("BYOK request scrubs context and validates JSON limits", async () => {
  const adapter: ContextAdapter = {
    id: "fixture", watchPaths: () => [],
    async collect() { return { id: this.id, text: "PASSWORD=weak\nContinue tests" }; },
  };
  let body = "";
  let endpoint = "";
  const fetcher = (async (input: URL, options: RequestInit) => {
    endpoint = input.toString();
    body = String(options.body);
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      status_line: "Tests pending", next_prompts: ["one", "two", "three", "four"], compact_brief: "界".repeat(150),
    }) } }] });
  }) as typeof fetch;
  const compute = new Precompute([adapter], { BASE_URL: "https://example.test/v1/", API_KEY: "test-key", MODEL: "test" }, 30, 0, fetcher);
  try {
    await until(() => compute.get("/repo").state === "ready");
    const result = compute.get("/repo");
    if (result.state !== "ready") throw new Error("Expected cached cloud result");
    expect(endpoint).toBe("https://example.test/v1/chat/completions");
    expect(JSON.parse(body).response_format).toEqual({ type: "json_object" });
    expect(body).toContain("[REDACTED]");
    expect(body).not.toContain("weak");
    expect(result.brief.next_prompts).toEqual(["one", "two", "three"]);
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
    expect(result.brief.next_prompts[0]).toContain("src/scheduler.ts");
    expect(result.brief.next_prompts[0]).toContain("test/retry burst.test.ts");
    expect(result.brief.compact_brief).toContain("src/scheduler.ts");
  } finally { compute.close(); }
});
