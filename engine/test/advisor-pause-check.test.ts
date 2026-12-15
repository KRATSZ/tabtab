import { expect, test } from "bun:test";
import { pauseThenCheck } from "../src/advisor-pause-check";

test("extracts the adjacent pause and concrete trial from the Codex example", () => {
  const result = pauseThenCheck(
    "**我的建议是先不继续加功能了。** 下一步拿你真实的几个项目试用，重点验证它是否真的能帮你迅速找回思路、做出判断。",
  );
  expect(result).toEqual({
    next: "先别加功能",
    reply: "先别加功能。请用几个真实项目试试，看看能不能帮我迅速找回思路、做出判断。",
    reason: "先核实能不能帮我迅速找回思路、做出判断，再决定是否继续扩展。",
  });
});

test("works for another software and preserves the stated result", () => {
  const result = pauseThenCheck(
    "建议先暂停插件的功能扩展。接下来在两个现有项目里试用，确认它能否让我更快找到入口。",
  );
  expect(result?.reply).toBe("先暂停插件的功能扩展。请在两个现有项目里试试，看看能不能让我更快找到入口。");
  expect(result?.reason).toContain("更快找到入口");
});

test("keeps a bounded condition after pausing a concrete increase", () => {
  const result = pauseThenCheck(
    "我的建议是先暂停继续增加玄关收纳架的功能。下一步用两个现有纸箱按候选尺寸试试，看看开门和取鞋能不能同时顺手。只有净宽和取放动作都不再冲突，才值得继续改图；如果仍然挡门，就放弃这个尺寸。",
  );
  expect(result?.next).toBe("先暂停增加玄关收纳架的功能");
  expect(result?.reply).toContain("开门和取鞋能不能同时顺手");
  expect(result?.reason).toContain("开门和取鞋能不能同时顺手");
});

test("accepts a bounded increase target outside feature wording", () => {
  const result = pauseThenCheck(
    "我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到可靠的末班车或停车费用前，不要把路线当成定稿。",
  );
  expect(result?.next).toBe("先别增加周末行程");
  expect(result?.reply).toContain("返程时间和总花费能不能同时成立");
  expect(result?.reply).not.toContain("末班车");
});

test("adds only an explicitly stated missing item from the same answer", () => {
  const result = pauseThenCheck(
    "返程时间还算清楚，但停车费更没有进入总额。\n\n我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到可靠的末班车或停车费用前，不要把路线当成定稿。",
  );
  expect(result?.reply).toBe(
    "先别增加周末行程。停车费还没算进总额。请用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。",
  );
});

test("does not repeat an item that the answer says is already included", () => {
  const result = pauseThenCheck(
    "停车费已经计入总额。\n\n我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到可靠的末班车或停车费用前，不要把路线当成定稿。",
  );
  expect(result?.reply).toBe(
    "先别增加周末行程。请用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。",
  );
});

test("does not turn a negated omission into a missing item", () => {
  const result = pauseThenCheck(
    "停车费没有漏算，已经进入总额。\n\n我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到可靠的末班车或停车费用前，不要把路线当成定稿。",
  );
  expect(result?.reply).toBe(
    "先别增加周末行程。请用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。",
  );
});

test("does not repeat an omission that was corrected later in the same paragraph", () => {
  const result = pauseThenCheck(
    "服务费没有计入总额。刚才已补上服务费。\n\n我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到服务费用前，不要把路线当成定稿。",
  );
  expect(result?.reply).toBe(
    "先别增加周末行程。请用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。",
  );
});

test("recognizes both explicit and carried corrections after an omission", () => {
  const answers = [
    "服务费没有计入总额。服务费刚刚已经补上了。\n\n我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到服务费用前，不要把路线当成定稿。",
    "服务费没有计入总额。后来已经补上了。\n\n我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到服务费用前，不要把路线当成定稿。",
  ];
  for (const answer of answers) {
    const result = pauseThenCheck(answer);
    expect(result?.reply).toBe(
      "先别增加周末行程。请用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。",
    );
  }
});

test("ignores hypothetical, quoted, and truncated omission subjects", () => {
  const cases = [
    "如果服务费没有计入总额，才需要调整预算。\n\n我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到服务费用前，不要把路线当成定稿。",
    "「服务费没有计入总额。」\n\n我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到服务费用前，不要把路线当成定稿。",
    "这是一段超过十八个字的非常长的项目费用名称没有计入总额。\n\n我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到费用名称前，不要把路线当成定稿。",
  ];
  for (const answer of cases) {
    const result = pauseThenCheck(answer);
    expect(result?.reply).toBe(
      "先别增加周末行程。请用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。",
    );
  }
});

