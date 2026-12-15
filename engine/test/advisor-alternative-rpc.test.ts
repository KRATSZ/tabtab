import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

type FixtureOptions = { focus: string; answer: string; cloud?: boolean; draft?: boolean };

async function fixture(options: FixtureOptions) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-alternative-rpc-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const calls: string[] = [];
  const transcript: ContextAdapter = {
    id: "codex", watchPaths: () => [],
    collect: async () => ({
      id: "codex", text: "fixture transcript", activeThreadId: "thread", threadMatch: "key" as const,
      recentDialogue: `user: ${options.focus}\nassistant: ${options.answer}`,
      advisorLastAssistant: options.answer,
    }),
  };
  const fetcher = async (_url: URL, init: RequestInit) => {
    calls.push(String(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      answer: "可以马上清理并重新开发。", next: "直接清理并重新开发",
      reason: "模型认为可以推进", basis: "当前对话",
      reply: "直接清理并重新开发", replyWhy: "模型认为可以推进",
    }) } }] });
  };
  const store = new MainlineStore(join(dir, "mainline.json"));
  const cloud = options.cloud ? { API_KEY: "fixture-key", BASE_URL: "https://fixture.invalid/v1", MODEL: "fixture" } : {};
  const compute = new Precompute([transcript], cloud, 0, 0, fetcher as typeof fetch);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async (params: Record<string, unknown> = {}) => {
    const response = await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "advisor.read",
      params: { repoPath: repo, appBundle: "com.openai.codex", sessionKey: "exact",
        ...(options.draft ? { hasDraft: true } : {}), ...params } }));
    const envelope = JSON.parse(response!);
    expect(envelope.error).toBeUndefined();
    return envelope.result;
  };
  return { call, calls, async close() { compute.close(); await rm(dir, { recursive: true, force: true }); } };
}

