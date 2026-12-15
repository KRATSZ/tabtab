import { expect, test } from "bun:test";
import { userCheck } from "../src/advisor-check-intent";

test("uses the current user's project scope and value criterion", () => {
  const result = userCheck(
    "先测试实际窗口",
    "新版已编译通过，但实际窗口还没测试。",
    "打开两个项目，看看建议有没有价值。",
  );
  expect(result).toEqual({
    reply: "先在两个项目的实际窗口各看一条建议，说说它帮你做了什么决定。没帮上就直说。",
    replyWhy: "窗口还没试过，光看编译结果看不出建议有没有用。",
  });
});

test("keeps an observable standard without repeating an execution command", () => {
  const result = userCheck(
    "先测试导出",
    "导出还没测试。",
    "帮我测导出，看看长表格会不会漏行。",
  );
  expect(result).toEqual({
    reply: "先看导出结果，确认长表格会不会漏行。",
    replyWhy: "导出还没测，得看实际结果。",
  });
});

test("turns the current interaction-flow requirement into a bounded window check", () => {
  expect(userCheck(
    "先测试实际窗口",
    "实际窗口还没测试。",
    "我希望交互体验流畅顺利。",
  )).toEqual({
    reply: "先在实际窗口里走一遍，看看哪一步不顺手。",
    replyWhy: "实际窗口还没测，得看操作时哪一步不顺。",
  });
  expect(userCheck(
    "先检查操作流程",
    "操作流程尚未检查。",
    "要求操作流程不卡顿。",
  )).toEqual({
    reply: "先在实际窗口里走一遍，有卡顿就告诉我卡在哪一步。",
    replyWhy: "实际窗口还没测，得看操作时哪一步不顺。",
  });
});

test("does not turn stale, quoted, unrelated, or completed experience goals into advice", () => {
  const pendingWindow = "实际窗口还没测试。";
  expect(userCheck("先测试实际窗口", pendingWindow, "不要求交互体验流畅。"))
    .toBeUndefined();
  expect(userCheck("先测试实际窗口", pendingWindow, "示例：要求交互体验流畅。"))
    .toBeUndefined();
  expect(userCheck("先测试实际窗口", pendingWindow, "之前的目标是交互体验流畅。"))
    .toBeUndefined();
  expect(userCheck("先测试实际窗口", pendingWindow, "希望视频播放流畅。"))
    .toBeUndefined();
  expect(userCheck("先测试实际窗口", pendingWindow, "希望某个不相干页面操作流畅。"))
    .toBeUndefined();
  expect(userCheck("先测试导出", "导出还没测试。", "希望交互体验流畅顺利。"))
    .toBeUndefined();
  expect(userCheck("先测试实际窗口", "实际窗口已经测试。", "希望交互体验流畅顺利。"))
    .toBeUndefined();
  expect(userCheck(
    "先测试实际窗口",
    pendingWindow,
    "希望交互体验流畅顺利，同时看看建议有没有价值。",
  )).toBeUndefined();
  expect(userCheck(
    "先测试实际窗口",
    pendingWindow,
    "希望交互体验流畅顺利，看看建议有没有价值。",
  )).toBeUndefined();
});

test("requires the exact pending observation and an explicit evaluation goal", () => {
  expect(userCheck("先测试实际窗口", "实际窗口已经测试。", "看看建议有没有价值。")).toBeUndefined();
  expect(userCheck("先测试另一个对象", "实际窗口还没测试。", "看看建议有没有价值。")).toBeUndefined();
  expect(userCheck("先测试实际窗口", "实际窗口还没测试。", "建议很有价值。")).toBeUndefined();
  expect(userCheck("先测试导出", "导出还没测试。", "请检查登录，看看密码框会不会丢字。"))
    .toBeUndefined();
  expect(userCheck("先测试实际窗口", "实际窗口还没测试。", "看看参考资料有没有价值。"))
    .toBeUndefined();
  expect(userCheck("先测试数据库迁移", "数据库迁移还没测试。", "两个项目各看看建议有没有用。"))
    .toBeUndefined();
  expect(userCheck("先测试导出", "导出还没测试。", "两个项目各看看建议有没有用。"))
    .toBeUndefined();
});

test("rejects unrelated, unsafe, quoted, and multi-goal focus", () => {
  const progress = "实际窗口还没测试。";
  expect(userCheck("先测试实际窗口", progress, "看看建议有没有价值，同时看看错误率会不会下降。")).toBeUndefined();
  expect(userCheck("先测试实际窗口", progress, "示例：看看建议有没有价值。"))
    .toBeUndefined();
  expect(userCheck("先测试实际窗口", progress, "看看密钥有没有价值。"))
    .toBeUndefined();
  expect(userCheck("先运行实际窗口", progress, "看看建议有没有价值。"))
    .toBeUndefined();
});
