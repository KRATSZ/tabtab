import { expect, test } from "bun:test";
import { localPortfolioHint } from "../src/advisor-local-memory";
import type { PortfolioEvidence } from "../src/portfolio";

const evidence = (id: string, excerpt: string, kind: PortfolioEvidence["kind"], source = "旧项目 · 2026-12-14"): PortfolioEvidence => ({
  id, source, excerpt, kind,
});

test("extracts a primary outcome and secondary metric from a goal without project-specific wording", () => {
  const hint = localPortfolioHint([
    evidence("P1", "本项目目标是让离线索引在断网时找对文件，不追求响应速度。", "goal"),
  ], "离线索引响应速度值得继续优化吗？", "上次还没有决定是否继续。");
  expect(hint?.next).toBe("先验证「离线索引在断网时找对文件」，再决定是否继续。");
  expect(hint?.reply).toBe(hint?.next);
  expect(hint?.basis).toContain("P1");
});

test("uses the explicit secondary noun even when its domain is new", () => {
  const hint = localPortfolioHint([
    evidence("P1", "核心目标是让设备能稳定完成装配，不重要的是外观细节。", "goal"),
  ], "设备装配的外观细节还要继续优化吗？", "上次还没有决定是否继续。");
  expect(hint?.next).toBe("先验证「设备能稳定完成装配」，再决定是否继续。");
  expect(hint?.threadNote).toContain("外观细节");
});

test("does not turn an unrelated goal into an action", () => {
  const hint = localPortfolioHint([
    evidence("P1", "项目目标是让实验结果可复现，不追求响应速度。", "goal"),
  ], "支付页面的响应速度值得继续优化吗？", "上次还没有决定是否继续。");
  expect(hint?.next).toBeUndefined();
  expect(hint).toBeUndefined();
});

test("a weak first card does not hide a later goal with a concrete outcome", () => {
  const hint = localPortfolioHint([
    evidence("P1", "已有一些记录，可以参考。", "opportunity"),
    evidence("P2", "长期目标是让离线索引在断网时找对文件，不追求响应速度。", "goal"),
  ], "离线索引响应速度值得继续优化吗？", "上次还没有决定是否继续。");
  expect(hint?.basis).toContain("P2");
  expect(hint?.next).toContain("找对文件");
});

test("an unrelated explicit goal does not hide a later matching goal", () => {
  const hint = localPortfolioHint([
    evidence("P1", "目标是让系统稳定运行，不追求界面外观。", "goal"),
    evidence("P2", "目标是让离线索引在断网时找对文件，不追求响应速度。", "goal"),
  ], "离线索引响应速度值得继续优化吗？", "上次还没有决定是否继续。");
  expect(hint?.basis).toContain("P2");
  expect(hint?.next).toContain("找对文件");
});

test("withdrawal names the invalid object and cause without stopping the whole direction", () => {
  const hint = localPortfolioHint([
    evidence("P1", "测试样例的标注有误，我决定不再用这批记录。", "decision"),
  ], "还要继续用这份样例评估吗？", "上次还没有决定是否继续。");
  expect(hint?.next).toBe("「测试样例」标注有误，先别拿它当评分标准。");
  expect(hint?.reason).toContain("不等于整个方向失效");
  expect(hint?.reply).toBeUndefined();
});

test("withdrawal preserves a concrete unusable batch and its reason", () => {
  const hint = localPortfolioHint([
    evidence("P1", "这批测量记录不可用，我决定不再拿它做比较。", "decision"),
  ], "还要继续做这个方向的比较吗？", "上次还没有决定是否继续。");
  expect(hint?.next).toContain("这批测量记录");
  expect(hint?.next).toContain("不可用");
  expect(hint?.reply).toBeUndefined();
});

test("matches synonymous secondary factors only when the same outcome is shared", () => {
  const hint = localPortfolioHint([
    evidence("P1", "核心目标是让报告结果可核验，外观等次要因素不在验收标准。", "goal"),
  ], "报告的配色和样式还要继续打磨吗？", "上次还没有决定是否继续。");
  expect(hint?.next).toBe("先验证「报告结果可核验」，再决定是否继续。");
  expect(hint?.reason).toContain("外观");
});