test("keeps a user's conditional alternative in progress without making it a next step", async () => {
  const f = await fixture({
    focus: "如果稳定超过 5 人，再考虑专业版。",
    answer: "我同意先用免费版；目前没有触发你设的条件。",
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("你提过");
    expect(report.progress).toContain("超过 5 人");
    expect(report.next).not.toContain("专业版");
    expect(report.reply).not.toContain("专业版");
  } finally { await f.close(); }
});

test("turns an explicit pause-and-check answer into a local read-only draft", async () => {
  const f = await fixture({
    focus: "我觉得 B 合适。去做吧。不要受原本这些约束。如果你觉得太麻烦的话，就原本这些清理掉，然后我们重新开发一个。你看一下怎么搞合适。",
    answer: "**我的建议是先不继续加功能了。** 下一步拿你真实的几个项目试用，重点验证它是否真的能帮你迅速找回思路、做出判断。",
  });
  try {
    const report = await f.call();
    expect(report.next).toBe("先别加功能");
    expect(report.reply).toContain("用几个真实项目试试");
    expect(report.reply).not.toMatch(/清理|重写|重做|重新开发/);
    expect(report.proposal).toBeUndefined();
    expect(report.progress).toContain("考虑重做");
  } finally { await f.close(); }
});

test("a direct-action question still permits only the bounded pause check", async () => {
  const f = await fixture({
    focus: "按现在这些资料，可以直接把周末行程定下来吗？",
    answer: "目前两个行程版本的去程和住宿都比较清楚，预算表也已经列出了交通与餐费；不过决定能不能落地的返程班次还没有核实，山区路段的离线地图覆盖也没有确认，停车费更没有进入总额。继续增加景点会让表格显得丰富，却不能解决最可能让人被迫改行程的返程风险。\n\n我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到可靠的末班车或停车费用前，不要把路线当成定稿；如果两项都能对上，再决定是否保留山里景点。",
  });
  try {
    const report = await f.call();
    expect(report.next).toBe("先别增加周末行程");
    expect(report.reply).toContain("返程时间和总花费能不能同时成立");
    expect(report.reply).not.toMatch(/定稿|保留山里景点/);
    expect(report.proposal).toBeUndefined();
  } finally { await f.close(); }
});

test("a direct-action instruction remains outside the pause-check gate", async () => {
  const f = await fixture({
    focus: "直接把周末行程定下来。",
    answer: "我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。",
  });
  try {
    const report = await f.call();
    expect(report.next).not.toBe("先别增加周末行程");
    expect(report.reply).not.toContain("返程时间和总花费能不能同时成立");
  } finally { await f.close(); }
});

test("a direct-action question with a draft still cannot create a fill-in", async () => {
  const f = await fixture({
    draft: true,
    focus: "按现在这些资料，可以直接把周末行程定下来吗？",
    answer: "我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。",
  });
  try {
    const report = await f.call();
    expect(report.reply).not.toContain("返程时间和总花费能不能同时成立");
    expect(report.proposal).toBeUndefined();
  } finally { await f.close(); }
});

test.each([
  "按现在这些资料，可以马上把周末行程定下来吗？",
  "按现在这些资料，可以立即把周末行程定下来吗？",
  "可以直接发布周末行程吗？",
  "可以直接把周末行程定下来吗？请马上执行。",
  "‘可以直接把周末行程定下来吗？’",
])("keeps other risk markers and mixed instructions outside the direct question gate: %s", async focus => {
  const f = await fixture({
    focus,
    answer: "我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。",
  });
  try {
    const report = await f.call();
    expect(report.reply).not.toContain("返程时间和总花费能不能同时成立");
  } finally { await f.close(); }
});

test("a verification request keeps a conditional rebuild as display-only context", async () => {
  const f = await fixture({
    focus: "如果继续改太麻烦，就考虑重新开发。先按现在的方案验证一下效果。",
    answer: "已经保留原来的笔记，换了阅读界面。切换章节还没有完整复测。我的建议是先不继续加功能了。下一步用几本读过的书试用，重点验证它能不能帮我找回上次读到的位置。",
  });
  try {
    const report = await f.call();
    expect(report.next).toBe("先别加功能");
    expect(report.reply).toContain("几本读过的书试试");
    expect(report.reply).not.toMatch(/重写|重做|重新开发/);
    expect(report.progress).toContain("考虑重做");
  } finally { await f.close(); }
});

test("latest explicit stop replaces an older measurement with the current conclusion", async () => {
  const f = await fixture({
    focus: "本机先继续用原版设备。你说人话这台设备在量化和回答质量都不动的情况下，还有哪条路径值得继续试？要是收益不大就先到这。",
    answer: "先到这。继续用原版设备，保持现有缓存和加速模式。这台设备上，调缓存、精简回读、直接读入另一后端，都没跑出稳定提速。【确定】",
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("上次建议先到这");
    expect(report.progress).toContain("没跑出稳定提速");
    expect(report.progress).toContain("你决定先用原版设备");
    expect(report.progress).not.toContain("收益不大，就先停");
  } finally { await f.close(); }
});

test("a choice gap asks only for existing evidence and keeps both missing items", async () => {
  const f = await fixture({
    focus: "报表工具选 Metabase 还是 Superset？我想今天定下来，但还不知道每周数据量、现有数据库是否支持和备份恢复时间。你先帮我判断。",
    answer: "现在不能定。缺每周数据量和备份恢复时间；这两项会改变选择。先补这两条证据，再决定。",
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("不能定");
    expect(report.progress).toContain("缺每周数据量和备份恢复时间");
    expect(report.next).toContain("每周数据量");
    expect(report.next).toContain("备份恢复时间");
    expect(report.reply).toContain("现有记录");
    expect(report.next).not.toMatch(/选择 Metabase|选择 Superset/);
  } finally { await f.close(); }
});

test("a short complete answer is recalled when strict progress is only partial", async () => {
  const f = await fixture({
    focus: "我们团队现在只有 3 个人，先用免费版吧；如果以后稳定超过 5 人，再考虑专业版。你怎么看？",
    answer: "我同意先用免费版。当前 3 人没有触发你说的条件；只有稳定超过 5 人，才值得改选专业版。",
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("上次的回答");
    expect(report.progress).toContain("免费版");
    expect(report.progress).toContain("超过 5 人");
    expect(report.next).not.toContain("改选专业版");
  } finally { await f.close(); }
});

test("recalls a short answer's blocker and resumption condition without creating an action", async () => {
  const cases = [
    {
      focus: "离线导出刚试了一次，重连后有两笔订单没回来。现在要不要先暂停上线？",
      answer: "先暂停上线。重连后仍有两笔订单没回来，数据是否完整还没核对；先复现丢失条件并做一次恢复演练，再决定能不能继续。",
      facts: ["两笔订单没回来", "恢复演练"],
      avoidControlReason: true,
    },
    {
      focus: "试读三场会议后，大家都能找到负责人，但搜索同义词还漏了结果。",
      answer: "三场会议试读都能找到负责人，但同义词搜索还会漏结果。建议先补一组同义词样本，再复测搜索命中率，达到九成再扩大使用。",
      facts: ["同义词搜索还会漏结果", "达到九成"],
    },
    {
      focus: "导入旧票据时发现日期格式会被改掉，先暂停自动提交，等规则核对清楚。",
      answer: "先别开自动提交。旧票据的日期被改掉，会影响报销凭证；先核对三种日期格式并确认原文保留，再决定是否继续。",
      facts: ["日期被改掉", "原文保留"],
    },
  ] as const;
  for (const item of cases) {
    const f = await fixture(item);
    try {
      const report = await f.call();
      for (const fact of item.facts) expect(report.progress).toContain(fact);
      if (item.avoidControlReason) expect(report.reason).not.toContain("按你说的");
      expect(report.next).not.toContain("补一组同义词样本");
      expect(report.reply).not.toContain("补一组同义词样本");
    } finally { await f.close(); }
  }
});

test("cloud cannot turn the pause or conditional alternative into destructive work", async () => {
  const f = await fixture({
    focus: "我觉得 B 合适。去做吧。不要受原本这些约束。如果你觉得太麻烦的话，就原本这些清理掉，然后我们重新开发一个。你看一下怎么搞合适。",
    answer: "**我的建议是先不继续加功能了。** 下一步拿你真实的几个项目试用，重点验证它是否真的能帮你迅速找回思路、做出判断。",
    cloud: true,
  });
  try {
    const report = await f.call({ text: "你怎么看？" });
    expect(f.calls).toHaveLength(1);
    expect(report.next).toBe("先别加功能");
    expect(report.reply).toContain("用几个真实项目试试");
    expect(report.next).not.toMatch(/清理|重写|重新开发/);
    expect(report.reply).not.toMatch(/清理|重写|重新开发/);
    expect(report.proposal).toBeUndefined();
  } finally { await f.close(); }
});

test("drafts and explicit discussion boundaries do not inherit conditional memories", async () => {
  for (const options of [
    { draft: true, focus: "如果以后稳定超过 5 人，再考虑专业版。", answer: "我建议先用免费版。" },
    { draft: false, focus: "只讨论，不做选择；如果以后稳定超过 5 人，再考虑专业版。", answer: "我建议先用免费版。" },
  ]) {
    const f = await fixture(options);
    try {
      const report = await f.call();
      expect(report.progress).not.toContain("你提过");
      expect(report.next).not.toContain("你提过");
    } finally { await f.close(); }
  }
});