test("does not split a conditional omission after its comma", () => {
  const result = pauseThenCheck(
    "如果更换方案，服务费没有计入总额，才需要调整预算。\n\n我的建议是先别继续增加周末行程。下一步用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。拿不到服务费用前，不要把路线当成定稿。",
  );
  expect(result?.reply).toBe(
    "先别增加周末行程。请用现有班次表和预算表试试，看看返程时间和总花费能不能同时成立。",
  );
});

test("requires a complete item mention instead of a two-character prefix", () => {
  for (const item of ["运费补贴", "会场押金"]) {
    const anchor = item === "运费补贴" ? "运费明细" : "会场人数";
    const result = pauseThenCheck(
      `${item}没有计入清单。\n\n我的建议是先别继续增加功能。下一步用两个现有项目试试，看看流程是否顺手。拿不到${anchor}前，不要继续扩展。`,
    );
    expect(result?.reply).toBe("先别增加功能。请用两个现有项目试试，看看流程是否顺手。");
  }
});

test("preserves the source verb for non-budget omissions", () => {
  const result = pauseThenCheck(
    "观察名单还没有纳入队列。\n\n我的建议是先暂停继续增加功能。下一步用两个现有项目试试，看看流程是否顺手。拿不到观察名单前，不要继续扩展。",
  );
  expect(result?.reply).toContain("观察名单还没纳入队列");
});

test("keeps a condition-only continuation boundary in the original reply", () => {
  const result = pauseThenCheck(
    "我的建议是先暂停继续增加玄关收纳架的功能。下一步用两个现有纸箱按候选尺寸试试，看看开门和取鞋能不能同时顺手。只有净宽和取放动作都不再冲突，才值得继续改图；如果仍然挡门，就放弃这个尺寸。",
  );
  expect(result?.reply).toBe(
    "先暂停增加玄关收纳架的功能。请用两个现有纸箱按候选尺寸试试，看看开门和取鞋能不能同时顺手。",
  );
});

test("accepts a comma-tight action and check in one sentence", () => {
  const result = pauseThenCheck(
    "我的建议是暂缓继续打磨设置页，下一步用三个项目走一遍，看看导航是否清楚。",
  );
  expect(result?.reply).toBe("先暂停打磨设置页。请用三个项目走一遍，看看导航是否清楚。");
});

test("allows the check to be a directly following sentence", () => {
  const result = pauseThenCheck(
    "建议先不再增加新功能。下一步用两个真实项目试用。重点验证它有没有帮我更快做判断。",
  );
  expect(result?.reply).toBe("先别增加新功能。请用两个真实项目试试，看看有没有帮我更快做判断。");
});

test("requires both an explicit extension pause and a concrete result", () => {
  expect(pauseThenCheck("建议先暂停一下。下一步拿几个项目试用，看看是否有用。"))
    .toBeUndefined();
  expect(pauseThenCheck("下一步拿几个项目试用，看看是否有用。"))
    .toBeUndefined();
  expect(pauseThenCheck("建议先暂停功能扩展。下一步拿几个项目试用。"))
    .toBeUndefined();
});

test("does not join separate paragraphs or skip an intervening sentence", () => {
  expect(pauseThenCheck(
    "建议先暂停功能扩展。\n\n下一步拿几个项目试用，看看是否有用。",
  )).toBeUndefined();
  expect(pauseThenCheck(
    "建议先暂停功能扩展。先把背景再说清楚。下一步拿几个项目试用，看看是否有用。",
  )).toBeUndefined();
});

test("rejects execution, release, sensitive, and external-action checks", () => {
  const unsafe = [
    "建议先暂停功能扩展。下一步发布到生产环境验证是否稳定。",
    "建议先暂停功能扩展。下一步运行命令检查是否稳定。",
    "建议先暂停功能扩展。下一步请授权访问项目，验证是否有用。",
    "建议先暂停功能扩展。下一步发送给用户试用，看看是否有价值。",
    "建议先暂停功能扩展。下一步用真实数据测试，看看是否准确。",
  ];
  for (const answer of unsafe) expect(pauseThenCheck(answer)).toBeUndefined();
});

test("rejects quoted, historical, and ambiguous answers", () => {
  const cases = [
    "例如，建议先暂停功能扩展。下一步用两个项目试用，看看是否有用。",
    "上次建议先暂停功能扩展。下一步用两个项目试用，看看是否有用。",
    "建议先暂停功能扩展，原因是现在还不确定。下一步用两个项目试用，看看是否有用。",
    "建议先暂停发布。下一步用两个项目试用，看看是否有用。",
    "建议先暂停功能扩展。下一步试试看。",
  ];
  for (const answer of cases) expect(pauseThenCheck(answer)).toBeUndefined();
});

