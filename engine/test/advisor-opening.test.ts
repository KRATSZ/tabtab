import { expect, test } from "bun:test";
import { openingView } from "../src/advisor-opening";

test("keeps a bold decision claim from the opening", () => {
  expect(openingView("我的判断\n**选第二条更合适。** 保留基础，重做交互。"))
    .toBe("选第二条更合适。");
  expect(openingView("我调整了优先级。**最值得尝试的是按量计费**。后面再看细节。"))
    .toBe("最值得尝试的是按量计费");
  expect(openingView("我的判断：**更推荐 A**。" )).toBe("更推荐 A");
  expect(openingView("我的判断：**优先考虑甲**。" )).toBe("优先考虑甲");
});

test("skips a short heading or lead-in and still reads the adjacent opening claim", () => {
  expect(openingView("## 我的判断\n\n**选方案合适。** 后面说明方向。"))
    .toBe("选方案合适。");
  expect(openingView("这轮调查后，我调整了优先级。\n\n**最值得尝试的是方向**。"))
    .toBe("最值得尝试的是方向");
});

test("does not walk past the first two paragraphs or discard their historical guard", () => {
  expect(openingView("## 历史提案\n\n**选第二条更合适。** 后面说明方向。"))
    .toBe("");
  expect(openingView("例如：旧方案。\n\n**优先考虑按量计费**。"))
    .toBe("");
  expect(openingView("第一段只是背景。\n\n第二段仍无主张。\n\n**选第二条更合适**。"))
    .toBe("");
});

test("adds an adjacent object explanation to an isolated ordinal", () => {
  expect(openingView("我的判断：**选第二条**，保留基础，重做交互。"))
    .toBe("选第二条，保留基础，重做交互");
  expect(openingView("我的判断：**选第二条**，但不建议发布。"))
    .toBe("选第二条，但不建议发布");
  expect(openingView("我的判断：**选第二条**。"))
    .toBe("");
});

test("preserves negation and constraints but rejects multi-choice and risky execution", () => {
  expect(openingView("**不建议发布**，先核对验收结果。"))
    .toBe("不建议发布");
  expect(openingView("**优先考虑 A，但只在数据完整时采用**。"))
    .toBe("优先考虑 A，但只在数据完整时采用");
  expect(openingView("**选 A 或 B**，两者都可以。"))
    .toBe("");
  expect(openingView("**发布新版并删除旧数据**。"))
    .toBe("");
});

test("rejects history, hypotheticals, quotes, secrets, and later reversals", () => {
  expect(openingView("例如：**优先考虑按量计费**。" )).toBe("");
  expect(openingView("> **优先考虑按量计费**。这是引用。" )).toBe("");
  expect(openingView("假设：**选第二条更合适**。" )).toBe("");
  expect(openingView("我的判断：**选第二条更合适**。不过最终改选第一条。" )).toBe("");
  expect(openingView("我的判断：**更推荐 A**。后来改为 B。" )).toBe("");
  expect(openingView("我的判断：**采用 token 方案更合适**。" )).toBe("");
});

test("ignores later non-opening decisions and does not return a bare sequence", () => {
  expect(openingView("先说背景。**选第二条更合适**。后文还有另一段详细讨论。"))
    .toBe("选第二条更合适");
  expect(openingView("**第二条**。后面说明为什么。" )).toBe("");
  expect(openingView("没有明确主张，只是在列事实。" )).toBe("");
});
