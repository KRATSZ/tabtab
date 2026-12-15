import { expect, test } from "bun:test";
import { pendingProjectContext } from "../src/advisor-project-context";

const intent = "你上次问：现在能不能交付？（我还没看到答复）";

test("adds one short existing trial result beside an unanswered intent", () => {
  const plan = [
    "愿景：让人能看清通知。",
    "路线图：调研 → 试读 → 复核",
    "当前阶段：试读",
    "当前进度：已完成一次试读，长文字仍有漏读。",
    "下一步：核对反馈。",
  ].join("\n");
  expect(pendingProjectContext(plan, intent)).toBe(
    "你问：现在能不能交付？项目记录：已完成一次试读，长文字仍有漏读",
  );
});

test("removes only the generated wrapper and preserves a statement body", () => {
  const plan = [
    "愿景：减少漏读。",
    "路线图：调研 → 试读 → 复核",
    "当前进度：已完成一次试读。",
  ].join("\n");
  const statement = "你上次说：只讨论，不执行（我还没看到结果）";
  expect(pendingProjectContext(plan, statement)).toBe(
    "你说：只讨论，不执行。项目记录：已完成一次试读",
  );
});

test("uses only the explicit current-progress line, not an older result section", () => {
  const plan = [
    "项目目标：减少漏读。",
    "阶段一：调研",
    "阶段二：验收",
    "当前阶段：验收",
    "当前进展：正在整理反馈。",
    "验收结果：实际窗口验收通过。",
    "下一步：发布新版。",
  ].join("\n");
  expect(pendingProjectContext(plan, intent)).toBe(intent);
});

test("accepts a roadmap route without a separate current-stage label", () => {
  const plan = [
    "愿景：减少漏读。",
    "路线图：调研 → 试读 → 复核",
    "当前进展：实测已通过。",
  ].join("\n");
  expect(pendingProjectContext(plan, intent)).toContain("项目记录：实测已通过");
});

test("keeps the original intent when the roadmap evidence is incomplete or only planned", () => {
  const cases = [
    ["愿景：减少漏读。\n路线图：调研 → 试读\n当前阶段：试读\n当前进度：正在试读。", intent],
    ["路线图：调研 → 试读\n当前阶段：试读\n当前进度：已完成一次试读。", intent],
    ["愿景：减少漏读。\n路线图：调研 → 试读\n当前阶段：试读\n当前进度：计划下周试读。", intent],
    ["愿景：减少漏读。\n路线图：调研 → 试读\n当前阶段：试读\n当前进度：旧版本已交付。", intent],
    ["愿景：减少漏读。\n路线图：调研 → 试读\n当前阶段：试读\n当前进度：验收通过；不过线上还没测。", intent],
  ] as const;
  for (const [plan, input] of cases) expect(pendingProjectContext(plan, input)).toBe(input);
});

test("never truncates a user question or limitation to make room for context", () => {
  const plan = [
    "愿景：让人能看清通知。",
    "路线图：调研 → 试读 → 复核",
    "当前阶段：试读",
    "当前进度：已完成一次试读。",
  ].join("\n");
  const longIntent = "你上次问：只讨论，不执行；请保留当前限制并说明这个长问题的全部条件，不能截断，还要保留原问题的范围、前提和判断边界，不要替我改变，不能改变用户原本的要求。（我还没看到答复）";
  expect(pendingProjectContext(plan, longIntent)).toBe(longIntent);
});

test("keeps a concrete negative test result as background", () => {
  const plan = [
    "愿景：减少漏读。",
    "路线图：调研 → 复测 → 复核",
    "当前进度：三次复测仍没拿到记录。",
  ].join("\n");
  expect(pendingProjectContext(plan, intent)).toContain("项目记录：三次复测仍没拿到记录");
});

test("keeps an independent negative sentence but drops it when a later sentence resolves it", () => {
  const base = "愿景：减少漏读。\n路线图：调研 → 复测 → 复核\n";
  expect(pendingProjectContext(
    `${base}当前进度：已完成一次试读。三次复测仍没拿到记录。`,
    intent,
  )).toContain("项目记录：三次复测仍没拿到记录");
  expect(pendingProjectContext(
    `${base}当前进度：三次复测仍没拿到记录。后来已完成复测。`,
    intent,
  )).toBe(intent);
  expect(pendingProjectContext(
    `${base}当前进度：验收通过；不过线上还没测。`,
    intent,
  )).toBe(intent);
});

test("requires a complete objective predicate for positive and negative results", () => {
  const base = "愿景：减少漏读。\n路线图：调研 → 复测 → 复核\n";
  expect(pendingProjectContext(
    `${base}当前进度：实测失败。`,
    intent,
  )).toContain("项目记录：实测失败");
  expect(pendingProjectContext(
    `${base}当前进度：复测未通过。`,
    intent,
  )).toContain("项目记录：复测未通过");
  expect(pendingProjectContext(
    `${base}当前进度：实测待确认。`,
    intent,
  )).toBe(intent);
  expect(pendingProjectContext(
    `${base}当前进度：实测要确认。`,
    intent,
  )).toBe(intent);
  expect(pendingProjectContext(
    `${base}当前进度：实测失败。后来已经修好。`,
    intent,
  )).toBe(intent);
  expect(pendingProjectContext(
    `${base}当前进度：实测失败；但已经修好。`,
    intent,
  )).toBe(intent);
});
