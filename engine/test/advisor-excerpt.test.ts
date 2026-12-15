import { expect, test } from "bun:test";
import { compactExcerptForCard, currentExcerpt } from "../src/advisor-excerpt";

test("keeps a short multi-turn dialogue in order", () => {
  const dialogue = [
    "user: 第一问",
    "assistant: 第一答",
    "user: 第二问",
    "assistant: 第二答",
  ].join("\n");
  expect(currentExcerpt(dialogue)).toBe(dialogue);
});

test("retains an existing untagged lead without inventing a role", () => {
  const dialogue = "session-only\nuser: 当前问题\nassistant: 当前回答";
  expect(currentExcerpt(dialogue)).toBe(dialogue);
});

test("drops a broken old lead but keeps the latest complete pair", () => {
  const old = "assistant: " + "旧结论".repeat(500);
  const dialogue = `${old}\nuser: 最新问题\nassistant: 最新回答`;
  const excerpt = currentExcerpt(dialogue);
  expect(excerpt.length).toBeLessThanOrEqual(1400);
  expect(excerpt).toContain("user: 最新问题");
  expect(excerpt).toContain("assistant: 最新回答");
  expect(excerpt).not.toContain("旧结论");
});

test("marks a user tail when the cut is inside the user body", () => {
  const dialogue = `user: ${"很长的问题内容".repeat(240)}\nassistant: 回答在尾部`;
  const excerpt = currentExcerpt(dialogue);
  expect(excerpt.length).toBeLessThanOrEqual(1400);
  expect(excerpt).toMatch(/^user: \[…\] /u);
  expect(excerpt).toContain("assistant: 回答在尾部");
});

test("does not lose the latest user when role prefixes push a two-message tail over the bound", () => {
  const dialogue = `user: ${"问".repeat(700)}\nassistant: ${"答".repeat(700)}`;
  const excerpt = currentExcerpt(dialogue);
  expect(excerpt.length).toBeLessThanOrEqual(1400);
  expect(excerpt).toMatch(/^user: /u);
  expect(excerpt).toContain("assistant: ");
});

test("does not invent a user when only an assistant tail remains", () => {
  const dialogue = `user: ${"旧问题".repeat(500)}\nassistant: ${"长回答".repeat(500)}`;
  const excerpt = currentExcerpt(dialogue);
  expect(excerpt.length).toBeLessThanOrEqual(1400);
  expect(excerpt).not.toMatch(/^user:/u);
  expect(excerpt).toMatch(/^assistant: \[…\] /u);
});

test("an unanswered latest user cannot borrow the previous answer", () => {
  const dialogue = [
    "user: 旧问题",
    "assistant: 旧回答",
    "user: 新问题还没有答复",
  ].join("\n");
  const excerpt = currentExcerpt(dialogue);
  expect(excerpt).toContain("user: 新问题还没有答复");
  expect(excerpt).toContain("旧回答");
  expect(excerpt).toMatch(/user: 新问题还没有答复$/u);
});

test("does not keep an isolated old assistant after a cut-off pair", () => {
  const dialogue = [
    `user: ${"旧问题".repeat(500)}`,
    "assistant: 旧回答",
    "user: 最新问题",
    "assistant: 最新回答",
  ].join("\n");
  const excerpt = currentExcerpt(dialogue);
  expect(excerpt).not.toContain("旧回答");
  expect(excerpt).toContain("user: 最新问题");
  expect(excerpt).toContain("assistant: 最新回答");
});

test("size trimming removes an old user and its answer together", () => {
  const dialogue = [
    "user: 旧问题",
    `assistant: ${"旧回答".repeat(700)}`,
    "user: 最新问题",
    "assistant: 最新回答",
  ].join("\n");
  const excerpt = currentExcerpt(dialogue);
  expect(excerpt).not.toContain("旧问题");
  expect(excerpt).not.toContain("旧回答");
  expect(excerpt).toContain("user: 最新问题");
});

test("keeps multiple assistant broadcasts attached to the latest user", () => {
  const dialogue = [
    "user: 运行检查",
    "assistant: 正在检查",
    "assistant: 检查完成",
  ].join("\n");
  expect(currentExcerpt(dialogue)).toBe(dialogue);
});

test("handles an empty user turn without retaining an old answer", () => {
  const dialogue = [
    "user: 旧问题",
    "assistant: 旧回答",
    "user:",
  ].join("\n");
  expect(currentExcerpt(dialogue)).toBe("");
  expect(currentExcerpt("   \n\t")).toBe("");
});

test("compact card prefers the last question and answer and stays bounded", () => {
  const card = compactExcerptForCard([
    "user: 旧问题",
    "assistant: 旧回答",
    "user: 最新问题",
    "assistant: 最新回答，包含结果",
  ].join("\n"));
  expect(card).toContain("你问：最新问题");
  expect(card).toContain("上次回复：最新回答，包含结果");
  expect(card).not.toContain("旧回答");
  expect(card.length).toBeLessThanOrEqual(460);
});

test("compact card never exposes obvious credentials or paths", () => {
  const card = compactExcerptForCard([
    "user: 检查 token=sk-super-secret-value-1234",
    "assistant: 访问 /Users/example/project 后完成",
  ].join("\n"));
  expect(card).not.toContain("sk-super-secret-value-1234");
  expect(card).not.toContain("/Users/example/project");
});

