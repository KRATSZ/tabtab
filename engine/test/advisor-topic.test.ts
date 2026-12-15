import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

type Fixture = { answer: string; dialogue: string; projectText?: string };

async function fixture(input: Fixture) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-topic-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const transcript: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async (_, session) => ({
      id: "codex",
      activeThreadId: "current-thread",
      threadMatch: session?.sessionKey === "exact" ? "key" as const : "recent" as const,
      text: "synthetic transcript",
      ...(session?.sessionKey === "exact" ? {
        recentDialogue: input.dialogue,
        advisorLastAssistant: input.answer,
      } : {}),
    }),
  };
  const progress: ContextAdapter = {
    id: "progress",
    watchPaths: () => [],
    collect: async () => ({ id: "progress", text: input.projectText ?? "" }),
  };
  const compute = new Precompute([transcript, progress], {}, 0, 0);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async () => {
    const response = await dispatch(JSON.stringify({ jsonrpc: "2.0", method: "advisor.read",
      params: { repoPath: repo, appBundle: "com.openai.codex", sessionKey: "exact" }, id: 1 }));
    return JSON.parse(response!).result;
  };
  return { call, async [Symbol.asyncDispose]() {
    compute.close();
    await rm(dir, { recursive: true, force: true });
  } };
}

test("strict RPC topic is shown as discussion, not completed progress or an action", async () => {
  await using f = await fixture({
    dialogue: "user: 我想讨论导出 CSV 的范围？\nassistant: 先把导出 CSV 的范围聊清楚，暂时没有新的实测结果。",
    answer: "# 讨论结论\n结论：导出 CSV 的范围还没有定下来。\n# 后续补充\n补充：达到终点后可以发布日报。",
    projectText: "# 下一步\n- 发布日报。",
  });
  const report = await f.call();
  expect(report.threadStatus).toBe("matched");
  expect(report.progress).toContain("导出 CSV");
  expect(report.progress).not.toContain("达到终点后");
  expect(report.next).not.toMatch(/发布|达到终点|导出 CSV/u);
  expect(report.reason).not.toMatch(/还没看到(?:答复|结果)/u);
  expect(report.reply).toBe("");
});

test("empty project data still leaves a non-empty discussion progress", async () => {
  await using f = await fixture({
    dialogue: "user: 日报要不要包含失败项？\nassistant: 先讨论日报是否包含失败项，没有结果可核对。",
    answer: "# 讨论结论\n结论：日报是否包含失败项还在讨论。",
  });
  const report = await f.call();
  expect(report.progress).toContain("失败项");
  expect(report.progress.trim()).not.toBe("");
  expect(report.reply).toBe("");
});

test("an unrelated addendum cannot replace the focused discussion topic", async () => {
  await using f = await fixture({
    dialogue: "user: 请讨论导出 CSV 的字段范围。\nassistant: 先讨论导出 CSV 的字段范围。",
    answer: "# 讨论结论\n结论：导出 CSV 的字段范围还在讨论。\n# 后续补充\n补充：图标颜色以后再看。",
  });
  const report = await f.call();
  expect(report.progress).toContain("导出 CSV");
  expect(report.progress).not.toContain("图标颜色");
  expect(report.next).not.toMatch(/图标颜色|导出 CSV|以后再看/u);
  expect(report.reply).toBe("");
});

test("a focused progress fact blocks an unrelated compact-tail suggestion", async () => {
  await using f = await fixture({
    dialogue: "user: 请核对导出状态。\nassistant: 导出已完成。补充：图标还没测，建议先测试图标。",
    answer: "导出已完成。补充：图标还没测，建议先测试图标。",
  });
  const report = await f.call();
  expect(report.progress).toContain("导出已完成");
  expect(report.next).not.toContain("图标");
  expect(report.reply).toBe("");
});

test("acceptance-only text stays conservative without replaying the user ask", async () => {
  await using f = await fixture({
    dialogue: "user: 请讨论日报导出的验收标准。\nassistant: 下面是验收标准草稿。",
    answer: "# 验收标准\n- 达到 100% 后发布。\n- 如果全部通过就交付。",
  });
  const report = await f.call();
  expect(report.progress).not.toContain("请讨论日报导出的验收标准");
  expect(report.progress).not.toMatch(/达到|发布|交付/u);
  expect(report.next).not.toMatch(/发布|达到|交付|验收标准/u);
  expect(report.reply).toBe("");
});

test("an endpoint in acceptance discussion is recallable without claiming completion", async () => {
  await using f = await fixture({
    dialogue: "user: 请讨论日报导出的验收标准。\nassistant: 下面是验收标准草稿。",
    answer: "# 验收标准\n- 达到 100% 后发布。\n# 讨论结论\n结论：终点是每天拿到完整日报。",
  });
  const report = await f.call();
  expect(report.progress).toContain("完整日报");
  expect(report.progress).not.toMatch(/已发布|已达到|已经达到|已完成/u);
  expect(report.next).not.toMatch(/发布|达到|终点|完整日报/u);
  expect(report.reply).toBe("");
});

test("an explicit user stop remains binding when the answer only discusses a topic", async () => {
  await using f = await fixture({
    dialogue: "user: 先停一下，只讨论日报导出范围，不执行。\nassistant: 下面是验收标准草稿。",
    answer: "# 验收标准\n- 达到终点后发布日报。\n# 讨论结论\n结论：终点是每天拿到完整日报。",
  });
  const report = await f.call();
  expect(report.next).toContain("只讨论");
  expect(report.next).toContain("不执行");
  expect(report.reply).toBe("");
});
