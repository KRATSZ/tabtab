import { expect, test } from "bun:test";
import { reviewDecision } from "../src/advisor-review";

test("holds delivery for one same-object evidence gap", () => {
  expect(reviewDecision(
    "报表已生成，但报表总额仍待核对。",
    "现在能交付这份报表吗？",
  )).toEqual({
    next: "先别交付。请核对报表总额，查不到依据就先放一放。",
    reason: "「报表总额」还没核对，先别交付。",
    reply: "先别交付。请核对报表总额，查不到依据就先放一放。",
    replyWhy: "「报表总额」还没核对，先别交付。",
  });
});

test("does not require a question mark and supports other choices", () => {
  expect(reviewDecision("方案总额尚未确认。", "我想采用这个方案。")?.reply)
    .toBe("先别采用。请核对方案总额，查不到依据就先放一放。");
  expect(reviewDecision("旧版本兼容性仍待验证。", "要不要换掉旧版本")?.reply)
    .toBe("先别换掉。请核对旧版本兼容性，查不到依据就先放一放。");
  expect(reviewDecision("报表总额仍待核对。", "这份报表可以直接用吗")?.reply)
    .toBe("先别直接用。请核对报表总额，查不到依据就先放一放。");
  expect(reviewDecision("报表总额仍待核对。", "用户能不能交付这份报表？")?.reply)
    .toBe("先别交付。请核对报表总额，查不到依据就先放一放。");
  expect(reviewDecision("组件兼容性仍待核对。", "要不要替换正在使用的组件？")?.reply)
    .toBe("先别替换。请核对组件兼容性，查不到依据就先放一放。");
});

test("uses an explicit existing-record gate for the same object", () => {
  const result = reviewDecision(
    "报表要先用现有记录核对，确认无误才算通过。",
    "这份报表能交付吗？",
  );
  expect(result?.next).toBe("先别交付。请核对报表，查不到依据就先放一放。");
  expect(result?.reason).toContain("现有记录");
});

test("keeps a single contrast-window gap tied to the current delivery stage", () => {
  const result = reviewDecision(
    "这版已生成，但真实窗口验收尚未完成，实际操作是否顺利未知。",
    "要不要交付这版？",
  );
  expect(result?.reply).toBe("先别交付。查一下有没有真实窗口验收的结果，没看到结果就先不算通过。");
});

test("keeps a concrete reuse and replacement gap read-only", () => {
  expect(reviewDecision(
    "组件演示已跑通，但许可证和可复用范围尚未核实。",
    "能不能复用这个组件？",
  )?.reply).toBe("先别复用。请核对许可证和可复用范围，查不到依据就先放一放。");
  expect(reviewDecision(
    "新版已打包，但回退和数据恢复测试尚未完成。",
    "要不要换掉新版？",
  )?.reply).toBe("先别换掉。查一下有没有回退和数据恢复测试的结果，没看到结果就先不算通过。");
});

test("accepts current-artifact wording without copying the pronoun into the check", () => {
  expect(reviewDecision(
    "这版已生成，但真实窗口验收尚未完成，实际操作是否顺利还不知道。",
    "要不要交付这版？",
  )?.reply).toBe("先别交付。查一下有没有真实窗口验收的结果，没看到结果就先不算通过。");
  expect(reviewDecision(
    "组件演示已跑通，但许可证和可复用范围尚未核实，不能据此直接放进产品。",
    "要不要复用这个组件到产品里？",
  )?.reply).toBe("先别复用。请核对许可证和可复用范围，查不到依据就先放一放。");
  expect(reviewDecision(
    "新版已打包，但回退和数据恢复测试尚未完成，替换后能否安全恢复还没有结果。",
    "要不要替换正在使用的版本？",
  )?.reply).toBe("先别替换。查一下有没有回退和数据恢复测试的结果，没看到结果就先不算通过。");
});

test("returns nothing when there is no concrete decision gap", () => {
  const cases: [string, string][] = [
    ["报表已生成并已核对。", "现在能交付报表吗？"],
    ["报表还没测。", "现在能交付报表吗？"],
    ["报表已生成，但报表总额仍待核对，报表格式尚待确认。", "现在能交付报表吗？"],
    ["报表已生成，但登录页面仍待核对。", "现在能交付报表吗？"],
    ["报表已生成，但登录页面验收尚未完成。", "要不要交付这版？"],
    ["报表已生成，但报表总额仍待核对。", "报表现在怎么样？"],
    ["年度报告已生成，但年度报告总额尚未核实。", "要不要交付月度报告？"],
  ];
  for (const [progress, focus] of cases) expect(reviewDecision(progress, focus)).toBeUndefined();
});

test("does not turn history, hypotheses, restrictions, or sensitive text into advice", () => {
  const cases: [string, string][] = [
    ["上次报表总额仍待核对。", "现在能交付报表吗？"],
    ["如果报表总额仍待核对，就不能交付。", "现在能交付报表吗？"],
    ["引用资料说报表总额仍待核对。", "现在能交付报表吗？"],
    ["报表总额仍待核对。", "只讨论现在能不能交付报表，不执行。"],
    ["报表总额仍待核对，密码尚未确认。", "现在能交付报表吗？"],
    ["文件已生成，但报表交付时间仍待核对。", "报表交付时间是什么？"],
    ["文件已生成，但文件仍待核对。", "不交付这份文件。"],
    ["方案总额尚未确认。", "我不需要交付这个方案。"],
    ["方案总额尚未确认。", "无需交付这个方案。"],
  ];
  for (const [progress, focus] of cases) expect(reviewDecision(progress, focus)).toBeUndefined();
});

test("does not suggest testing, execution, authorization, or device changes", () => {
  expect(reviewDecision("报表未测试。", "能否发布报表？")).toBeUndefined();
  expect(reviewDecision("报表总额仍待核对。", "能否授权后发布报表？")).toBeUndefined();
  expect(reviewDecision("设备状态仍待核对。", "能否重启设备？")).toBeUndefined();
});
