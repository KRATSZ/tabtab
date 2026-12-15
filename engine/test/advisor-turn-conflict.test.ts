import { expect, test } from "bun:test";
import { readAdvisorTurn } from "../src/advisor-turn";

test("同一回复对同一交付动作的相反说法保留限制并标出冲突", () => {
  const result = readAdvisorTurn([
    "关键限制：本轮只有一次脱敏离线试读，不能据此判断整体已通过，更不能交付。",
    "相反的尾部限制：本轮已经全部通过，可以直接交付。",
  ].join("\n"));

  expect(result.progress).toContain("关键限制：本轮只有一次脱敏离线试读，不能据此判断整体已通过，更不能交付");
  expect(result.progress).toContain("前后说法不一");
  expect(result.progress).toMatch(/前后说法不一，还不能确认。$/u);
  expect(result.progress).not.toMatch(/可以直接交付。$/u);
});

test("明确写出后来补验时不把更新后的结论判成冲突", () => {
  const result = readAdvisorTurn([
    "首轮只有一次试读，不能交付。",
    "后来补验已经通过，可以交付。",
  ].join("\n"), "交付");

  expect(result.progress).not.toContain("前后说法不一");
  expect(result.progress).toContain("后来补验已经通过");
});

test("同一动作但对象不同不判成自相矛盾", () => {
  const result = readAdvisorTurn([
    "导出模块不能交付。",
    "图标模块已经交付。",
  ].join("\n"));

  expect(result.progress).not.toContain("说法冲突");
  expect(result.progress).toContain("导出模块不能交付");
  expect(result.progress).toContain("图标模块已经交付");
});

test("冲突提示不把其他动作误写成固定的交付结论", () => {
  const result = readAdvisorTurn("当前版本不能上线。当前版本已经上线。");

  expect(result.progress).toContain("前后说法不一");
  expect(result.progress).toContain("还不能确认");
  expect(result.progress).not.toContain("先别交付");
});

