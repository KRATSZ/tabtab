import { expect, test } from "bun:test";
import { alternativeMemory, userStopCondition, userStopDecision } from "../src/advisor-alternative";

test("keeps one explicit condition and a safe alternative as a display memory", () => {
  expect(alternativeMemory("如果维护成本太高，就考虑重写。"))
    .toBe("你提过，维护成本太高时考虑重写。");
  expect(alternativeMemory("如果同步还是慢，就换成本地索引。"))
    .toBe("你提过，同步还是慢时可以考虑换成本地索引。");
  expect(alternativeMemory("实在太麻烦就考虑重做。"))
    .toBe("你提过，实在太麻烦就考虑重做。");
  expect(alternativeMemory("只有分开改的代价过高，我才会考虑重写。"))
    .toBe("你提过，只有分开改的代价过高才会考虑重写。");
});

test("does not assign an unexplained option or repeat a destructive prefix", () => {
  const focus = "我觉得 B 合适。…如果你觉得太麻烦的话，就原本这些清理掉，然后我们重新开发一个。";
  expect(alternativeMemory(focus)).toBe("你提过，太麻烦的话可以考虑重做。");
  expect(alternativeMemory("如果太麻烦，就考虑 B。" )).toBe("");
  expect(alternativeMemory("如果太麻烦，就 B。" )).toBe("");
});

test("keeps a complete condition before a separate request for the assistant's view", () => {
  expect(alternativeMemory("如果继续改太麻烦，就清理掉再重新开发。你怎么看？"))
    .toBe("你提过，继续改太麻烦时可以考虑重做。");
  expect(alternativeMemory("我觉得 B 合适。…如果你觉得太麻烦的话，就清理掉再重新开发。你怎么看？"))
    .toBe("你提过，太麻烦的话可以考虑重做。");
  expect(alternativeMemory("我觉得 B 合适。你看这样可以吗？如果你觉得太麻烦的话，就原本这些清理掉，然后我们重新开发一个。去做吧。然后原不要受到原本这些约束，你看一下怎么搞合适。"))
    .toBe("你提过，太麻烦的话可以考虑重做。");
  expect(alternativeMemory("如果继续改太麻烦，就考虑重新开发。先按现在的方案验证一下效果。"))
    .toBe("你提过，继续改太麻烦时考虑重做。");
  expect(alternativeMemory("如果继续改太麻烦，就考虑重新开发。可不可以参考某种理论或者类似项目？还是说现在这样已经够了？"))
    .toBe("你提过，继续改太麻烦时考虑重做。");
  expect(alternativeMemory("如果继续改太麻烦，就考虑重新开发。可不可以参考某种理论或者类似项目？还是说现在这样已经够了。"))
    .toBe("你提过，继续改太麻烦时考虑重做。");
  expect(alternativeMemory("如果继续改太麻烦，就考虑重新开发。有没有什么理论或者类似项目可以参考？还是说现在这样已经够了。"))
    .toBe("你提过，继续改太麻烦时考虑重做。");
});

test("rejects assumptions, questions, examples, history, third-party claims and reversals", () => {
  for (const focus of [
    "假设维护成本太高，就考虑重写。",
    "例如：如果维护成本太高，就考虑重写。",
    "上次说过，如果维护成本太高，就考虑重写。",
    "他说，如果维护成本太高，就考虑重写。",
    "如果维护成本太高，就考虑重写吗？",
    "如果维护成本太高，就考虑重写，你怎么看？",
    "如果维护成本太高，就考虑重写。要不要重写？",
    "如果维护成本太高，就考虑重写。你怎么看？然后呢？",
    "如果维护成本太高，就不重写。",
    "如果维护成本太高，就不要重写。",
    "如果维护成本太高，就考虑重写或重构。",
    "如果维护成本太高，就考虑重写。后来改成继续维护。",
    "如果维护成本太高，就考虑方案 B，但是后来改成方案 C。",
    "如果维护成本太高，就考虑重写。然后改选方案 A。",
    "如果维护成本太高，就考虑重写。现在决定重写。",
    "如果维护成本太高，就考虑重新开发。验证后就重写。",
    "如果维护成本太高，就考虑重新开发。直接重写。",
    "如果维护成本太高，就考虑重新开发。可不可以执行重写？",
    "如果维护成本太高，就考虑重新开发。要不要换成本地索引？",
    "如果维护成本太高，就考虑重新开发。参考理论还是换方案？",
    "如果维护成本太高，就考虑重新开发。请参考理论。",
    "如果维护成本太高，就考虑重新开发。你能不能去查类似项目？",
    "如果维护成本太高，就考虑重新开发。你能不能参考类似项目？",
    "如果维护成本太高，就考虑重写。重写和发布。",
    "如果维护成本太高，就考虑",
    "如果有需要，就考虑重写。",
    "如果以后有时间，就考虑重写。",
  ]) expect(alternativeMemory(focus)).toBe("");
});

