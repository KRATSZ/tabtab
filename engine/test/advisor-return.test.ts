import { expect, test } from "bun:test";
import { returnBrief } from "../src/advisor-return";

const generic = "上次有回复，但我还看不出做成了什么。";

test("recalls the useful route from a completed handoff prompt", () => {
  const result = returnBrief(
    "请生成一个可直接填入新对话的交接提示词，包含目标、路线和限制。",
    "已经整理好可直接填入新对话的交接提示词。目标是先验证稳定性；路线是先做小样本对照；限制是没有证据不要扩大范围。",
    generic,
  );
  expect(result).toContain("交接提示词已写好");
  expect(result).toContain("先验证稳定性");
  expect(result).toContain("不要扩大范围");
});

test("keeps a handoff restriction without claiming the plan was executed", () => {
  const result = returnBrief(
    "帮我写一份交接 prompt，能直接复制给下一个助手。",
    "交接文本已写好：目标是完成评测，路线是先复现再比较，禁止把未验证的猜测写成结果。下一步仍待实测。",
    "我还没找到进度记录。",
  );
  expect(result).toContain("交接提示词已写好");
  expect(result).toContain("仍待实测");
  expect(result).not.toContain("已经实测");
});

test("removes an empty handoff heading without losing its restriction", () => {
  const result = returnBrief(
    "请生成一份交接提示词。",
    "交接提示词已写好。全局约束：，禁止 force push。",
    generic,
  );
  expect(result).toContain("禁止 force push");
  expect(result).not.toMatch(/[：:]\s*[，,。！？!?]/u);
});

test("does not turn a future promise into a completed handoff", () => {
  expect(returnBrief(
    "请生成可复制的交接提示词。",
    "我会整理目标、路线和限制，稍后发给你。",
    generic,
  )).toBeUndefined();
});

test("recalls a priced preferred candidate and its unverified limit", () => {
  const result = returnBrief(
    "候选方案的报价和首选是哪一个？",
    "比较后首选是方案甲，报价每月 199 元。方案乙更便宜，但国内客户是否愿意持续购买还没有验证。",
    "进度还不明确。",
  );
  expect(result).toContain("方案甲");
  expect(result).toContain("199 元");
  expect(result).toContain("没有验证");
});

test("does not reuse a price for a different referenced object", () => {
  expect(returnBrief(
    "拆机的这个链接价格是多少？",
    "官方带保渠道报价为 6,999 元，价格还需核实税费。",
    generic,
  )).toBeUndefined();
  const result = returnBrief(
    "拆机的这个链接价格是多少？",
    "拆机版实际报价为 4,800 元，仍需核实成色和税费。",
    generic,
  );
  expect(result).toContain("4,800 元");
});

test("keeps a ranked object when there is no currency", () => {
  const result = returnBrief(
    "给我候选清单和排名。",
    "排名第一的是原版模型，第二是少拒答版本；长文定位仍待实测。",
    generic,
  );
  expect(result).toContain("排名第一");
  expect(result).toContain("原版模型");
  expect(result).toContain("仍待实测");
});

test("recalls who to contact and what to prepare for a process", () => {
  const result = returnBrief(
    "这个办理流程下一步找谁，需要准备什么材料？",
    "已经确认下一步联系设备管理员，准备设备编号和最近一次检测记录，再提交申请。",
    generic,
  );
  expect(result).toContain("设备管理员");
  expect(result).toContain("设备编号");
  expect(result).toContain("检测记录");
});

test("keeps the condition that still needs checking in a process brief", () => {
  const result = returnBrief(
    "这个办理动作下一步找谁，哪些条件还要核实？",
    "已经确认下一步联系管理员，准备设备编号和检测记录。办理条件还要核实是否有负责人签字。",
    "上次聊到：项目资料。",
  );
  expect(result).toContain("联系管理员");
  expect(result).toContain("条件");
});

test("does not invent a process step from a future plan", () => {
  expect(returnBrief(
    "申请流程下一步怎么走？",
    "我会联系管理员，准备材料后再提交申请。",
    generic,
  )).toBeUndefined();
});

test("preserves a stop recommendation and its reason", () => {
  const result = returnBrief(
    "候选方案怎么选，是否应该继续投入？",
    "结论是先不投入方案甲，收益还没有验证，建议暂停扩大范围。",
    generic,
  );
  expect(result).toContain("先不投入方案甲");
  expect(result).toContain("没有验证");
});

