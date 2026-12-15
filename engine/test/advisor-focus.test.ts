import { expect, test } from "bun:test";
import { readAdvisorTurn } from "../src/advisor-turn";

test("focus ranks the current subject and leaves an unrelated tail out", () => {
  const result = readAdvisorTurn([
    "# 当前结果",
    "登录检查已通过。",
    "新版本已经发布，但实际效果仍待实测。",
    "补充说明：指标达到 100%，不误发、不覆盖草稿。",
  ].join("\n"), "为什么新版本还没更新？");

  expect(result.progress).toContain("新版本");
  expect(result.progress).toContain("仍待实测");
  expect(result.progress).not.toContain("登录检查");
  expect(result.progress).not.toContain("100%");
  expect(result.progress.length).toBeLessThanOrEqual(68);
});

test("a later correction replaces an earlier result for the same subject", () => {
  const result = readAdvisorTurn([
    "登录页面已通过。",
    "登录页面仍然失败。",
  ].join("\n"), "登录页面现在怎么样？");

  expect(result.progress).toContain("登录页面仍然失败");
  expect(result.progress).not.toContain("已通过");
});

test("focus changes ranking only and is never copied into the fact", () => {
  const result = readAdvisorTurn("导出检查已经完成。", "请判断登录页面是否更新");
  expect(result.progress).toBe("导出检查已经完成。");
  expect(result.progress).not.toContain("登录页面");
});

test("explicit result headings are facts while historical and plan headings stay excluded", () => {
  const result = readAdvisorTurn([
    "## **新版本已发布**",
    "## 历史：旧版本已经交付",
    "## 计划：发布下一版",
  ].join("\n"), "新版本现在怎么样？");

  expect(result.progress).toBe("新版本已发布。");
  expect(result.progress).not.toContain("旧版本");
  expect(result.progress).not.toContain("下一版");
});

test("discussion conclusions stay separate from factual progress when focused", () => {
  const result = readAdvisorTurn([
    "讨论了两个方向。",
    "**结论**：先暂停发布。",
  ].join("\n"), "发布结果是否已核实？");

  expect(result.progress).toBe("");
  expect(result.discussion).toBe("先暂停发布。");
  expect(result.discussion).not.toContain("结论");
});

test("the focused recommendation wins over an earlier unrelated suggestion", () => {
  const result = readAdvisorTurn([
    "我建议先看旧日志。",
    "我的建议是先核对新版本回执。",
  ].join("\n"), "为什么新版本还没更新？");

  expect(result.proposal).toContain("新版本回执");
  expect(result.proposal).not.toContain("旧日志");
});

test("a long fact keeps the complete limitation instead of cutting its negation", () => {
  const result = readAdvisorTurn([
    "本轮已经完成了新版本在多个环境中的全部检查并整理了详细报告，但实际效果仍需授权后实测。",
  ].join("\n"), "新版本发布结果");

  expect(result.progress).toContain("仍需授权后实测");
  expect(result.progress.length).toBeLessThanOrEqual(68);
  expect(result.progress).not.toContain("……");
});

test("same-line result clauses keep a pending limitation but allow a later recovery", () => {
  const complementary = readAdvisorTurn("导出已通过。导出仍需授权。", "导出结果");
  expect(complementary.progress).toContain("导出已通过");
  expect(complementary.progress).toContain("仍需授权");

  const environment = readAdvisorTurn("导出已通过。但正式环境还没测。", "导出结果");
  expect(environment.progress).toContain("导出已通过");
  expect(environment.progress).toContain("正式环境还没测");

  const recovered = readAdvisorTurn("导出失败。导出已经恢复。", "导出结果");
  expect(recovered.progress).toContain("导出已经恢复");
  expect(recovered.progress).not.toContain("导出失败");
});

