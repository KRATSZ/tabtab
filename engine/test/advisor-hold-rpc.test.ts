import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContextAdapter } from "../src/adapters";
import { advise } from "../src/advisor";
import { evidenceHold } from "../src/advisor-hold";
import { readAdvisorTurn } from "../src/advisor-turn";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

type FixtureOptions = {
  draft?: boolean;
  cloud?: boolean;
  peers?: string[];
};

async function fixture(answer: string, focus: string, options: FixtureOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-hold-rpc-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const calls: string[] = [];
  const transcript: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex", text: "fixture transcript", activeThreadId: "thread", threadMatch: "key" as const,
      recentDialogue: `user: ${focus}\nassistant: ${answer}`,
      advisorLastAssistant: answer,
      ...(options.peers?.length ? { peerDialogues: options.peers } : {}),
    }),
  };
  const fetcher = async (_url: URL, init: RequestInit) => {
    calls.push(String(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      answer: "新证据可以继续讨论，但不直接改判。",
      next: "直接继续投入开发",
      reason: "模型认为当前条件已经足够",
      basis: "当前对话",
      reply: "直接继续投入开发",
      replyWhy: "模型判断已经足够",
    }) } }] });
  };
  const cloud = options.cloud ? { API_KEY: "fixture-key", BASE_URL: "https://fixture.invalid/v1", MODEL: "fixture" } : {};
  const store = new MainlineStore(join(dir, "mainline.json"));
  const compute = new Precompute([transcript], cloud, 0, 0, fetcher as typeof fetch);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async (params: Record<string, unknown> = {}) => {
    const response = await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "advisor.read",
      params: { repoPath: repo, appBundle: "com.openai.codex", sessionKey: "exact", ...params } }));
    const envelope = JSON.parse(response!);
    expect(envelope.error).toBeUndefined();
    return envelope.result;
  };
  return {
    dir, repo, store, calls, call,
    async close() { compute.close(); await rm(dir, { recursive: true, force: true }); },
  };
}

test.each([
  ["H06", "千分位检查已完成，但只有小范围结果可用，仍未复测其他范围。", "要不要上线？"],
  ["C05", "比较结果还缺同题，单次结果不能直接比较。", "哪个方案更好？"],
  ["H10", "当前付费意愿尚未验证。", "要不要继续投入开发？"],
])("advisor.read uses a local evidence hold for %s only when no suitable advice exists", async (_profile, answer, focus) => {
  const f = await fixture(answer, focus);
  try {
    const parsed = readAdvisorTurn(answer, focus);
    const expected = evidenceHold(parsed.progress, focus);
    expect(expected).toBeDefined();
    const before = f.store.project(f.repo);
    const report = await f.call();
    expect(report.next).toBe(expected!.next);
    expect(report.reason).toBe(expected!.reason);
    expect(report.reply).toBe(expected!.reply);
    expect(report.replyWhy).toBe(expected!.replyWhy);
    expect(report.next).not.toBe("现在还不好判断，先不急着往下做。");
    expect(f.store.project(f.repo)).toEqual(before);
  } finally {
    await f.close();
  }
});

test("advisor.read keeps a useful local proposal instead of replacing it with a hold", async () => {
  const answer = "当前付费意愿尚未验证。我的建议：先核对付费回执。";
  const focus = "要不要继续投入开发？";
  const f = await fixture(answer, focus);
  try {
    const report = await f.call();
    expect(report.next).toContain("核对付费回执");
    expect(report.next).not.toBe(evidenceHold(readAdvisorTurn(answer, focus).progress, focus)?.next);
  } finally {
    await f.close();
  }
});

test.each([
  "授权已经完成，下一步呢？",
  "等待时间多少？",
])("advisor.read does not treat a permission or wait question as a stop control: %s", async focus => {
  const answer = "当前付费意愿尚未验证。";
  const f = await fixture(answer, focus);
  try {
    const report = await f.call();
    expect(report.reason).not.toBe("按你说的，先不动。");
    expect(report.reply).not.toBe("先别急着开发，先看看有没有真实的付费或续费意愿。");
  } finally {
    await f.close();
  }
});

test("advisor.read keeps a concrete limited-evidence action ahead of a hold", async () => {
  const answer = "只有一次结果可用，其他范围尚未复测。";
  const focus = "这份结果能上线吗？";
  const f = await fixture(answer, focus);
  try {
    const report = await f.call();
    expect(report.next).toBe("先核对其他范围有没有现成证据");
    expect(report.next).not.toBe(evidenceHold(readAdvisorTurn(answer, focus).progress, focus)?.next);
    expect(report.reply).toContain("其他范围有没有现成证据");
  } finally {
    await f.close();
  }
});

test.each([
  ["draft", { hasDraft: true }],
  ["user control in a later sentence", {}],
  ["peer signal", { peers: ["user: 付费意愿\nassistant: 付费意愿仍然失败。"] }],
])("advisor.read does not create a hold for %s", async (label, params) => {
  const answer = "当前付费意愿尚未验证。";
  const focus = label === "user control in a later sentence"
    ? "要不要继续投入开发？只讨论，不执行。" : "要不要继续投入开发？";
  const f = await fixture(answer, focus, label === "peer signal" ? params : {});
  try {
    const expected = label === "user control in a later sentence"
      ? evidenceHold(readAdvisorTurn(answer, "要不要继续投入开发？").progress, "要不要继续投入开发？")
      : evidenceHold(readAdvisorTurn(answer, focus).progress, focus);
    const report = await f.call(params);
    expect(expected).toBeDefined();
    expect(report.next).not.toBe(expected!.next);
    if (label === "user control in a later sentence") expect(report.reply).toBe("");
  } finally {
    await f.close();
  }
});

test("cloud follow-up can discuss new evidence but cannot overwrite the local hold", async () => {
  const answer = "当前付费意愿尚未验证。";
  const focus = "要不要继续投入开发？";
  const f = await fixture(answer, focus, { cloud: true });
  try {
    const expected = evidenceHold(readAdvisorTurn(answer, focus).progress, focus)!;
    const report = await f.call({ text: "我刚拿到新的真实付费证据，你怎么看？" });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toContain("新的真实付费证据");
    expect(report.analyzed).toBe(true);
    expect(report.answer).toContain("新证据");
    expect(report.next).toBe(expected.next);
    expect(report.reason).toBe(expected.reason);
    expect(report.reply).toBe(expected.reply);
    expect(report.replyWhy).toBe(expected.replyWhy);
    expect(report.next).not.toBe("直接继续投入开发");
    expect(report.reply).not.toBe("直接继续投入开发");
  } finally {
    await f.close();
  }
});