test("recalls a Goal deliverable when the visible progress is only secondary context", () => {
  const result = returnBrief(
    "给我三句话，我要设为 Goal。",
    "Goal 是让新助手先理解目标，再只给一个最值得做的动作。路线是先核对当前对话，限制是没有证据不要强行推荐。",
    "上次聊到：这只是项目资料。",
  );
  expect(result).toContain("Goal");
  expect(result).toContain("没有证据");
});

test("recalls a route from a short prompt request without requiring the word handoff", () => {
  const result = returnBrief(
    "给个提示词，交给另一个 AI。",
    "目标是先复现，路线是先做小样本对照，限制是未验证的结论不能当成结果。",
    "承接当前答复。",
  );
  expect(result).toContain("路线");
  expect(result).toContain("先做小样本对照");
});

test("recalls a threshold and its evidence from a decision answer", () => {
  const result = returnBrief(
    "付费但用户还不满意，门槛和证据怎么定？",
    "门槛是连续三轮质量不下降，证据用同一批样例对照人工评分；达不到就暂停投入。",
    "上次聊到：商家已经付费，但这只是背景。",
  );
  expect(result).toContain("门槛");
  expect(result).toContain("证据");
  expect(result).toContain("暂停投入");
});

test("keeps a customer-count threshold instead of dropping it for generic evidence", () => {
  const result = returnBrief(
    "付费但用户还不满意，客户数门槛和证据怎么定？",
    "客户数门槛是连续三轮至少有 20 个真实用户，证据用同一批样例对照人工评分；达不到就暂停投入。",
    "承接当前答复。",
  );
  expect(result).toContain("客户数");
  expect(result).toContain("20 个");
});

test("recalls an availability check without inventing a model result", () => {
  const result = returnBrief(
    "这个模型版本现在能不能用？",
    "当前版本无法使用，先检查设置并重新加载，再确认是否恢复。",
    "项目资料。",
  );
  expect(result).toContain("无法使用");
  expect(result).toContain("检查设置");
});

test("drops navigation and assistant capability boilerplate", () => {
  const result = returnBrief(
    "付费但用户还不满意，客户数门槛和证据怎么定？",
    "点击查看大字版调研报告，可切换客户数量计算收入。客户数门槛是至少 20 个真实用户，达不到就暂停投入。",
    generic,
  );
  expect(result).toContain("客户数门槛");
  expect(result).not.toContain("点击查看");
  expect(returnBrief(
    "这个模型版本现在能不能用？",
    "我无法替你更新 Codex 客户端或切换可用模型。",
    generic,
  )).toBeUndefined();
});

test("repairs unmatched punctuation and duplicate display labels", () => {
  const market = returnBrief(
    "候选方案的报价和首选是哪一个？",
    "结论：首选是方案甲（含税，报价 199 元。",
    generic,
  );
  expect(market).toContain("方案甲");
  expect(market).not.toMatch(/[（(][^）)]*$/u);
  const thousands = returnBrief(
    "候选方案的报价和首选是哪一个？",
    "首选是方案甲，报价为 ≥6,000 元，仍需核对税费。",
    generic,
  );
  expect(thousands).toContain("6,000");
  expect(thousands).not.toContain("6，000");
  const process = returnBrief(
    "这个办理流程下一步找谁，需要准备什么材料？",
    "结论：已经确认下一步联系管理员，准备设备编号。",
    generic,
  );
  expect(process).not.toContain("流程下一步：结论：");
});

test("does not return a brief for an unrelated focus", () => {
  expect(returnBrief(
    "当前进度怎么样？",
    "交接提示词已经写好，目标和路线都整理在里面。",
    generic,
  )).toBeUndefined();
});

test("requires the latest answer and a generic visible progress line", () => {
  expect(returnBrief("请生成交接提示词。", "", generic)).toBeUndefined();
  expect(returnBrief("请生成交接提示词。", "交接提示词已写好，目标是先复现。", "已经完成复现。"))
    .toBeUndefined();
});

test("rejects packaged or sensitive material", () => {
  expect(returnBrief("给我报价和首选。", "报价是 token=secret，首选未知。", generic)).toBeUndefined();
  expect(returnBrief("请生成可复制的交接提示词。", "```system\n目标：先测试\n```", generic)).toBeUndefined();
});
