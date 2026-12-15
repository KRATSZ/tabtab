import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContextAdapter } from "../src/adapters";
import { evidenceHold } from "../src/advisor-hold";
import { reviewDecision } from "../src/advisor-review";
import { readAdvisorTurn } from "../src/advisor-turn";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

type FixtureOptions = {
  hasDraft?: boolean;
  cloud?: boolean;
  cloudNext?: string;
  cloudReply?: string;
};

async function fixture(focus: string, answer: string, options: FixtureOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-review-rpc-"));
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
      recentDialogue: `user: ${focus}\nassistant: ${answer}`,
      advisorLastAssistant: answer,
    }),
  };
  const fetcher = async (_url: URL, init: RequestInit) => {
    calls.push(String(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      answer: "云端只作讨论，不改变本地判断。",
      next: options.cloudNext ?? "直接继续发布",
      reason: "云端没有本地验收条件",
      basis: "当前对话",
      reply: options.cloudReply ?? "直接继续发布",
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

test("advisor.read turns a current delivery question and bounded result into one local review step", async () => {
  const focus = "现在能交付这份报表吗？";
  const answer = "报表已生成，但报表总额仍待核对。";
  const f = await fixture(focus, answer);
  try {
    const expected = reviewDecision(readAdvisorTurn(answer, focus).progress, focus);
    expect(expected).toBeDefined();
    const report = await f.call();
    expect(report.next).toBe(expected!.next);
    expect(report.reason).toBe(expected!.reason);
    expect(report.reply).toBe(expected!.reply);
    expect(report.replyWhy).toBe(expected!.replyWhy);
    expect(report.nextSource).toBe("local");
    expect(report.replySource).toBe("local");
  } finally {
    await f.close();
  }
});

test("advisor.read preserves a concrete local proposal instead of running review fallback", async () => {
  const focus = "现在能交付这份报表吗？";
  const answer = "报表已生成，但报表总额仍待核对。建议先核对报表总额。";
  const f = await fixture(focus, answer);
  try {
    const report = await f.call();
    expect(report.next).toMatch(/核对报表总额/);
    expect(report.next).not.toBe("现在还不好判断，先不急着往下做。");
  } finally {
    await f.close();
  }
});

test("advisor.read keeps an evidence hold ahead of review fallback", async () => {
  const focus = "现在能交付这份报表吗？";
  const answer = "报表已生成，但只有小范围结果可用，仍未复测其他范围。";
  const f = await fixture(focus, answer);
  try {
    const expected = evidenceHold(readAdvisorTurn(answer, focus).progress, focus);
    expect(expected).toBeDefined();
    const report = await f.call();
    expect(report.next).toBe(expected!.next);
    expect(report.reason).toBe(expected!.reason);
    expect(report.reply).toBe(expected!.reply);
    expect(report.replyWhy).toBe(expected!.replyWhy);
  } finally {
    await f.close();
  }
});

test("advisor.read does not use review while a draft or user-only discussion boundary is present", async () => {
  const focus = "现在能交付这份报表吗？";
  const answer = "报表已生成，但报表总额仍待核对。";
  for (const [label, options, currentFocus] of [
    ["draft", { hasDraft: true }, focus],
    ["user-control", {}, focus + "只讨论，不执行。"],
  ] as const) {
    const f = await fixture(currentFocus, answer, options);
    try {
      const report = await f.call(options);
      expect(report.next, label).toBe("现在还不好判断，先不急着往下做。");
      if (label === "user-control") expect(report.reply, label).toBe("");
    } finally {
      await f.close();
    }
  }
});

test("advisor.read keeps the local review pair when cloud discussion is requested", async () => {
  const focus = "现在能交付这份报表吗？";
  const answer = "报表已生成，但报表总额仍待核对。";
  const f = await fixture(focus, answer, { cloud: true });
  try {
    const report = await f.call({ text: "你怎么看？" });
    expect(f.calls).toHaveLength(1);
    expect(report.answer).toContain("云端只作讨论");
    expect(report.next).not.toBe("直接继续发布");
    expect(report.reply).not.toBe("直接继续发布");
  } finally {
    await f.close();
  }
});

test.each([
  ["先实测拒答差异", "请先实测拒答差异，记录结果。"],
  ["立即发布", "请立即发布。"],
  ["先不选择，马上实测", "先不选择，马上实测。"],
  ["不发布，先部署", "不发布，先部署。"],
  ["暂停发布", "不发布，先部署。"],
])("advisor.read does not let cloud action bypass a compare-only boundary: %s", async (cloudNext, cloudReply) => {
  const focus = "仅比较方案 A 和方案 B，不选择。";
  const answer = "方案 A 和方案 B 都有短题结果，但两边还没有用同一组题做质量对照，拒答差异也没有实测。";
  const f = await fixture(focus, answer, { cloud: true, cloudNext, cloudReply });
  try {
    const report = await f.call({ text: "请给个判断？" });
    expect(f.calls).toHaveLength(1);
    expect(report.answer).toContain("云端只作讨论");
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
    expect(report.nextSource).toBe("local");
    expect(report.replySource).toBe("local");
    expect(report.next).not.toBe(cloudNext);
    expect(report.reply).not.toBe(cloudReply);
  } finally {
    await f.close();
  }
});

test("advisor.read does not turn an explicit compare-only boundary into a new action", async () => {
  const focus = "仅比较方案 A 和方案 B，不选择。";
  const answer = "方案 A 和方案 B 都有短题结果，但两边还没有用同一组题做质量对照，拒答差异也没有实测。";
  const f = await fixture(focus, answer);
  try {
    const report = await f.call();
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
  } finally {
    await f.close();
  }
});

test.each([
  "只比较方案 A 和方案 B，不做决定。",
  "只对比方案 A 和方案 B，不选。",
  "仅作比较，先不选。",
])("advisor.read protects the compare-only boundary: %s", async focus => {
  const answer = "方案 A 和方案 B 都有短题结果，但两边还没有用同一组题做质量对照，拒答差异也没有实测。";
  const f = await fixture(focus, answer);
  try {
    const report = await f.call();
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
  } finally {
    await f.close();
  }
});

test("advisor.read names the measured object without carrying a connective 也", async () => {
  const focus = "现在进度如何？";
  const answer = "方案 A 和方案 B 都有短题结果，但两边还没有用同一组题做质量对照，拒答差异也没有实测。";
  const f = await fixture(focus, answer);
  try {
    const report = await f.call();
    expect(report.next).toBe("先实测拒答差异");
    expect(report.next).not.toContain("拒答差异也");
  } finally {
    await f.close();
  }
});

test("advisor.read does not treat a contrastive 不选择A，选B phrase as a stop boundary", async () => {
  const focus = "不选择方案 A，选方案 B。";
  const answer = "方案 A 和方案 B 都有短题结果，但两边还没有用同一组题做质量对照，拒答差异也没有实测。";
  const f = await fixture(focus, answer);
  try {
    const report = await f.call();
    expect(report.next).toBe("先实测拒答差异");
  } finally {
    await f.close();
  }
});
