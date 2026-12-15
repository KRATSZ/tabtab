import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

type FixtureOptions = {
  focus: string;
  answer: string;
  threadMatch?: "key" | "recent";
  cloud?: boolean;
};

async function fixture(options: FixtureOptions) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-check-rpc-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const calls: string[] = [];
  const transcript: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex",
      text: "fixture transcript",
      activeThreadId: "thread",
      threadMatch: options.threadMatch ?? "key",
      recentDialogue: `user: ${options.focus}\nassistant: ${options.answer}`,
      advisorLastAssistant: options.answer,
    }),
  };
  const fetcher = async (_url: URL, init: RequestInit) => {
    calls.push(String(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      answer: "云端只作讨论，不改变本地检查标准。",
      next: "直接继续发布",
      reason: "云端没有本地验收条件",
      basis: "当前对话",
      reply: "直接继续发布",
      replyWhy: "云端判断",
    }) } }] });
  };
  const store = new MainlineStore(join(dir, "mainline.json"));
  const cloud = options.cloud
    ? { API_KEY: "fixture-key", BASE_URL: "https://fixture.invalid/v1", MODEL: "fixture" }
    : {};
  const compute = new Precompute([transcript], cloud, 0, 0, fetcher as typeof fetch);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async (params: Record<string, unknown> = {}) => {
    const response = await dispatch(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "advisor.read",
      params: { repoPath: repo, appBundle: "com.openai.codex", sessionKey: "exact", ...params },
    }));
    const envelope = JSON.parse(response!);
    expect(envelope.error).toBeUndefined();
    return envelope.result;
  };
  return {
    call, calls,
    async close() {
      compute.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("advisor.read prefers the current user's concrete acceptance condition", async () => {
  const f = await fixture({
    focus: "请测一下导出，看看长表格会不会漏行",
    answer: "导出还没测。",
  });
  try {
    const report = await f.call();
    expect(report.next).toBe("先测试导出");
    expect(report.reply).toMatch(/长表格|漏行/);
    expect(report.replyWhy).toMatch(/没测|结果|标准|条件|漏行|验收/);
    expect(report.reply).not.toBe("只测一下导出，记录通过还是没通过。");
  } finally {
    await f.close();
  }
});

test("advisor.read keeps the local check pair when cloud discussion is requested", async () => {
  const f = await fixture({
    focus: "请测一下导出，看看长表格会不会漏行",
    answer: "导出还没测。",
    cloud: true,
  });
  try {
    const report = await f.call({ text: "你怎么看？" });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).not.toContain("只测一下导出");
    expect(report.answer).toContain("云端只作讨论");
    expect(report.reply).toMatch(/长表格|漏行/);
    expect(report.reply).not.toBe("直接继续发布");
    expect(report.replyWhy).toMatch(/没测|结果|标准|条件|漏行|验收/);
  } finally {
    await f.close();
  }
});

test("advisor.read falls back to a grounded failure check when the user gave no standard", async () => {
  const f = await fixture({
    focus: "请核对切回后能否恢复上次回答",
    answer: "切回后恢复上次回答失败。建议先解决记忆问题。",
  });
  try {
    const report = await f.call();
    expect(report.next).toMatch(/复现.*记忆问题|核对.*切回|恢复.*上次回答/);
    expect(report.reply).toMatch(/记忆问题|切回|恢复/);
    expect(report.replyWhy).toMatch(/失败|问题|复现|核实/);
  } finally {
    await f.close();
  }
});

test("advisor.read keeps the check fill-in local and gated by identity and draft state", async () => {
  const options = {
    focus: "请测一下导出，看看长表格会不会漏行",
    answer: "导出还没测。",
  } as const;
  for (const [label, extra] of [
    ["draft", { hasDraft: true }],
    ["unmatched", {}],
    ["user-control", {}],
  ] as const) {
    const f = await fixture({
      ...options,
      ...(label === "unmatched" ? { threadMatch: "recent" as const } : {}),
      ...(label === "user-control" ? { focus: options.focus + "。只讨论，不执行。" } : {}),
    });
    try {
      const report = await f.call(extra);
      expect(report.reply).not.toMatch(/长表格|漏行/);
      if (label === "user-control") expect(report.reply).toBe("");
    } finally {
      await f.close();
    }
  }
});
