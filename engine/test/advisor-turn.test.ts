import { expect, test } from "bun:test";
import { readAdvisorTurn } from "../src/advisor-turn";

test("current result and blocker outrank history and a future plan", () => {
  const result = readAdvisorTurn([
    "## 当前结果",
    "付款页面已经上线。",
    "目前缺权限，等待供应商回执。",
    "## 下一步计划",
    "- 发布新版本并更新说明。",
    "背景：上次曾经回滚。",
  ].join("\n"));
  expect(result.progress).toContain("付款页面已经上线");
  expect(result.progress).toContain("缺权限，等待供应商回执");
  expect(result.progress).not.toContain("回滚");
  expect(result.progress).not.toContain("发布新版本");
});

test("an acceptance-target list is discarded instead of becoming progress", () => {
  const result = readAdvisorTurn([
    "# 验收标准草稿",
    "- 点击和快捷键填入成功率 100%，不误发、不覆盖草稿。",
    "- 完成后再决定是否发布。",
    "- 如果全部通过就交付。",
  ].join("\n"));
  expect(result.progress).toBe("");
  expect(result.proposal).toBe("");
  expect(result.discardFallback).toBe(true);
});

test("a recommendation needs a clear current section before resolving an ordinal", () => {
  const clear = readAdvisorTurn([
    "### 2. 数据导入",
    "我建议先解决第一项，因为它会阻塞导入。",
  ].join("\n"));
  expect(clear.proposal).toContain("我建议先解决第一项");
  expect(clear.rationale).toContain("因为它会阻塞导入");

  const ambiguous = readAdvisorTurn("我建议先解决第一项，因为风险更低。");
  expect(ambiguous.proposal).toBe("");
  expect(ambiguous.rationale).toBe("");
});

test("parallel status lines select complete facts without merging labels, questions or P3", () => {
  const result = readAdvisorTurn([
    "## 当前状态",
    "P3：暂停、失败、推进",
    "暂停优化",
    "实验失败",
    "正在推进",
    "是否发布？",
  ].join("\n"));
  expect(result.progress).toContain("实验失败");
  expect(result.progress).toContain("正在推进");
  expect(result.progress).not.toContain("暂停优化；实验失败；正在推进");
  expect(result.progress).not.toContain("P3");
  expect(result.progress).not.toContain("是否");
});

test("proposals survive a next-step heading and keep a reason on the following line", () => {
  const result = readAdvisorTurn([
    "## 接下来",
    "我的建议是先核对日志。",
    "因为这样能定位阻塞。",
  ].join("\n"));
  expect(result.proposal).toContain("我的建议是先核对日志");
  expect(result.rationale).toContain("因为这样能定位阻塞");
});

test("single words that look like status are not results", () => {
  const result = readAdvisorTurn([
    "已知问题仍在讨论。",
    "测试要求和验证方法待补充。",
    "什么时候测试？",
    "结果。",
  ].join("\n"));
  expect(result.progress).toBe("");
});

test("tables and a discussion conclusion remain attributable to the reply", () => {
  const table = readAdvisorTurn([
    "| 模块 | 状态 |",
    "| --- | --- |",
    "| 导出服务 | 实测失败，等待日志 |",
  ].join("\n"));
  expect(table.progress).toContain("导出服务");
  expect(table.progress).toContain("实测失败");

  const discussion = readAdvisorTurn([
    "讨论了两个方向，暂时没有新的实测结果。",
    "结论：先暂停发布。",
  ].join("\n"));
  expect(discussion.progress).toBe("上次建议先暂停发布。");
});

test("quoted history, code and handoff commands are not current facts", () => {
  const result = readAdvisorTurn([
    "> 上次已经交付报告。",
    "```sh",
    "bun test && bun run publish",
    "```",
    "交接：请在目标机器执行命令并回传日志。",
  ].join("\n"));
  expect(result.progress).toBe("");
  expect(result.proposal).toBe("");
  expect(result.discardFallback).toBe(true);
});

test("keeps the bounded body in source order and preserves an explicit constraint", () => {
  const result = readAdvisorTurn([
    "## 当前交付",
    "导出服务已经生成报告。",
    "但仍缺权限，结果还没核实。",
    "## 计划",
    "完成后再发布新版。",
  ].join("\n"));
  expect(result.progress).toBe("导出服务已经生成报告。但仍缺权限，结果还没核实。");
});

test("does not read facts beyond the bounded assistant reply", () => {
  const result = readAdvisorTurn([
    "导入服务已经完成。",
    "说明".repeat(3000),
    "仍缺权限。",
  ].join("\n"));
  expect(result.progress).toContain("导入服务已经完成");
  expect(result.progress).not.toContain("仍缺权限");
});

test("keeps a later authorization hold beside the completed result", () => {
  const result = readAdvisorTurn("本地已验证。另一端仍需授权。");
  expect(result.progress).toBe("本地已验证。另一端仍需授权。");

  const submitted = readAdvisorTurn("已提交、实际效果仍待实测。");
  expect(submitted.progress).toContain("已提交");
  expect(submitted.progress).toContain("实际效果仍待实测");
});

test("recognizes a concrete missing prerequisite without promoting lexical nouns", () => {
  expect(readAdvisorTurn("现在没有权限，也没有授权。").progress)
    .toContain("没有权限，也没有授权");
  expect(readAdvisorTurn("缺某某库权限，缺…、…和…的对应记录。").progress)
    .toContain("缺某某库权限");
  for (const text of ["缺面模型", "缺陷清单", "缺点说明", "缺口统计", "缺失率指标"]) {
    expect(readAdvisorTurn(text).progress).toBe("");
  }
});