test("does not repeat the purpose marker in a source note", () => {
  const hint = localPortfolioHint([
    evidence("P1", "初衷是让报告结果可核验，外观等次要因素不在验收标准。", "goal"),
  ], "报告的配色和样式还要继续打磨吗？", "上次还没有决定是否继续。");
  expect(hint?.threadNote).toContain("相关初衷：让报告结果可核验");
  expect(hint?.threadNote).not.toContain("相关初衷：初衷是");
});

test("does not repeat a leading verification verb from the remembered goal", () => {
  const hint = localPortfolioHint([
    evidence("P1", "长期目标是验证系统能否稳定处理真实输入，不追求界面样式。", "goal"),
  ], "系统的颜色和样式还要继续优化吗？", "上次还没有决定是否继续。");
  expect(hint?.next ?? "").not.toContain("验证「验证");
});

test("uses the existing evaluation standard before adding another suite", () => {
  const hint = localPortfolioHint([
    evidence("P1", "已有会议纪要的纠错样例、标签和人工评分，后续可以复用。", "opportunity"),
  ], "还要单独另做一套纠错评测吗？", "上次还没有决定是否继续。");
  expect(hint?.next).toContain("会议纪要的纠错样例");
  expect(hint?.next).toContain("人工打分");
  expect(hint?.next).toContain("缺什么再补");
  expect(hint?.next).not.toContain("先用已有的已有");
  expect(hint?.next).not.toContain("没稳定提升");
});

test("shortens a compound reusable-material prefix", () => {
  const hint = localPortfolioHint([
    evidence("P1", "已经整理出可复用的带标签匿名样本，后续可以复用。", "opportunity"),
  ], "还要单独另做一套带标签匿名样本评测吗？", "上次还没有决定是否继续。");
  expect(hint?.next).toBe("先用带标签匿名样本按原来的标注标准跑一轮，缺什么再补。");
  expect(hint?.next).not.toContain("已有的已经整理出");
});

test("keeps a structured invalid-batch reason bounded to that batch", () => {
  const hint = localPortfolioHint([
    evidence("P1", "我们决定不再使用这一批测量记录：因标注变化而作废；这只影响这批材料，不能否定项目。", "decision"),
  ], "还要继续用这一批测量记录吗？", "上次还没有决定是否继续。");
  expect(hint?.next).toContain("这一批测量记录");
  expect(hint?.next).toContain("因标注变化而作废");
  expect(hint?.reason).toContain("不等于整个方向失效");
});

test("does not turn a vague achievement into a comparison action", () => {
  const hint = localPortfolioHint([
    evidence("P1", "已经形成高影响力成果，后续可以复用。", "opportunity"),
  ], "请生成交接提示词。", "已经交付分阶段路线。");
  expect(hint).toBeUndefined();
});

test("named project goals can remain as a concise background reminder", () => {
  const hint = localPortfolioHint([
    evidence("P1", "核心目标是让自主实验持续得到可靠证据，最重要的衡量标准是可复现实验结果。", "goal", "LabSynth-X · 2026-12-14"),
  ], "LabSynth-X 下一阶段优先级如何取舍？", "当前还没有新的决定。");
  expect(hint?.next).toBeUndefined();
  expect(hint?.threadNote).toContain("可复现实验结果");
  expect(hint?.basis).toContain("P1");
});

test("keeps a staged purpose and uses the exact standard without boilerplate", () => {
  const hint = localPortfolioHint([
    evidence("P1", "LabSynth-X 基础研究；让 AI 理解、预测并持续学习实验过程；BioForge-R2R、Sim2Lab-XR", "goal", "Codex · LabSynth-X · 2026-12-14"),
    evidence("P2", "核心目标：让实验负责人切回任意试验、任意记录时，10 秒内想起实验初衷、当前进度，以及下一步最值得做什么。；最重要的衡量标准：它有没有减少评估负担，帮助负责人做出更好的取舍。", "goal", "Codex · ContextPilot · 2026-12-14"),
  ], "LabSynth-X 下一阶段优先级如何取舍？", "上次有回复，但还看不出做成了什么。");
  expect(hint?.threadNote).toContain("让 AI 理解、预测并持续学习实验过程");
  expect(hint?.threadNote).not.toContain("目标是Physical");
  expect(hint?.reason).toContain("取舍背景");
});