test("keeps provided numbers but never invents a threshold", () => {
  const result = pauseThenCheck(
    "建议先别继续加功能。下一步用三个现有项目试试，看看它能不能在两分钟内帮我找到判断依据。",
  );
  expect(result?.reply).toContain("三个现有项目");
  expect(result?.reply).toContain("两分钟内");
  expect(result?.reply).not.toMatch(/\d+%|至少|达到/);
});

test("ignores a quoted product label before an independent unquoted recommendation", () => {
  const result = pauseThenCheck(
    "开头只是说明「项目参谋」这个称呼。\n\n建议先暂停功能扩展。下一步用两个项目试用，看看是否有用。",
  );
  expect(result?.next).toBe("先暂停功能扩展");
});

test("keeps quoted advice, later reversals, and multiple recommendations blocked", () => {
  expect(pauseThenCheck(
    "开头引用：\n\n「建议先暂停功能扩展。\n\n下一步用两个项目试用，看看是否有用。」",
  )).toBeUndefined();
  expect(pauseThenCheck(
    "建议先暂停功能扩展。下一步用两个项目试用，看看是否有用。后来决定继续开发。",
  )).toBeUndefined();
  expect(pauseThenCheck(
    "建议先暂停功能扩展。下一步用两个项目试用，看看是否有用。另一个建议是继续完善功能。",
  )).toBeUndefined();
  expect(pauseThenCheck(
    "建议先暂停功能扩展。下一步用两个项目试用，看看是否有用。\n\n建议改为继续完善功能。",
  )).toBeUndefined();
});

test("does not borrow an unrelated later condition", () => {
  const result = pauseThenCheck(
    "建议先暂停功能扩展。下一步用两个项目试用，看看是否有用。旁边另一份报告只有资料齐全才继续。",
  );
  expect(result?.reply).toBe("先暂停功能扩展。请用两个项目试试，看看有没有用。");
  expect(result?.reply).not.toContain("资料齐全");
});

test("falls back to the original reply when the added condition is too long", () => {
  const result = pauseThenCheck(
    "建议先暂停功能扩展。下一步用两个现有项目试用，看看它能不能让我在不同团队和不同任务里快速找回上次停下的工作、记住已经确认的限制、发现遗漏条件并给出唯一下一步。只有这项检查在不同项目、不同时间段和不同输入下都能重复得到一致结果并且没有新的遗漏，才值得继续改动和继续完善当前方案的整体实现细节内容。",
  );
  expect(result?.reply).toBe(
    "先暂停功能扩展。请用两个现有项目试试，看看能不能让我在不同团队和不同任务里快速找回上次停下的工作、记住已经确认的限制、发现遗漏条件并给出唯一下一步。",
  );
  expect(result?.reply).not.toContain("只有这项检查");
});

test("accepts a generic explicit use-or-take trial without project-specific nouns", () => {
  const result = pauseThenCheck(
    "建议先暂停功能扩展。下一步用几本读过的书试用，看看是否有用。",
  );
  expect(result?.reply).toBe("先暂停功能扩展。请用几本读过的书试试，看看有没有用。");
  expect(pauseThenCheck(
    "建议先暂停功能扩展。下一步用命令试用，看看是否有用。",
  )).toBeUndefined();
});

test("keeps a past reading position when it is part of the current resume goal", () => {
  const result = pauseThenCheck(
    "已经保留原来的笔记，换了阅读界面。切换章节还没有完整复测。\n\n**我的建议是先不继续加功能了。** 下一步用几本读过的书试用，重点验证它能不能帮你找回上次读到的位置。",
  );
  expect(result).toEqual({
    next: "先别加功能",
    reply: "先别加功能。请用几本读过的书试试，看看能不能帮我找回上次读到的位置。",
    reason: "先核实能不能帮我找回上次读到的位置，再决定是否继续扩展。",
  });
});

test("does not turn historical conclusions into a current check goal", () => {
  const historical = [
    "建议先暂停功能扩展。下一步用两个项目试用，看看上次的结论是否有用。",
    "建议先暂停功能扩展。下一步用两个项目试用，看看之前提到的方案是否合适。",
    "建议先暂停功能扩展。下一步用两个项目试用，看看上次的建议是否还成立。",
  ];
  for (const answer of historical) expect(pauseThenCheck(answer)).toBeUndefined();
});