test("chooses the last explicit recommendation and unwraps its adjacent reason", () => {
  const result = readAdvisorTurn([
    "**我的建议**是先看旧日志。",
    "我建议先核对新回执。",
    "〈原因〉这样能确认当前版本。",
  ].join("\n"));
  expect(result.proposal).toContain("我建议先核对新回执");
  expect(result.proposal).not.toContain("旧日志");
  expect(result.rationale).toContain("这样能确认当前版本");
});

test("marks a 看能不能 goal as something to confirm, not a completed result", () => {
  const result = readAdvisorTurn("看能不能让导入流程和记录对上。");
  expect(result.progress).toBe("要确认能不能让导入流程和记录对上。");
  expect(result.progress).not.toContain("已经");

  const future = readAdvisorTurn(["## 下一步", "看看图标能不能正常显示。"].join("\n"));
  expect(future.progress).toBe("");
});

test("keeps a nearby related pending fact as a separate sentence", () => {
  const result = readAdvisorTurn([
    "看能不能让导入流程和记录对上。",
    "这条流程在完整路径上未验证。",
  ].join("\n"));
  expect(result.progress).toContain("要确认能不能让导入流程和记录对上");
  expect(result.progress).toContain("这条流程在完整路径上未验证");
  expect(result.progress.length).toBeLessThanOrEqual(68);
});

test("does not attach an unrelated pending fact to a verification goal", () => {
  const result = readAdvisorTurn([
    "看能不能让导入流程和记录对上。",
    "页面颜色这轮还没验证。",
  ].join("\n"));
  expect(result.progress).toBe("要确认能不能让导入流程和记录对上。");
  expect(result.progress).not.toContain("页面颜色");
});

test("keeps the focused failure or completion when a later goal is about another object", () => {
  const failed = readAdvisorTurn("导出检查失败。看看图标能不能正常显示。", "导出");
  expect(failed.progress).toBe("导出检查失败。");

  const complete = readAdvisorTurn("导出已经完成。看看是否还需要调整图标。", "导出");
  expect(complete.progress).toBe("导出已经完成。");
});

test("keeps the focused answer ahead of an appended aside", () => {
  const result = readAdvisorTurn([
    "订阅刷新已经恢复并显示最新状态。",
    "另外，通知设置也已调整为默认开启。",
  ].join("\n"), "订阅刷新后状态是否正确？");
  expect(result.progress).toContain("订阅刷新");
  expect(result.progress).not.toContain("通知设置");
});

test("recognizes a focused labelled answer even without a status verb", () => {
  const result = readAdvisorTurn(
    "审核结论：材料缺少签名，先不能放行。",
    "请说审核结论里最关键的一句。",
  );
  expect(result.progress).toContain("审核结论");
  expect(result.progress).toContain("材料缺少签名");
});

test("does not promote plan, requirement, goal or question labels as answers", () => {
  for (const text of [
    "计划：上线新版本。",
    "要求：完成全部检查。",
    "目标：让流程更稳定。",
    "问题：下一步怎么做？",
  ]) {
    expect(readAdvisorTurn(text, "请说明流程的关键结论。\n" + text).progress).toBe("");
  }
});

test("keeps distinct answers for a compound focus instead of only the tail result", () => {
  const result = readAdvisorTurn([
    "结论：论文定位已经确定。",
    "新的发现已经验证。",
    "另外，缓存实测已经完成。",
  ].join("\n"), "论文定位和新发现分别是什么？");
  expect(result.progress).toContain("论文定位");
  expect(result.progress).toContain("新的发现");
  expect(result.progress).not.toContain("缓存实测");
});

test.each([
  ["订单状态", "订单状态已经恢复。", "提示音已经调整。"],
  ["文档定位", "文档定位已经确认。", "缓存清理已经完成。"],
  ["实验结果", "实验结果已经确认。", "日志格式已经调整。"],
  ["模型响应", "模型响应已经恢复。", "界面布局已经调整。"],
  ["接口回执", "接口回执已经收到。", "超时设置已经调整。"],
  ["库存数量", "库存数量已经确认。", "报表颜色已经更新。"],
  ["发布状态", "发布状态已经恢复。", "通知渠道已经修改。"],
  ["审批结论", "审批结论已经确认。", "提醒频率已经调整。"],
  ["论文定位", "论文定位已经确认。", "缓存清理已经完成。"],
  ["导入结果", "导入结果已经确认。", "日志格式已经调整。"],
  ["采样记录", "采样记录已经收到。", "提示音已经调整。"],
  ["部署日志", "部署日志已经生成。", "界面布局已经更新。"],
  ["识别结果", "识别结果已经确认。", "通知渠道已经修改。"],
  ["付款状态", "付款状态已经恢复。", "提醒频率已经调整。"],
  ["同步进度", "同步进度已经完成。", "缓存清理已经完成。"],
  ["检索命中", "检索命中已经确认。", "报表颜色已经更新。"],
  ["测量结果", "测量结果已经确认。", "超时设置已经调整。"],
  ["审核记录", "审核记录已经收到。", "日志格式已经更新。"],
  ["训练曲线", "训练曲线已经恢复。", "界面布局已经调整。"],
  ["数据完整性", "数据完整性已经确认。", "提示音已经更新。"],
] as const)("selects the focused result across unrelated answer shapes: %s", (focus, answer, aside) => {
  const result = readAdvisorTurn([answer, `另外，${aside}`].join("\n"), `${focus}现在如何？`);
  expect(result.progress).toContain(focus);
  expect(result.progress).not.toContain(aside.replace(/[。！？!?]$/u, ""));
});
