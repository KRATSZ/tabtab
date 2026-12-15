import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

type FixtureOptions = {
  focus: string;
  answer: string;
  interim?: boolean;
  cloud?: boolean;
};

async function fixture(options: FixtureOptions) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-interim-rpc-"));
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
      threadMatch: "key" as const,
      recentDialogue: `user: ${options.focus}\nassistant: ${options.answer}`,
      advisorLastAssistant: options.answer,
      ...(options.interim ? { advisorInterim: true as const } : {}),
    }),
  };
  const fetcher = async (_url: URL, init: RequestInit) => {
    calls.push(String(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      answer: "这只是阶段性消息，建议先讨论证据。",
      next: "直接发布",
      reason: "模型判断可以推进",
      basis: "当前对话",
      reply: "直接发布",
      replyWhy: "模型判断可以推进",
      decision: "直接发布",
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
      params: {
        repoPath: repo,
        appBundle: "com.openai.codex",
        sessionKey: "exact",
        ...params,
      },
    }));
    const envelope = JSON.parse(response!);
    expect(envelope.error).toBeUndefined();
    return envelope.result;
  };
  return {
    call,
    calls,
    async close() {
      compute.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("a matched commentary turn is progress-only and cannot create a decision", async () => {
  const f = await fixture({
    focus: "请核对登录结果",
    answer: "我正在核对登录结果，发现同批记录还缺一份。",
    interim: true,
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("同批记录");
    expect(report.progress).toContain("还没看到最终答复");
    expect(report.next).toBe("");
    expect(report.reason).toBe("");
    expect(report.reply).toBe("");
    expect(report.replyWhy).toBe("");
    expect(report.proposal).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("a cloud discussion may answer but cannot save interim next, reply, or proposal", async () => {
  const f = await fixture({
    focus: "请判断是否继续",
    answer: "我正在比较两种方案，发现成本证据仍不足。",
    interim: true,
    cloud: true,
  });
  try {
    const report = await f.call({ text: "你怎么看？" });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toContain("阶段性说明");
    expect(f.calls[0]).toContain("不要把它存成决定");
    expect(report.progress).toContain("还没看到最终答复");
    expect(report.next).toBe("");
    expect(report.reason).toBe("");
    expect(report.reply).toBe("");
    expect(report.replyWhy).toBe("");
    expect(report.proposal).toBeUndefined();
    expect(report.answer).toContain("阶段性消息");
  } finally {
    await f.close();
  }
});

test("a discussion-only user turn still shows the matched phase update", async () => {
  const f = await fixture({
    focus: "A 和 B 哪个更适合？只讨论，不做决定。",
    answer: "我正在比较 A 和 B：A 更快，但 B 仍待核查。",
    interim: true,
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("A 更快");
    expect(report.progress).toContain("还没看到最终答复");
    expect(report.next).toBe("");
    expect(report.reply).toBe("");
  } finally {
    await f.close();
  }
});

test("a short verifiable phase fact survives the generic interim fallback", async () => {
  const f = await fixture({
    focus: "A 和 B 哪个更适合？只讨论，不做决定。",
    answer: "检查结果：某几项先保留，等核查再讨论。",
    interim: true,
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("某几项先保留");
    expect(report.progress).toContain("还没看到最终答复");
    expect(report.next).toBe("");
    expect(report.reply).toBe("");
  } finally {
    await f.close();
  }
});

test("an explicit local pause still wins over an interim turn", async () => {
  const f = await fixture({
    focus: "暂停一下",
    answer: "我正在检查。",
    interim: true,
  });
  try {
    const report = await f.call({ text: "暂停一下" });
    expect(report.answer).toBe("这条建议先放一放。");
    expect(report.next).toBe("");
    expect(report.reply).toBe("");
  } finally {
    await f.close();
  }
});

test("without the interim marker an ordinary answer keeps the existing local path", async () => {
  const f = await fixture({
    focus: "请核对登录结果",
    answer: "登录检查尚未验证。",
  });
  try {
    const report = await f.call();
    expect(report.progress).not.toContain("还没看到最终答复");
    expect(report.next).toContain("登录");
  } finally {
    await f.close();
  }
});