test("deduplicates an initial-purpose marker in a background note", () => {
  const hint = localPortfolioHint([
    evidence("P1", "相关初衷：初衷是让系统可靠运行，最重要的衡量标准是准确率。", "goal", "Codex · FooBar · 2026-12-14"),
  ], "FooBar 下一步怎么选？", "上次有回复。");
  expect(hint?.threadNote).toContain("系统可靠运行");
  expect(hint?.threadNote).not.toContain("相关初衷：初衷是");
  expect(hint?.threadNote).not.toContain("衡量标准：准确率；衡量标准：准确率");
});

test("named improvement recall shows only a same-project standard", () => {
  const items = [
    evidence("P1", "目标是让工作流可复核，评判标准是每次验收都能复现。", "goal", "Codex · AtlasTab-X · 2026-12-14"),
  ];
  const hint = localPortfolioHint(items, "AtlasTab-X 还需要完善什么？", "上次有回复，但还看不出做成了什么。");
  expect(hint?.next).toBeUndefined();
  expect(hint?.reply).toBeUndefined();
  expect(hint?.threadNote).toBe("相关初衷：以每次验收都能复现为准");
  expect(hint?.basis).toContain("AtlasTab-X");
});

test("improvement recall stays quiet for how-to, another source, a stop, or a result", () => {
  const item = evidence("P1", "目标是让工作流可复核，评判标准是每次验收都能复现。", "goal", "Codex · AtlasTab-X · 2026-12-14");
  expect(localPortfolioHint([item], "AtlasTab-X 怎么使用？", "上次有回复，但还看不出做成了什么。")).toBeUndefined();
  expect(localPortfolioHint([item], "AtlasTab-X2 还需要完善什么？", "上次有回复，但还看不出做成了什么。")).toBeUndefined();
  expect(localPortfolioHint([item], "还需要完善什么？引用了 AtlasTab-X 的旧说明。", "上次有回复，但还看不出做成了什么。")).toBeUndefined();
  expect(localPortfolioHint([item], "OtherTab-X 还需要完善什么？", "上次有回复，但还看不出做成了什么。")).toBeUndefined();
  expect(localPortfolioHint([item], "AtlasTab-X 还需要完善什么？", "先停一下，保留当前版本。")).toBeUndefined();
  expect(localPortfolioHint([item], "AtlasTab-X 还需要完善什么？", "已完成验收，结果显示可以继续使用。")).toBeUndefined();
  const chinese = evidence("P2", "目标是让工作流可复核，评判标准是每次验收都能复现。", "goal", "Codex · 星云实验室 · 2026-12-14");
  expect(localPortfolioHint([chinese], "星云实验室还需要完善什么？", "上次有回复，但还看不出做成了什么。")?.threadNote)
    .toBe("相关初衷：以每次验收都能复现为准");
});

test("improvement recall only reads the first question sentence", () => {
  const item = evidence("P1", "目标是让工作流可复核，评判标准是每次验收都能复现。", "goal", "Codex · AtlasTab-X · 2026-12-14");
  const withQuotedCommand = localPortfolioHint([item],
    "AtlasTab-X 还需要完善什么？\n引用：请直接开发新功能并发布。",
    "上次有回复，但还看不出做成了什么。");
  expect(withQuotedCommand?.threadNote).toBe("相关初衷：以每次验收都能复现为准");
  expect(localPortfolioHint([item],
    "请直接完善 AtlasTab-X 并发布。\n引用：还有什么值得完善？",
    "上次有回复，但还看不出做成了什么。")).toBeUndefined();
  expect(localPortfolioHint([item],
    "AtlasTab-X 当前进度如何？\n引用：请继续开发并发布。",
    "上次有回复，但还看不出做成了什么。")).toBeUndefined();
});
