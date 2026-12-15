import { expect, test } from "bun:test";
import { choiceGap } from "../src/advisor-hold";

test("turns a choice-changing evidence gap into a read-only hold", () => {
  expect(choiceGap(
    "现在不能定。缺每周数据量和备份恢复时间；这两项会改变选择。先补这两条证据，再决定。",
    "报表工具选 Metabase 还是 Superset？我想今天定下来。",
  )).toEqual({
    next: "先核对每周数据量和备份恢复时间的现有记录",
    reason: "缺少会改变选择的关键证据，先别定。",
    reply: "先别定。请核对每周数据量和备份恢复时间的现有记录，缺哪项就明说。",
    replyWhy: "关键证据还没核实，先别替你选。",
  });
});

test("accepts evidence-list variants without inventing a test", () => {
  const result = choiceGap(
    "目前无法选择。缺少用户反馈记录、恢复时长和适用条件；这些缺口会影响取舍。先核对现有记录，再决定。",
    "这两款哪一个更稳？",
  );
  expect(result?.reply).toBe("先别定。请核对用户反馈记录、恢复时长和适用条件的现有记录，缺哪项就明说。");
  expect(result?.reply).not.toMatch(/测试|实测|测量|运行|执行|修改|发布/);
});

test("rejects controls, unrelated gaps, defects, actions, history, secrets, and resolved evidence", () => {
  const answer = "现在不能定。缺每周数据量和备份恢复时间；这两项会改变选择。先补证据，再决定。";
  expect(choiceGap(answer, "报表工具选 A 还是 B？不要给我下一步建议。")).toBeUndefined();
  expect(choiceGap("现在不能定。缺字和缺陷；这两项会改变选择。先补证据。", "选哪个？")).toBeUndefined();
  expect(choiceGap("现在不能定。缺少同题实测；这会改变选择。先开始测试。", "哪款更好？")).toBeUndefined();
  expect(choiceGap("假设现在不能定。缺每周数据量；会改变选择。先补证据。", "哪款更好？")).toBeUndefined();
  expect(choiceGap("现在不能定。缺 token 记录；会改变选择。先补证据。", "哪款更好？")).toBeUndefined();
  expect(choiceGap("现在不能定。缺每周数据量；会改变选择。先补证据。已补齐。", "哪款更好？")).toBeUndefined();
  expect(choiceGap(answer, "上次哪款更好？")).toBeUndefined();
  expect(choiceGap(answer, "项目现在进展如何？")).toBeUndefined();
});
