import { expect, test } from "bun:test";
import { groundedCheck, localReply } from "../src/advisor-copy";
import { readAdvisorTurn } from "../src/advisor-turn";

test("keeps a same-object acceptance condition from the current fact", () => {
  const result = groundedCheck(
    "先测试导出",
    "导出尚未测试，正式环境不误发且结果可复核才算通过。",
    "请判断导出结果？",
  );
  expect(result).toEqual({
    reply: "只测一下导出，按“正式环境不误发且结果可复核才算通过”记录结果。",
    replyWhy: "按当前条件核实这一项。",
  });
});

test("keeps an adjacent condition for the same check object", () => {
  const result = groundedCheck(
    "先实测窗口恢复",
    "窗口恢复尚未实测。必须保留未发送草稿和焦点位置。",
    "切回后能否恢复上次回答？",
  );
  expect(result?.reply).toContain("保留未发送草稿和焦点位置");
  expect(result?.reply).not.toContain("发布");
});

test("does not borrow another object's condition or plans, commands, and access holds", () => {
  const cases: [string, string][] = [
    ["导出尚未测试。登录页面必须通过。", "先测试导出"],
    ["导出还没测。登录可用才算通过。", "先测试导出"],
    ["导出还没测。必须删除记录才算通过。", "先测试导出"],
    ["导出尚未测试。示例：正式环境不误发才算通过。", "先测试导出"],
    ["导出尚未测试。计划：正式环境不误发才算通过。", "先测试导出"],
    ["导出尚未测试。请运行命令检查。", "先测试导出"],
    ["导出尚未测试。授权到位后才算通过。", "先测试导出"],
    ["导出尚未测试。这不是通过条件。", "先测试导出"],
  ];
  for (const [progress, next] of cases) {
    expect(groundedCheck(next, progress, "请判断导出结果？")).toBeUndefined();
  }
});

test("keeps an observable failure for reproduction without inventing a lost draft", () => {
  const result = groundedCheck(
    "先复现记忆问题",
    "切回后上次回答消失。草稿仍在。",
    "这次先看现象。",
  );
  expect(result?.reply).toBe("请先复现「切回后上次回答消失」，看看是哪一步出了问题。");
  expect(result?.reply).not.toContain("草稿也丢失");
});

test("uses the narrow memory-recovery synonym only for one clear current failure", () => {
  const result = groundedCheck(
    "先复现记忆问题",
    "切回后恢复上次回答失败。",
    "请先判断这次现象。",
  );
  expect(result?.reply).toBe("请先复现「切回后恢复上次回答失败」，看看是哪一步出了问题。");

  const stateResult = groundedCheck(
    "先复现会话状态恢复问题",
    "切换回项目后对话状态未恢复。",
    "请先判断这次现象。",
  );
  expect(stateResult?.reply).toBe("请先复现「切换回项目后对话状态未恢复」，看看是哪一步出了问题。");

  expect(groundedCheck(
    "先复现记忆问题",
    "切换配色失败。",
    "请先判断这次现象。",
  )).toBeUndefined();
  expect(groundedCheck(
    "先复现记忆问题",
    "切回后回答丢失。支付失败。",
    "请先判断这次现象。",
  )).toBeUndefined();
});

test("turns a table failure label into natural reproduction text", () => {
  const turn = readAdvisorTurn([
    "| 项目 | 结果 |",
    "| --- | --- |",
    "| 切回后恢复上次回答 | 失败：切回后恢复上次回答 |",
  ].join("\n"), "切回对话后是否恢复上次回答？");
  expect(turn.progress).toContain("失败：切回后恢复上次回答");
  expect(groundedCheck(
    "先复现记忆问题",
    turn.progress,
    "请先判断这次现象。",
  )?.reply).toBe("请先复现「切回后恢复上次回答失败」，看看是哪一步出了问题。");
  expect(groundedCheck(
    "先复现记忆问题",
    "失败：切回后恢复上次回答失败。",
    "请先判断这次现象。",
  )?.reply).toBe("请先复现「切回后恢复上次回答失败」，看看是哪一步出了问题。");
});

test("keeps the actual lost history item, not a retained draft", () => {
  const result = groundedCheck(
    "先复现记忆问题",
    "切回后草稿已保留，回答丢失。",
    "请先判断这次现象。",
  );
  expect(result?.reply).toBe("请先复现「回答丢失」，看看是哪一步出了问题。");
  expect(result?.reply).not.toContain("草稿");
  expect(groundedCheck(
    "先复现记忆问题",
    "草稿已保留，回答丢失。",
    "请先判断这次现象。",
  )).toBeUndefined();
});

test("does not match an unrelated failure on a shared status word", () => {
  const result = groundedCheck(
    "先复现支付问题",
    "内存失败，支付失败。",
    "支付为什么失败？",
  );
  expect(result?.reply).toBe("请先复现「支付失败」，看看是哪一步出了问题。");
  expect(result?.reply).not.toContain("内存");
});

test("does not reverse a stop instruction or attach an unrelated failure", () => {
  expect(groundedCheck(
    "先测试导出",
    "导出尚未测试，结果需要可复核才算通过。",
    "先不要测试，只讨论范围。",
  )).toBeUndefined();
  expect(groundedCheck(
    "先复现记忆问题",
    "登录页面失败。",
    "切回后为什么上次回答消失？",
  )).toBeUndefined();
});

test("removes the unsupported round count from the window draft", () => {
  const result = localReply(
    "先核对切回后保留上次判断，资料变更后提醒",
    "已支持切换",
    true,
  );
  expect(result.reply).toContain("判断");
  expect(result.reply).toContain("提醒");
  expect(result.reply).not.toContain("三轮");
});
