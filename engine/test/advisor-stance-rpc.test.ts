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
  cloud?: boolean;
  hasDraft?: boolean;
  peers?: string[];
};

async function fixture(options: FixtureOptions) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-stance-rpc-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const calls: string[] = [];
  const transcript: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async (_, session) => ({
      id: "codex",
      text: "fixture transcript",
      activeThreadId: "thread",
      threadMatch: session?.sessionKey === "exact" ? "key" as const : "recent" as const,
      ...(session?.sessionKey === "exact" ? {
        recentDialogue: `user: ${options.focus}\nassistant: ${options.answer}`,
        advisorLastAssistant: options.answer,
        ...(options.peers?.length ? { peerDialogues: options.peers } : {}),
      } : {}),
    }),
  };
  const fetcher = async (_url: URL, init: RequestInit) => {
    calls.push(String(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      answer: "不建议采用方案 A，当前成本证据不足。",
      next: "先核对成本记录",
      reason: "这条事实会改变取舍。",
      basis: "当前对话",
      reply: "请先核对成本记录，再决定是否采用方案 A。",
      replyWhy: "先补最可能改变决定的证据。",
    }) } }] });
  };
  const store = new MainlineStore(join(dir, "mainline.json"));
  const cloud = options.cloud ? {
    API_KEY: "fixture-key", BASE_URL: "https://fixture.invalid/v1", MODEL: "fixture",
  } : {};
  const compute = new Precompute([transcript], cloud, 0, 0, fetcher as typeof fetch);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async (params: Record<string, unknown> = {}) => {
    const response = await dispatch(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "advisor.read",
      params: {
        repoPath: repo,
        appBundle: "com.openai.codex",
        sessionKey: "exact",
        text: "再判断",
        ...(options.hasDraft ? { hasDraft: true } : {}),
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

test("an answered judgment recalls the prior view and its reason without inventing a new step", async () => {
  const f = await fixture({
    focus: "现在选哪个方案？",
    answer: "我建议采用方案 A，因为成本更低。",
  });
  try {
    const report = await f.call();
    expect(report.progress).toBe("上次建议采用方案 A，因为成本更低。");
    expect(report.reason).toContain("因为成本更低");
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.next).not.toContain("上次建议");
    expect(report.reply).toBe("");
  } finally {
    await f.close();
  }
});

test("a recalled stance never replaces an independent current result", async () => {
  const f = await fixture({
    focus: "现在选哪个方案？",
    answer: "登录检查已通过。我的建议是采用方案 A，因为成本更低。",
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("登录检查已通过");
    expect(report.progress).not.toMatch(/^上次建议采用方案 A/u);
  } finally {
    await f.close();
  }
});

test("a bold opening view is recalled beside the current fact without changing next", async () => {
  const f = await fixture({
    focus: "离线索引和云端搜索怎么选？",
    answer: "**更倾向保留本地索引，因为断网时也能查到笔记。**\n本地索引离线可用已确认。",
  });
  try {
    const report = await f.call();
    expect(report.progress).toBe("上次的看法：更倾向保留本地索引，因为断网时也能查到笔记。本地索引离线可用已确认。");
    expect(report.progress.length).toBeLessThanOrEqual(80);
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
  } finally {
    await f.close();
  }
});

test("a conclusion-form answer is still recalled as a prior suggestion", async () => {
  const f = await fixture({
    focus: "现在选哪个方案？",
    answer: "结论：采用方案 A。原因是因为成本更低。",
  });
  try {
    const report = await f.call();
    expect(report.progress).toBe("上次建议采用方案 A，因为成本更低。");
    expect(report.progress).not.toContain("上次讨论");
    expect(report.progress).not.toContain("因为因为");
    expect(report.progress.length).toBeLessThanOrEqual(80);
  } finally {
    await f.close();
  }
});

test("hold and review evidence stay ahead of a recalled stance", async () => {
  const f = await fixture({
    focus: "现在能交付这份报表吗？",
    answer: "报表已生成，但报表总额仍待核对。我建议先核对报表总额，因为交付前要有结果。",
  });
  try {
    const report = await f.call();
    expect(report.next).toContain("核对报表总额");
    expect(report.reply).toContain("核对报表总额");
    expect(report.reason).toMatch(/核对|结果/);
  } finally {
    await f.close();
  }
});

test("stance recall requires an exact no-draft Codex turn and a reason", async () => {
  const cases = [
    { sessionKey: "wrong", params: {} },
    { sessionKey: "exact", params: { hasDraft: true } },
  ] as const;
  for (const item of cases) {
    const f = await fixture({
      focus: "现在选哪个方案？",
      answer: "我建议采用方案 A，因为成本更低。",
      hasDraft: item.params.hasDraft,
    });
    try {
      const report = await f.call({ ...item.params, sessionKey: item.sessionKey });
      expect(report.progress).not.toContain("上次建议采用方案 A");
    } finally {
      await f.close();
    }
  }

  const noReason = await fixture({
    focus: "现在选哪个方案？",
    answer: "我建议采用方案 A。",
  });
  try {
    const report = await noReason.call();
    expect(report.progress).not.toContain("上次建议采用方案 A");
  } finally {
    await noReason.close();
  }
});

test("cloud may independently disagree with the recalled view", async () => {
  const f = await fixture({
    focus: "现在选哪个方案？",
    answer: "我建议采用方案 A，因为成本更低。",
    cloud: true,
  });
  try {
    const report = await f.call({ text: "你觉得呢？" });
    expect(f.calls).toHaveLength(1);
    expect(report.answer).toContain("不建议");
    expect(report.next).toBe("先核对成本记录");
    expect(report.nextSource).toBe("cloud");
    expect(f.calls[0]).not.toContain("上次建议采用方案 A");
  } finally {
    await f.close();
  }
});

test("a related peer note does not hide the current turn's reasoned view", async () => {
  const f = await fixture({
    focus: "现在选哪个方案？",
    answer: "我的看法：我倾向方案 A，因为成本更低。",
    peers: ["assistant: 方案 A 还要继续核对成本记录。"],
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("上次建议");
    expect(report.progress).toContain("因为成本更低");
    expect(report.threadNote).toContain("别的对话提到");
  } finally {
    await f.close();
  }
});

test("an overlong opening recall keeps the full fact in progress and puts its label in reason", async () => {
  const f = await fixture({
    focus: "离线索引和云端搜索怎么选？",
    answer: [
      "**更倾向保留本地索引，因为断网时也能查到笔记。**",
      "检查到：离线索引在三种设备上都能打开，三种设备打印预览均可读，断网时的查询速度和稳定性都保持一致，各次打开后的内容也一致。",
    ].join("\n"),
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("各次打开后的内容也一致");
    expect(report.progress).not.toContain("上次的看法");
    expect(report.reason).toBe("上次的看法：更倾向保留本地索引，因为断网时也能查到笔记。");
    expect(report.reply).toBe("");
    expect(report.replyWhy).toBe(report.reason);
  } finally {
    await f.close();
  }
});