test("a generic recommendation can state a reviewable endpoint without claiming delivery", () => {
  const result = readAdvisorTurn([
    "# 验收标准",
    "我建议把对象的终点定为一个可审阅的交付物。",
    "- 达到 100% 后发布。",
  ].join("\n"), "对象怎么判断做好？");

  expect(result.progress).toContain("可审阅的交付物");
  expect(result.progress).not.toMatch(/已发布|已完成|已经达到/u);
  expect(result.discussion).toContain("可审阅的交付物");
});

test("a concrete blocker in a supplement can be rescued only by a matching focus", () => {
  const focused = readAdvisorTurn([
    "版本已替换并打开。",
    "补充：切回后恢复上次回答失败。",
    "我的建议：先解决记忆问题。",
  ].join("\n"), "切回后为什么不恢复上次回答？");
  expect(focused.progress).toContain("切回后恢复上次回答失败");
  expect(focused.proposal).toContain("解决记忆问题");

  const unfocused = readAdvisorTurn([
    "版本已替换并打开。",
    "补充：切回后恢复上次回答失败。",
  ].join("\n"), "版本现在怎么样？");
  expect(unfocused.progress).toContain("版本已替换并打开");
  expect(unfocused.progress).not.toContain("切回后恢复上次回答失败");
});

test("a table keeps the focused loss of the previous answer over version housekeeping", () => {
  const result = readAdvisorTurn([
    "| 项目 | 当前情况 | 备注 |",
    "| --- | --- | --- |",
    "| 切回对话 | 切回后不恢复上次回答 | 版本已替换并打开，旧版本已备份 |",
  ].join("\n"), "切回对话为什么不恢复上次回答？");

  expect(result.progress).toContain("切回后不恢复上次回答");
  expect(result.progress).not.toContain("旧版本已备份");
});

test("a negative table status cannot turn a failed row into a success", () => {
  const result = readAdvisorTurn([
    "| 测试项目 | 结果 |",
    "| --- | --- |",
    "| 切回后恢复上次回答 | ❌ |",
  ].join("\n"), "切回对话后是否恢复上次回答？");

  expect(result.progress).toContain("失败");
  expect(result.progress).toContain("切回后恢复上次回答");
});

test("a focused result still keeps a failed acceptance row beside it", () => {
  const result = readAdvisorTurn([
    "版本已经替换并打开，旧版本已备份。",
    "| 验收项目 | 结果 |",
    "| --- | --- |",
    "| 切回后恢复上次回答 | ❌ |",
  ].join("\n"), "版本替换");

  expect(result.progress).toContain("切回后恢复上次回答");
  expect(result.progress).toContain("失败");
});

test("a later successful retest does not resurrect the earlier failed acceptance row", () => {
  const result = readAdvisorTurn([
    "| 验收项目 | 结果 |",
    "| --- | --- |",
    "| 切回后恢复上次回答 | ❌ |",
    "切回后恢复上次回答已通过复测。",
  ].join("\n"), "切回后恢复上次回答");

  expect(result.progress).toContain("已通过复测");
  expect(result.progress).not.toContain("失败");
});

test("sentence splitting does not break decimals or dotted versions", () => {
  const result = readAdvisorTurn("版本 v1.2.3 已发布，覆盖率为 4.35%。", "版本发布结果");
  expect(result.progress).toContain("v1.2.3");
  expect(result.progress).toContain("4.35");
});

test("a future promise is not a result and blocks stale fallback", () => {
  const result = readAdvisorTurn("我会在预览里演示通过和失败，先不动桌面版。", "预览结果");
  expect(result.progress).toBe("");
  expect(result.proposal).toBe("");
  expect(result.discardFallback).toBe(true);
});

test("discussion does not hide a concrete result in the same answer", () => {
  const result = readAdvisorTurn([
    "导出已通过。",
    "我建议把导出的终点定为一个可审阅的交付物。",
  ].join("\n"), "导出结果");
  expect(result.progress).toContain("导出已通过");
  expect(result.discussion).toBeUndefined();
});

