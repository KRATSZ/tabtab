import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advise } from "../src/advisor";
import { hasFocusUserControl, hasHoldFocusControl, isConstraintReleaseIntent } from "../src/advisor-control";
import { type ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { SecretScrubber } from "../src/scrubber";

async function localReport(focus: string) {
  const root = await mkdtemp(join(tmpdir(), "pt-advisor-control-intent-"));
  const repo = join(root, "project");
  await mkdir(repo);
  await writeFile(join(repo, "README.md"), "项目目标：保留安全边界。\n当前进度：正在讨论。\n");
  const store = new MainlineStore(join(root, "state.json"));
  const transcript: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex",
      text: "fixture transcript",
      activeThreadId: "control-intent-thread",
      threadMatch: "key" as const,
      recentDialogue: `user: ${focus}`,
    }),
  };
  try {
    return await advise(repo, { appBundle: "com.openai.codex", sessionKey: "exact", advisor: true },
      store.project(repo), {}, [transcript], {}, new SecretScrubber(), fetch,
      new AbortController().signal);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("release-of-old-constraints is not a stop or hold control", () => {
  for (const text of [
    "不要受原方案限制。",
    "不要被旧设计限制。",
    "别被旧思路绑住。",
    "不要受到原本这些约束。",
    "不要受之前的实现约束。",
  ]) {
    expect(isConstraintReleaseIntent(text), text).toBe(true);
    expect(hasFocusUserControl(text), text).toBe(false);
    expect(hasHoldFocusControl(text), text).toBe(false);
  }
});

test("permission, safety, execution, and old configuration wording stays controlled", () => {
  for (const text of [
    "不要受原本的权限限制。",
    "不要受原本的执行限制。",
    "不要受原本的安全限制。",
    "不要受原本的预算限制。",
    "不要沿用旧配置。",
    "不要沿用旧方案。",
  ]) {
    expect(isConstraintReleaseIntent(text), text).toBe(false);
    expect(hasFocusUserControl(text), text).toBe(true);
  }
});

test("an explicit later prohibition still wins after releasing an old constraint", () => {
  const text = "不要受原方案限制，但不要修改代码。";
  expect(hasFocusUserControl(text)).toBe(true);
  expect(hasHoldFocusControl(text)).toBe(true);
});

test("the action guard only filters a release phrase at the action start", () => {
  expect(isConstraintReleaseIntent("不要受旧设计限制")).toBe(true);
  expect(isConstraintReleaseIntent("先检查登录，不要受旧设计限制")).toBe(false);
});

test("the real release wording no longer produces the stop reply", async () => {
  const focus = "去做吧，原不要受到原本这些约束，你看一下怎么搞合适。";
  expect(hasFocusUserControl(focus)).toBe(false);
  const report = await localReport(focus);
  expect(report.reason).not.toBe("按你说的，先不动。");
  expect(report.reply).not.toBe("按你说的，先不动。");
});

test("but an explicit code prohibition remains binding in the same turn", async () => {
  const report = await localReport("去做吧，原不要受到原本这些约束，但不要修改代码。 ");
  expect(report.reason).toBe("按你说的，先不动。");
  expect(report.reply).toBe("");
});

