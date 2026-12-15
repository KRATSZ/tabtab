import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

test("DeepSeek Harness exact sessions use the same local advisor recall as Codex", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-harness-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  let cloudCalls = 0;
  const transcript: ContextAdapter = {
    id: "deepseek-harness",
    watchPaths: () => [],
    collect: async (_, session) => ({
      id: "deepseek-harness",
      activeThreadId: "harness-thread",
      threadMatch: session?.sessionKey === "exact" ? "key" : "recent",
      recentDialogue: "user: 本机模型速度值得继续优化吗？\nassistant: 两种方式没有稳定提速，尚未决定是否继续。",
      lastAssistant: "两种方式没有稳定提速，尚未决定是否继续。",
    }),
  };
  const fetcher = async () => {
    cloudCalls++;
    return Response.json({ choices: [{ message: { content: JSON.stringify({ answer: "云端不应覆盖本地事实。" }) } }] });
  };
  const compute = new Precompute([transcript], {
    API_KEY: "", BASE_URL: "https://fixture.invalid/v1", MODEL: "fixture",
  }, 0, 0, fetcher as typeof fetch);
  const dispatch = router(compute, undefined, { mainlines: new MainlineStore(join(dir, "mainline.json")) });
  try {
    const response = await dispatch(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "advisor.read",
      params: { repoPath: repo, appBundle: "com.deepseek.dsh", sessionKey: "exact", text: "请判断当前进度" },
    }));
    const report = JSON.parse(response!).result as Record<string, unknown>;
    expect(report.threadStatus).toBe("matched");
    expect(report.progress).toContain("尚未决定是否继续");
    expect(JSON.stringify(report.evidence)).toContain("本机模型速度");
    expect(cloudCalls).toBe(0);
  } finally {
    compute.close();
    await rm(dir, { recursive: true, force: true });
  }
});
