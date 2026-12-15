import { expect, test } from "bun:test";
import { userEvidenceFact } from "../src/advisor-user-fact";

test("keeps an observed result and its unresolved reason, not the trailing decision question", () => {
  const fact = userEvidenceFact(
    "测试共享相册时，转发邀请链接的人把照片打开了；还没搞清是链接权限还是相册权限。下周要不要再加 20 个家庭试用？",
  );
  expect(fact).toContain("转发邀请链接的人把照片打开了");
  expect(fact).toContain("还没搞清是链接权限还是相册权限");
  expect(fact).not.toContain("下周");
  expect(fact).not.toContain("20 个家庭");
});

test("does not promote questions, commands, hypotheses, packaging, or secrets", () => {
  for (const text of [
    "重连后两笔订单真的丢了吗？",
    "请撤掉邀请链接，再决定是否扩大试用。",
    "你不要发布，也不要把它当成已完成。",
    "你已经完成检查，也不要把它当成已交付。",
    "如果转发后仍能看到照片，就暂停扩大试用。",
    "> 引用：转发后仍能看到照片。",
    "原话：转发后仍能看到照片。",
    "他说：转发后仍能看到照片。",
    "token=secret_example，转发后仍能看到照片。",
  ]) expect(userEvidenceFact(text), text).toBe("");
});

test("blocks executable tails and credential-shaped values", () => {
  for (const text of [
    "已完成，执行 bun test。",
    "已完成，authorization=abc123。",
    "已完成，cookie=abc123。",
    "已完成，ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ。",
  ]) expect(userEvidenceFact(text), text).toBe("");
});

test("does not turn uncertainty into a completed fact, while retaining an explicit reversal", () => {
  for (const text of [
    "可能已经完成了，应该没问题。",
    "这个假设已经通过了。",
  ]) expect(userEvidenceFact(text), text).toBe("");
  expect(userEvidenceFact("已完成，后来又失败。"))
    .toBe("已完成；后来又失败。");
});

test("prefers a later complete recovery over an earlier long failure report", () => {
  const fact = userEvidenceFact([
    "第一轮测试失败，重连后少了两笔订单，原因和恢复条件还没有记录清楚，现场复现步骤、日志时间和数据对照也都还没有整理完。",
    "第二轮仍在排查，样本和回执都还不完整，无法据此判断所有家庭的访问结果。",
    "第三轮的外部访问范围也还没有核对。",
    "后来复测确认已恢复。",
  ].join(" "));
  expect(fact).toBe("后来复测确认已恢复。");
  expect(fact.endsWith("后来复测确认已恢复。"), fact).toBe(true);
});

