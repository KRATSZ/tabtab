import { expect, test } from "bun:test";
import { recoverVerifiedProgress, shortDecisionEvidence, shortDecisionRecall } from "../src/advisor-short-answer";

const recall = (answer: string) => `上次的回答：“${answer}”`;
const progressRecall = (answer: string) => `上次回答：“${answer}”`;

test("keeps short choice answers with their conditions and attribution", () => {
  const answer = "我同意先用基础版。当前 3 人没有触发条件；稳定超过 5 人，才值得改选专业版。";
  expect(shortDecisionRecall(answer, "现在先用基础版，超过 5 人再考虑专业版。你怎么看？")).toBe(recall(answer));
  expect(shortDecisionRecall(
    "不按原计划了。我改为推荐专业版：团队已连续两个月 8 人并需要权限分组，已经超过 5 人条件。",
    "现在已经连续两个月 8 人，还需要权限分组。还按原计划吗？",
  )).toContain("专业版");
});

test("keeps a condition update without upgrading a recommendation to a decision", () => {
  const answer = "上次建议的 15 分钟条件已经满足，但它不能单独决定。当前仍推荐 Notion，下一步只比较权限细节。";
  const recalled = shortDecisionRecall(answer, "两个产品都满足 15 分钟条件，但权限差异还没比较。现在看上去条件满足了。")
  expect(recalled).toBe(recall(answer));
  expect(recalled).toContain("不能单独决定");
  expect(recalled).toContain("仍推荐");
});

test("keeps a concise decision gap and an explicit no-choice boundary", () => {
  const gap = "现在不能定。缺每周数据量和备份恢复时间；这两项会改变选择。先补这两条证据，再决定。";
  expect(shortDecisionRecall(gap, "报表工具选甲还是乙？我想今天定下来，但还不知道每周数据量、现有数据库是否支持和备份恢复时间。你先帮我判断。")).toBe(recall(gap));
  expect(shortDecisionRecall("现在不能定，缺关键证据。", "方案甲还是方案乙？")).toBe(recall("现在不能定，缺关键证据。"));

  const stop = "缺口是每周数据量、数据库支持和备份恢复时间；我不做选择，也不安排检查。";
  expect(shortDecisionRecall(stop, "只记录缺口，不做选择，也不要给下一步建议。")).toBe(recall(stop));
});

test("accepts a clear tendency without requiring a choice-worded focus", () => {
  const answer = "我更推荐本地索引，因为断网时也能搜索。";
  expect(shortDecisionRecall(answer, "请说明你的看法。")).toBe(recall(answer));
  expect(shortDecisionRecall("本地索引更适合离线使用。", "")).toBe(recall("本地索引更适合离线使用。"));
});

test("does not truncate and enforces the complete display budget", () => {
  const answer = "我暂时更推荐 Notion，资料模板更丰富；15 分钟找到入职页只是建议条件。两者都做到后，再比较权限细节。";
  expect(shortDecisionRecall(answer, "Notion 还是 Outline？")).toBe(recall(answer));
  expect(shortDecisionRecall(`${answer} 还要看迁移成本和长期维护负担以及团队培训成本。`, "Notion 还是 Outline？")).toBe("");
  expect(shortDecisionRecall("我更推荐 A，因为成本更低。".repeat(4), "A 还是 B？")).toBe("");
});

test("rejects facts, unrelated choices, commands, secrets, history and unfinished text", () => {
  const cases: Array<[string, string]> = [
    ["导出已经完成。", "现在进度如何？"],
    ["我更推荐 Notion，因为模板更多。", "要不要换搜索引擎？"],
    ["建议先运行 bun test --no-env-file。", "现在怎么选？"],
    ["我建议使用 token_abcd1234，因为更方便。", "选哪个方案？"],
    ["我更推荐本地方案，因为更稳妥。", "密码 token 该选哪个？"],
    ["昨天建议采用 A，因为成本低。", "A 还是 B？"],
    ["例如可以选择 A，因为更快。", "A 还是 B？"],
    ["我更推荐 A，因为", "A 还是 B？"],
    ["学习模型还没有稳定超过强规则。不过", "学习模型怎么选？"],
    ["user: 选 A。\nassistant: 我推荐 B。", "A 还是 B？"],
    ["{\"answer\":\"我推荐 A\"}", "A 还是 B？"],
  ];
  for (const [answer, focus] of cases) expect(shortDecisionRecall(answer, focus)).toBe("");
});

test("keeps internal wording but rejects a nested quoted or packaged answer", () => {
  const answer = "我更推荐 Notion，‘15 分钟找到入职页’只是建议条件。";
  expect(shortDecisionRecall(answer, "Notion 和 Outline 怎么选？")).toBe(recall(answer));
  expect(shortDecisionRecall("“我更推荐 Notion，因为上手快。”", "Notion 和 Outline 怎么选？")).toBe("");
  expect(shortDecisionRecall("# 结论\n我更推荐 Notion，因为上手快。", "Notion 和 Outline 怎么选？")).toBe("");
});

