import { expect, test } from "bun:test";
import { evidenceHold } from "../src/advisor-hold";

test("holds a comparison when same-question evidence is missing", () => {
  const result = evidenceHold("两种方案不能直接比较，缺少同一组题的对比结果。", "现在选哪个？");
  expect(result).toEqual({
    next: "先核对同一组题的对比结果",
    reason: "缺少同一组题的对比证据，先别选。",
    reply: "先别选。等两边都答过同一组题，再看谁表现更好。",
    replyWhy: "还没有同一组题的对比证据，先别急着选。",
  });
});

test("keeps same-condition evidence distinct from same-question evidence", () => {
  const result = evidenceHold("两种方案不能直接比较，缺少同条件的对比结果。", "现在选哪个？");
  expect(result).toEqual({
    next: "先核对相同条件下的对比结果",
    reason: "缺少相同条件下的对比证据，先别选。",
    reply: "先别选。等两边都在相同条件下有结果，再看谁表现更好。",
    replyWhy: "还没有相同条件下的对比证据，先别急着选。",
  });
});

test("does not turn a completed same-question test into a comparison hold", () => {
  expect(evidenceHold("同题测过了，部署还没完成。", "现在选哪个？")).toBeUndefined();
});

test("holds an explicit comparison when same-question or same-condition measurement is missing", () => {
  expect(evidenceHold("两款谁更合适，我们还没有同题实测。", "这两款谁更稳？")).toMatchObject({
    next: "先核对同一组题的对比结果",
    replyWhy: "还没有同一组题的对比证据，先别急着选。",
  });
  expect(evidenceHold("两款还没有同条件实测。", "这两款谁更稳？")).toMatchObject({
    next: "先核对相同条件下的对比结果",
    replyWhy: "还没有相同条件下的对比证据，先别急着选。",
  });
});

test("keeps a current comparison question inside an inline condition", () => {
  const result = evidenceHold(
    "两款谁更适合，我们还没有同题实测。已有选型，但尚未完成实测。",
    "如果只看实际表现，哪款更好？",
  );
  expect(result).toMatchObject({
    next: "先核对同一组题的对比结果",
    replyWhy: "还没有同一组题的对比证据，先别急着选。",
  });
});

test("keeps explicit hypothetical and historical comparison boundaries blocked", () => {
  const progress = "两款谁更适合，我们还没有同题实测。";
  expect(evidenceHold(progress, "假设只看实际表现，哪款更好？")).toBeUndefined();
  expect(evidenceHold(progress, "上次哪款更好？")).toBeUndefined();
  expect(evidenceHold(progress, "不做决定。哪款更好？")).toBeUndefined();
  expect(evidenceHold(progress, "只讨论。哪款更好？")).toBeUndefined();
});

test("does not carry the inline comparison exception into other hold types", () => {
  expect(evidenceHold(
    "真实付费意愿还没有验证，现在要决定是否投入开发。",
    "如果只看实际表现，哪款更好？",
  )).toBeUndefined();
  expect(evidenceHold(
    "当前只有一次结果可用，其他范围尚未复测。",
    "如果只看实际表现，哪款更好？",
  )).toBeUndefined();
});

test("keeps a one-run conclusion inside its tested scope", () => {
  const result = evidenceHold(
    "新版报告已完成并审阅。目前只有一次结果可用。不同负载和全新环境尚未复测。",
    "这份结论可以推广吗？",
  );
  expect(result).toEqual({
    next: "先核对已验证和未复测的范围",
    reason: "只有局部结果，先别把它当成全部条件都成立。",
    reply: "先把结论限定在这次验证的范围，没复测的部分先不算通过。",
    replyWhy: "只有局部结果，先限定范围。",
  });
});

test("recognizes a local result with a broader range still missing", () => {
  const result = evidenceHold("小范围运行已完成，尚缺不同范围复核。", "这份结果能推广吗？");
  expect(result?.next).toBe("先核对已验证和未复测的范围");
});

test("holds development investment without real payment or renewal evidence", () => {
  const result = evidenceHold("真实付费意愿还没有验证，现在要决定是否投入开发。", "要不要继续投入开发？");
  expect(result).toEqual({
    next: "先核对用户是否愿意付费",
    reason: "还不知道用户愿不愿意付费。",
    reply: "先确认用户愿不愿意付费。",
    replyWhy: "还不知道用户愿不愿意付费。",
  });
});

test("requires explicit willingness evidence before holding an investment decision", () => {
  expect(evidenceHold("付费页面尚未上线。", "要不要继续投入开发？")).toBeUndefined();
  expect(evidenceHold("付费按钮还没验证。", "要不要继续投入开发？")).toBeUndefined();
  expect(evidenceHold("付费意愿是否足够，还没验证。", "要不要继续投入开发？")).toMatchObject({
    reason: "还不知道用户愿不愿意付费。",
    reply: "先确认用户愿不愿意付费。",
    replyWhy: "还不知道用户愿不愿意付费。",
  });
  expect(evidenceHold("用户是否愿意按这个价持续购买，还没有验证。", "要不要继续投入开发？")).toMatchObject({
    reason: "还不知道用户愿不愿意持续付费。",
    reply: "先确认用户愿不愿意持续付费。",
    replyWhy: "还不知道用户愿不愿意持续付费。",
  });
  expect(evidenceHold("未验证持续购买意愿。", "要不要继续投入开发？")).toMatchObject({
    reason: "还不知道用户愿不愿意持续付费。",
    reply: "先确认用户愿不愿意持续付费。",
    replyWhy: "还不知道用户愿不愿意持续付费。",
  });
});

test("does not turn unrelated, historical, hypothetical, resolved, or permission text into a hold", () => {
  const cases: [string, string][] = [
    ["当前结果已完成，两个方案已有同条件对比结果。", "现在选哪个？"],
    ["上次缺少同题对比结果。", "现在选哪个？"],
    ["如果缺少同题结果，就不能比较。", "现在选哪个？"],
    ["只讨论是否比较，不做决定。", "现在选哪个？"],
    ["当前只有一次结果可用，授权还没到。", "这份结论可以推广吗？"],
    ["当前只有一次结果可用，其他范围尚未复测。", "怎么做实验？"],
    ["当前只有一次结果可用，其他范围尚未复测。", ""],
    ["已有付费用户，部署尚未完成。", "要继续开发吗？"],
    ["两款尚未比较耗电。", "现在选哪个？"],
    ["项目还没有测试。", "这两款谁更稳？"],
    ["我们还没有同题实测。", "项目现在进展如何？"],
    ["两款同题实测已完成，部署还没完成。", "这两款谁更稳？"],
    ["新环境尚未配置。", "这份结论可以推广吗？"],
    ["只有一次结果可用，部署尚未完成。", "这份结论可以推广吗？"],
    ["只有一次结果可用，其他范围尚未配置。", "这份结论可以推广吗？"],
    ["真实付费意愿已经验证，续费证据已补齐。", "要不要继续投入开发？"],
  ];
  for (const [progress, focus] of cases) expect(evidenceHold(progress, focus)).toBeUndefined();
});

test("does not treat a formatted number as a separate comparison signal", () => {
  const result = evidenceHold("仅有 1,024 条记录，其他条件尚未复测。", "这份结论可以推广吗？");
  expect(result).toBeDefined();
  expect(result?.reply).toContain("限定");
});
