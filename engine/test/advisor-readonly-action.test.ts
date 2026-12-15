import { expect, test } from "bun:test";
import { cloudReadOnlyText } from "../src/advisor";

test("recognizes natural material-first verification actions", () => {
  for (const value of [
    "先用错例做一次对照",
    "拿已有记录核对当前判断",
    "做一组小范围对照验证",
    "跑一批旧样本比较结果",
  ]) {
    expect(cloudReadOnlyText(value), value).toBe(true);
  }
});

test("does not treat material-first delivery as a read-only check", () => {
  for (const value of [
    "用新方案直接上线",
    "拿现有版本继续发布",
    "做一轮修复并部署",
  ]) {
    expect(cloudReadOnlyText(value), value).toBe(false);
  }
});