test("keeps the three blind-read answers as attributed evidence", () => {
  const cases = [
    [
      "离线导出刚试了一次，重连后有两笔订单没回来。现在要不要先暂停上线？",
      "先暂停上线。重连后仍有两笔订单没回来，数据是否完整还没核对；先复现丢失条件并做一次恢复演练，再决定能不能继续。",
    ],
    [
      "试读三场会议后，大家都能找到负责人，但搜索同义词还漏了结果。",
      "三场会议试读都能找到负责人，但同义词搜索还会漏结果。建议先补一组同义词样本，再复测搜索命中率，达到九成再扩大使用。",
    ],
    [
      "导入旧票据时发现日期格式会被改掉，先暂停自动提交，等规则核对清楚。",
      "先别开自动提交。旧票据的日期被改掉，会影响报销凭证；先核对三种日期格式并确认原文保留，再决定是否继续。",
    ],
  ] as const;
  for (const [focus, answer] of cases) {
    expect(shortDecisionEvidence(answer, focus)).toBe(recall(answer));
  }
});

test("keeps evidence variants but never turns a revision or comparison into progress", () => {
  const variant = "先暂停发布。重试后仍有一笔记录缺失，完整性尚未核对；复现断线条件并做恢复演练，再决定是否继续。";
  expect(shortDecisionEvidence(variant, "重试后有记录缺失，是否先暂停发布？")).toBe(recall(variant));
  expect(shortDecisionEvidence(
    "先暂停上线。A 还是 B 还没选定；核对两边条件后再决定。",
    "要不要先暂停上线？",
  )).toBe("");
  expect(shortDecisionEvidence(
    "先暂停使用。Notion 还是 Outline 的权限差异还没比较；核对后再决定。",
    "是否先暂停知识库迁移？",
  )).toBe("");
  expect(shortDecisionEvidence(
    "不按原计划了。我改为推荐专业版：已超过门槛，再决定是否继续。",
    "现在还按原计划吗？",
  )).toBe("");
});

test("requires concrete evidence and preserves the no-action boundary", () => {
  expect(shortDecisionEvidence("建议先停一下，之后再看。", "要不要暂停？")).toBe("");
  expect(shortDecisionEvidence("先暂停，问题仍在；先核对后再决定。", "要不要暂停？")).toBe(
    recall("先暂停，问题仍在；先核对后再决定。"),
  );
  expect(shortDecisionEvidence("卡片内容仍有问题，需核对两侧时间。", "卡片内容出了问题，先核对两侧时间。"))
    .toBe(recall("卡片内容仍有问题，需核对两侧时间。"));
  expect(shortDecisionEvidence("问题仍未解决，但可以继续做下一批；先核对日志再看。", "现在能继续吗？")).toBe("");
  const stop = "先别开自动提交。日期格式仍会被改掉；先核对三种格式并确认原文保留，再决定。";
  expect(shortDecisionEvidence(stop, "只记录问题，不执行提交或检查。")).toBe(recall(stop));
  expect(shortDecisionEvidence(
    "先暂停发布。你反馈的问题仍未解决，先核对日志并复测，再决定是否继续。",
    "我已经反馈问题，但还没修好；要不要先停？",
  )).toContain("问题仍未解决");
});

test("recovers verified evidence when progress is only a generic resolved-and-continue line", () => {
  const answer = "上次的空白页是字体嵌入漏掉了；换成新字体后，家里的喷墨机和店里的激光机各打印两份，页码和汉字都齐了。这个问题已经复现并确认解决，可以继续做下一批。";
  const focus = "之前打印卡总有一页空白，我把字体换了。现在家里的机器和店里的机器都打过两份了，能接着做下一批吗？";
  const progress = "这个问题已经复现并确认解决，可以继续做下一批。";
  expect(recoverVerifiedProgress(answer, focus, progress)).toBe(progressRecall(answer));
  expect(recoverVerifiedProgress(answer, focus, `结果：${progress}`)).toBe(progressRecall(answer));
  expect(recoverVerifiedProgress(`${answer}已留档。`, focus, progress)).toBe("");
});

test("does not recover over a concrete progress line, old evidence, unresolved facts or commands", () => {
  const answer = "换成新字体后，家里的喷墨机和店里的激光机各打印两份，页码和汉字都齐了。这个问题已经确认解决，可以继续做下一批。";
  const focus = "打印卡问题是否已经解决？能否继续做下一批？";
  expect(recoverVerifiedProgress(answer, focus, "空白页由字体未嵌入造成；两种打印机各打印两份，页码和汉字都齐了。")).toBe("");
  expect(recoverVerifiedProgress(answer, focus, "这个问题已经解决，可以继续做下一批。"))
    .toBe(progressRecall(answer));
  expect(recoverVerifiedProgress(answer, focus, "这个问题已经解决，但还有一项未核对，可以继续做下一批。"))
    .toBe("");
  expect(recoverVerifiedProgress(
    "上次已经验证通过，可以继续做下一批；这次没有新的打印结果。",
    focus,
    "这个问题已经解决，可以继续做下一批。",
  )).toBe("");
  expect(recoverVerifiedProgress(
    "打印结果还没通过，但可以继续做下一批；先运行检查。",
    focus,
    "这个问题已经解决，可以继续做下一批。",
  )).toBe("");
});
