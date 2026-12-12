import { expect, test } from "bun:test";
import type { BriefBody } from "../src/brief";
import { hasDraftContent, honorsDraft, mergeDraftPriority, respectDraftConstraints } from "../src/draft-priority";

const draft = "帮我把导出表格改成带 BOM 的 CSV";
const local: BriefBody = {
  status_line: "当前会话「帮我把导出表格改成带 BOM 的 CSV」",
  next_prompts: ["，用空表验证表头仍能导出"],
  compact_brief: draft,
  chain: [{ label: "导出表格改成带 BOM 的 CSV", state: "current" }],
};
const cloud: BriefBody = {
  status_line: "抗体验证方案待核对",
  next_prompts: ["核对抗体验证方案"],
  compact_brief: "旧会话围绕抗体验证。",
  chain: [{ label: "核对抗体验证", state: "current" }],
};

test("only meaningful words in the first suggestion or current chain step count", () => {
  expect(honorsDraft(cloud, draft)).toBe(false);
  expect(honorsDraft({
    next_prompts: [...cloud.next_prompts, "改成带 BOM 的 CSV"],
    chain: [...cloud.chain!, { label: "准备 CSV", state: "next" }],
  }, draft)).toBe(false);
  expect(honorsDraft({ next_prompts: ["核对表 格字段"] }, draft)).toBe(true);
  expect(honorsDraft({
    ...cloud, chain: [{ label: "验证全角 ｂｏｍ", state: "current" }],
  }, draft)).toBe(true);
});

test("English words and numeric values match whole terms case-insensitively", () => {
  expect(honorsDraft({ next_prompts: ["Check the CSVX and BOMBER options"] },
    "Please change the CSV format to use BOM")).toBe(false);
  expect(honorsDraft({ next_prompts: ["Check the CSVX and BOMBER options"] }, "CSV BOM")).toBe(false);
  expect(honorsDraft({ next_prompts: ["Validate csv encoding"] }, "CSV BOM")).toBe(true);
  expect(honorsDraft({ next_prompts: ["Validate csv encoding"] }, "C\u200bSV")).toBe(true);
  expect(honorsDraft({ next_prompts: ["核对 142 和 420"] }, "42")).toBe(false);
  expect(honorsDraft({ next_prompts: ["核对编号４２"] }, "42")).toBe(true);
  expect(honorsDraft({ next_prompts: ["核对 42.8"] }, "42")).toBe(false);
  expect(honorsDraft({ next_prompts: ["核对 42.8"] }, "42.8")).toBe(true);
});

test("a long draft can match a specific term near its end without accepting filler overlap", () => {
  const long = "现在需要处理。".repeat(530) + "核对 Spectrometer";
  expect(honorsDraft({ next_prompts: ["现在核对传感器"] }, long)).toBe(false);
  expect(honorsDraft({ next_prompts: ["校验 spectrometer 数据"] }, long)).toBe(true);
});

test.each(["", "　\t \n", "…… ！？（）", "✨\n[REDACTED] !!!"])(
  "draft with no content (%j) does not restrict upgrades", value => {
    expect(hasDraftContent(value)).toBe(false);
    expect(honorsDraft(cloud, value)).toBe(true);
  },
);

test("the fallback skips duplicate and explicitly conflicting additions and keeps the local object if empty", () => {
  const rejected = { ...cloud, next_prompts: [
    "用空表验证表头仍能导出！", "把默认输出改成无 BOM 的 CSV", "把表格改为 XLSX",
  ] };
  expect(mergeDraftPriority(local, rejected, draft)).toBe(local);
  expect(mergeDraftPriority(local, undefined, draft)).toBe(local);
  expect(mergeDraftPriority(local, { ...cloud, next_prompts: [] }, draft)).toBe(local);

  const localWithFollowup = { ...local, next_prompts: [...local.next_prompts, "验证空表导出"] };
  const related = "核对 CSV 输出开头的编码标记";
  const mixed = { ...cloud, next_prompts: [...rejected.next_prompts, "验证空表导出！", ...cloud.next_prompts, related] };
  expect(mergeDraftPriority(localWithFollowup, mixed, draft)).toEqual({
    ...localWithFollowup, next_prompts: [...localWithFollowup.next_prompts, related],
  });
  expect(mergeDraftPriority(local, { ...cloud, next_prompts: ["Export with BOM"] }, "Export CSV without BOM")).toBe(local);
  expect(mergeDraftPriority(local, { ...cloud, next_prompts: ["修改 shell"] }, "先改引擎，不改 shell")).toBe(local);
  expect(mergeDraftPriority(local, { ...cloud, next_prompts: ["禁用自动重试", "验证自动重试"] }, "启用自动重试").next_prompts)
    .toEqual([...local.next_prompts, "验证自动重试"]);
});

test("continued suggestions keep the original format and inclusion constraints", () => {
  const additions = ["，再验证中文表头", "把表格改为 XLSX", "去掉 BOM"];
  expect(respectDraftConstraints(additions, draft)).toEqual(["，再验证中文表头"]);
});
