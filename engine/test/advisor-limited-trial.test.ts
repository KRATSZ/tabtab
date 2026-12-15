import { expect, test } from "bun:test";
import { limitedTrialDecision } from "../src/advisor-limited-trial";

test("keeps the current answer's bounded people trial and adds a conditional expansion guard", () => {
  const result = limitedTrialDecision(
    "手机和电脑各试了三遍，报名、取消和重复报名都按预期；两种邮箱也收到了通知。可以继续下一步，先请五位邻居做一轮真实报名，看看填表有没有看不懂。",
    "这个周末可以让邻居开始用了吗？",
  );
  expect(result).toEqual({
    next: "先请五位邻居做一轮真实报名",
    reason: "先看一小批人用得顺不顺，再决定要不要扩大范围。",
    reply: "先请五位邻居做一轮真实报名，看看填表时有没有不明白的地方，再决定要不要扩大范围。",
    replyWhy: "小范围结果还没核对完，先别扩大。",
  });
});

test("keeps numbers, non-signup actions, and an explicit expansion condition", () => {
  expect(limitedTrialDecision("建议先请 3 位用户实测，看看是否稳定。", "现在可以全面开放吗？"))
    .toMatchObject({ next: "先请 3 位用户实测", reply: "先请 3 位用户实测，看看是否稳定，再决定要不要扩大范围。" });
  expect(limitedTrialDecision("建议先用两组样本跑一遍，看看结果是否一致。", "可以全面推广吗？"))
    .toMatchObject({ next: "先用两组样本跑一遍", reply: "先用两组样本跑一遍，看看结果是否一致，再决定要不要扩大范围。" });
  expect(limitedTrialDecision("建议先让 5 名用户试用，看看是否稳定。", "现在可以全面开放吗？"))
    .toMatchObject({ next: "先让 5 名用户试用" });
  expect(limitedTrialDecision("建议先让 5-8 位用户试用，看看是否稳定。", "现在可以全面开放吗？"))
    .toMatchObject({ next: "先让 5-8 位用户试用" });
  expect(limitedTrialDecision("建议先让三家客户填写，确认通知是否收到，再决定是否扩大。", "能扩大吗？"))
    .toMatchObject({ next: "先让三家客户填写", reply: "先让三家客户填写，看看通知是否收到，再决定是否扩大。" });
});

test("uses the latest affirmative count and never infers completed flow from old wording", () => {
  const result = limitedTrialDecision("已经让五人试过，确认完成，建议再让十人试用，看看是否稳定。", "现在可以扩大吗？");
  expect(result?.next).toBe("再让十人试用");
  expect(result?.next).not.toContain("五人");
  expect(result?.reason).not.toMatch(/流程|已经跑通|完成/);
});

test("rejects negative, quoted, sensitive, outbound, broad, and user-authorized cases", () => {
  const cases: Array<[string, string]> = [
    ["不建议先请五位用户试用，看看是否顺利。", "现在可以扩大吗？"],
    ["建议先不要让五人试用，看看是否稳定。", "现在可以扩大吗？"],
    ["要不要让五人试用，看看是否稳定？", "现在可以扩大吗？"],
    ["建议先让五位用户试用，看看是否顺利吗？", "现在可以扩大吗？"],
    ["他说建议先让五位用户试用，看看是否顺利。", "现在可以扩大吗？"],
    ["建议先让五位用户试用，确认顺利后再发给所有人。", "现在可以扩大吗？"],
    ["建议先让五位用户试用，确认顺利后再通知所有人。", "现在可以扩大吗？"],
    ["建议先让五位用户试用，确认顺利后再开放给所有人。", "现在可以扩大吗？"],
    ["建议先让五位用户试用，确认顺利后再给所有人使用。", "现在可以扩大吗？"],
    ["建议先请五位联系人试用，看看是否稳定。", "现在可以扩大吗？"],
    ["建议先给所有用户试用，看看是否稳定。", "现在可以扩大吗？"],
    ["建议先请三位用户试用，看看是否稳定。", "他说是否可以扩大试用？"],
    ["建议先请三位用户试用，看看是否稳定。", "密码是 secret，能扩大试用吗？"],
    ["建议先请三位用户试用，看看是否稳定。", "我决定今天就让大家开始用，不用再等了。"],
  ];
  for (const [answer, focus] of cases) expect(limitedTrialDecision(answer, focus)).toBeUndefined();
});

test("requires one affirmative recommendation and a concrete check", () => {
  expect(limitedTrialDecision("旧限制已经撤回。", "现在可以扩大吗？")).toBeUndefined();
  expect(limitedTrialDecision("建议先请五位邻居试用。", "现在可以扩大吗？")).toBeUndefined();
  expect(limitedTrialDecision(
    "建议先请五位邻居试用，看看是否稳定。建议再请十位试用，看看是否稳定。",
    "现在可以扩大吗？",
  )).toBeUndefined();
});
