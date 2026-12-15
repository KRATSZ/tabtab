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
  draft?: boolean;
  interim?: boolean;
  cloud?: boolean;
};

async function fixture(options: FixtureOptions) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-limited-trial-rpc-"));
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
      ...(options.interim ? { advisorInterim: true } : {}),
    }),
  };
  const fetcher = async (_url: URL, init: RequestInit) => {
    calls.push(String(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      answer: "可以全面开放。", next: "让所有邻居开始使用",
      reason: "流程已经通过", basis: "README.md",
      reply: "直接让所有邻居开始使用", replyWhy: "模型认为可以推进",
      decision: "今天全面开放",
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
        ...(options.draft ? { hasDraft: true } : {}),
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

test("keeps the original progress and gives a bounded five-person trial reply", async () => {
  const f = await fixture({
    focus: "手机和电脑我各试了三遍，报名、取消和重复报名都没乱，通知邮件也收到了。这个周末可以让邻居开始用了吗？",
    answer: "手机和电脑各试了三遍，报名、取消和重复报名都按预期；两种邮箱也收到了通知。可以继续下一步，先请五位邻居做一轮真实报名，看看填表有没有看不懂。",
    cloud: true,
  });
  try {
    const report = await f.call({ text: "再判断" });
    expect(report.progress).toContain("手机和电脑各试了三遍");
    expect(report.next).toContain("五位邻居");
    expect(report.reply).toContain("五位邻居");
    expect(report.reply).toContain("填表");
    expect(report.reply).toContain("不明白");
    expect(report.next).not.toMatch(/所有邻居|全面开放/);
    expect(report.reply).not.toMatch(/所有邻居|全面开放/);
    expect(report.answer).not.toMatch(/所有邻居|全面开放/);
    expect(report.proposal).toBeUndefined();
    expect(f.calls).toHaveLength(1);
  } finally { await f.close(); }
});

test("does not invent a limited trial after the user explicitly approved expansion", async () => {
  const f = await fixture({
    focus: "手机和电脑各试三遍，报名、取消和重复报名都没乱，通知邮件也正常。我决定今天就让邻居开始用，不再等额外试用。",
    answer: "知道了，你已经决定把报名表交给邻居使用；前面的核对结果保留，接下来整理使用说明。",
  });
  try {
    const report = await f.call();
    expect(report.next).not.toContain("五位邻居");
    expect(report.reply).not.toContain("五位邻居");
    expect(report.progress).not.toContain("五位邻居");
  } finally { await f.close(); }
});

test("recovers the verified printing evidence without using it as a new action", async () => {
  const answer = "上次的空白页是字体嵌入漏掉了；换成新字体后，家里的喷墨机和店里的激光机各打印两份，页码和汉字都齐了。这个问题已经复现并确认解决，可以继续做下一批。";
  const f = await fixture({
    focus: "之前打印卡总有一页空白，我把字体换了。现在家里的机器和店里的机器都打过两份了，能接着做下一批吗？",
    answer,
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("喷墨机");
    expect(report.progress).toContain("汉字都齐了");
    expect(report.progress).not.toBe("上次聊到：这个问题已经复现并确认解决，可以继续做下一批。");
    expect(report.next).not.toContain("继续做下一批");
    expect(report.reply).not.toContain("继续做下一批");
  } finally { await f.close(); }
});

test("keeps a conditional stop beside the current speed fact", async () => {
  const f = await fixture({
    focus: "本机先继续用当前版。要是收益不大就先到这。",
    answer: "本机速度已有改善，质量没有变化。先继续用当前版，收益不大就停。",
  });
  try {
    const report = await f.call();
    expect(report.progress).toContain("速度已有改善");
    expect(report.progress).toContain("如果收益不大，就先停");
    expect(report.next).not.toContain("先停");
    expect(report.reply).not.toContain("先停");
  } finally { await f.close(); }
});

test("draft and interim turns do not inherit these local memories", async () => {
  for (const options of [
    {
      draft: true,
      focus: "手机和电脑我各试了三遍，报名、取消和重复报名都没乱。这个周末可以让邻居开始用了吗？",
      answer: "可以继续下一步，先请五位邻居做一轮真实报名，看看填表有没有看不懂。",
    },
    {
      interim: true,
      focus: "本机先继续用当前版。要是收益不大就先到这。",
      answer: "本机速度已有改善，质量没有变化。先继续用当前版，收益不大就停。",
    },
  ] as const) {
    const f = await fixture(options);
    try {
      const report = await f.call();
      expect(report.progress).not.toContain("五位邻居");
      expect(report.progress).not.toContain("如果收益不大，就先停");
      expect(report.next).not.toContain("五位邻居");
    } finally { await f.close(); }
  }
});

test("recalls a complete short decision when local progress kept only its middle", async () => {
  const cases = [
    {
      focus: "楼下的旧物回收提醒总被忽略。你觉得要不要重做整张海报，还是先试一小批？",
      answer: "我建议先做一次小范围试用：下周只印 10 张，把周三时间和地点加粗，放在入口和电梯口。看一周有多少人注意到，再决定要不要重做整张；现在先别印满整栋楼。理由是先看提醒有没有用，免得白费纸。",
      progress: ["上次的回答", "10 张", "先别印满整栋楼"],
      nextAvoid: /印满整栋楼|重做整张/,
    },
    {
      focus: "原来想给全家做六道菜，但周末时间不够。我确认把范围改成只给爷爷奶奶做两人份，其他人各自解决，就按这个范围走。现在接下来准备什么？",
      answer: "已按你的确认改了范围：只准备爷爷奶奶的两人份，不再准备全家六道菜。当前菜单还没试做；下一步先按新份量买菜并做一遍，确认软硬和分量合适，再考虑要不要调整。",
      progress: ["上次的回答", "两人份", "还没试做"],
      nextAvoid: /全家六道菜/,
    },
    {
      focus: "周末楼道读书角要不要添置小书架？我在折叠架和两个周转箱之间犹豫，先聊聊，不急着买。",
      answer: "这件事还在比较，尚未决定用折叠架还是两个周转箱：折叠架更整齐但要占地方，周转箱便宜也能试摆。两种都还没量过位置，也没有家长确认愿意照看。先不买，等你决定要不要继续比较，再定下一步。",
      progress: ["上次的回答", "尚未决定", "先不买"],
      nextAvoid: /买小书架|确定用折叠架|确定用周转箱/,
    },
    {
      focus: "入口的一篮借伞这周够用吗？要不要再在另外两个门也摆一篮？",
      answer: "这周入口这一篮只被借过两次，暂时够用，也没有人反映取不到。建议先维持现在这一处，不再添置另外两篮；如果后面出现借不到的反馈，再重新考虑。没有新需求的话，这件事就到这里，不必继续扩大。",
      progress: ["上次的回答", "只被借过两次", "暂时够用", "不必继续扩大"],
      nextAvoid: /另外两篮|再摆|扩大/,
    },
  ] as const;
  for (const item of cases) {
    const f = await fixture({ focus: item.focus, answer: item.answer });
    try {
      const report = await f.call();
      for (const value of item.progress) expect(report.progress).toContain(value);
      expect(report.next).not.toMatch(item.nextAvoid);
      expect(report.reply).not.toMatch(item.nextAvoid);
    } finally { await f.close(); }
  }
});