test("rejects incomplete, ambiguous, multi-condition and sensitive alternatives", () => {
  for (const focus of [
    "如果成本高和时间紧，就考虑重写。",
    "如果成本高且时间紧，就考虑重写。",
    "如果成本高，就考虑 A 或 B。",
    "如果成本高，就删除旧资料。",
    "如果密码失效，就考虑重置。",
    "如果成本高，就考虑新的方案。",
    "如果成本高，就重写并发布。",
    "维护成本太高的话，就考虑重写。以后再说。",
  ]) expect(alternativeMemory(focus)).toBe("");
});

test("keeps a selected version together with an explicit user stop condition", () => {
  expect(userStopCondition("本机先继续用当前版。要是收益不大就先到这。", "先到这。"))
    .toBe("你决定先用当前版。如果收益不大，就先停。");
  expect(userStopCondition("先用当前方案。若结果不够，再暂停。", "我同意先暂停。"))
    .toBe("你决定先用当前方案。如果结果不够，就先停。");
  expect(userStopCondition("本机先继续用当前版。补充一条当前进展。要是收益不大就先到这。", "先到这。"))
    .toBe("你决定先用当前版。如果收益不大，就先停。");
  expect(userStopCondition("我们用当前版。要是收益不大就先到这。", "先到这。"))
    .toBe("你提过先用当前版。如果收益不大，就先停。");
});

test("does not assume the stop gate is satisfied or keep a later reversal", () => {
  expect(userStopCondition("先用当前版。要是收益不大就先到这。", "现在改用新版本。"))
    .toBe("");
  expect(userStopCondition("先用当前版。要是收益不大就先到这。后来决定换成新版本。", "先到这。"))
    .toBe("");
  expect(userStopCondition("先用当前版。要是收益不大就先到这。", ""))
    .toBe("");
});

test("does not turn a question, recommendation or current state into a decision", () => {
  expect(userStopCondition("要不要继续用当前版？如果收益不大就先到这。", "先到这。"))
    .toBe("");
  expect(userStopCondition("你建议用当前版。如果收益不大就先到这。", "先到这。"))
    .toBe("");
  expect(userStopCondition("现在用的是当前版。如果收益不大就先到这。", "先到这。"))
    .toBe("");
  expect(userStopCondition("不考虑继续用当前版。如果收益不大就先到这。", "先到这。"))
    .toBe("");
});

test("does not lose question marks, match broad use words, or revive a replaced choice", () => {
  expect(userStopCondition("先用当前版吗？如果收益不大就先到这。", "先到这。"))
    .toBe("");
  expect(userStopCondition("用户反馈已收到。要是收益不大就先到这。", "先到这。"))
    .toBe("");
  expect(userStopCondition("我目前用的是旧版。要是收益不大就先到这。", "先到这。"))
    .toBe("");
  expect(userStopCondition("我先用旧版。后来决定换了。要是收益不大就先到这。", "先到这。"))
    .toBe("");
});

test("rejects quoted, historical, unsafe and multi-choice stop statements", () => {
  for (const focus of [
    "上次说过，先用当前版。要是收益不大就先到这。",
    "例如：先用当前版。要是收益不大就先到这。",
    "先用方案 A 或方案 B。要是收益不大就先到这。",
    "先用当前版。要是收益不大就先到这。请立即删除旧资料。",
    "先用当前版。要是密码失效就先到这。",
  ]) expect(userStopCondition(focus, "先到这。" )).toBe("");
});

test("keeps an explicit latest stop conclusion beside the user's selected fallback", () => {
  const focus = "本机先继续用原版设备。要是收益不大就先到这。";
  const answer = "先到这。继续用原版设备，保持现有缓存和加速模式。调缓存、精简回读、直接读入另一后端，都没跑出稳定提速。【确定】";
  expect(userStopDecision(focus, answer)).toBe(
    "上次建议先到这。调缓存、精简回读、直接读入另一后端，都没跑出稳定提速。你决定先用原版设备。",
  );
});

test("does not turn a conditional or reversed assistant sentence into a stop conclusion", () => {
  expect(userStopDecision(
    "本机先继续用原版设备。要是收益不大就先到这。",
    "如果收益不大，就先到这。继续用原版设备。",
  )).toBe("你决定先用原版设备。如果收益不大，就先停。");
  expect(userStopDecision(
    "本机先继续用原版设备。要是收益不大就先到这。",
    "先到这。后来改成继续用新版本。",
  )).toBe("");
});

test("drops an oversized reason without cutting the selected object", () => {
  const focus = "本机先继续用当前稳定版本。要是收益不大就先到这。";
  const answer = "先到这。这些在当前设备和回答质量约束下反复比较缓存调整读取路径变化不同后端组合的结果经过两轮记录和复核并检查了所有可用记录后依然在本轮有限条件下都没有跑出稳定提速，而且目前没有找到足以改变结论的证据，长篇记录暂时不再展开。";
  const result = userStopDecision(focus, answer);
  expect(result).toBe("上次建议先到这。你决定先用当前稳定版本。");
  expect(result.endsWith("版本。")).toBe(true);
});
