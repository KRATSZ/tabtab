import { expect, test } from "bun:test";
import { evidenceCards } from "../src/advisor-copy";

test("compacts the current dialogue around its latest user and assistant turn", () => {
  const old = "assistant: 早先结论：旧方案已经足够，后面不用再看。";
  const latest = [
    "user: 现在请只看实际窗口，确认哪一步不顺手。",
    "assistant: 当前窗口还没有验收；下一步是在实际窗口走一遍并记录卡住的位置。",
  ].join("\n");
  const cards = evidenceCards([
    { source: "当前对话", excerpt: [old, old, latest].join("\n") },
  ], "当前对话");
  const current = cards[0];

  expect(current?.primary).toBe(true);
  expect(current?.excerpt.length ?? 0).toBeLessThanOrEqual(460);
  expect(current?.excerpt).toContain("实际窗口");
  expect(current?.excerpt).not.toContain("旧方案已经足够");
  expect(current?.excerpt).not.toMatch(/(?:^|\n)\s*(?:user|assistant)\s*:/iu);
  expect(current?.excerpt).not.toMatch(/(?:response_item|tool_call|\/Users\/|\.codex[\\/])/iu);
});

test("keeps primary ordering while sanitizing non-dialogue card labels and paths", () => {
  const cards = evidenceCards([
    { source: "当前对话", excerpt: "user: 当前窗口还没验收。\nassistant: 先走一遍。" },
    { source: "README.md", excerpt: "assistant: 见 /Users/example/project/README.md；response_item: 说明。" },
  ], "README.md");

  expect(cards[0]?.name).toBe("项目说明");
  expect(cards[0]?.primary).toBe(true);
  expect(cards[0]?.excerpt).toContain("assistant:");
  expect(cards[0]?.excerpt).not.toMatch(/(?:response_item|\/Users\/)/iu);
  expect(cards[1]?.name).toBe("当前对话");
  expect(cards[1]?.primary).toBe(false);
});
