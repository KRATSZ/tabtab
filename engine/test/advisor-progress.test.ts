import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advise, compactCurrentDialogue, progressFromDialogue } from "../src/advisor";
import type { ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { SecretScrubber } from "../src/scrubber";

test("long mixed replies keep the completed result and the blocking condition", () => {
  const dialogue = [
    "user: 核对交付状态。",
    "assistant: 前情：旧版本已经交付。",
    "# 交付结果",
    "- 已完成登录检查。",
    "| 项目 | 状态 |",
    "| 新版本发布 | 阻塞，等待回执 |",
    "后续说明：尚未验证正式环境回归。",
    "下一步：等回执后再发布。",
  ].join("\n");
  const progress = progressFromDialogue(dialogue);
  expect(progress).toContain("已完成登录检查");
  expect(progress).toContain("新版本发布");
  expect(progress).toContain("阻塞");
  expect(progress).toContain("等待回执");
  expect(progress).not.toContain("前情");
  expect(progress).not.toContain("交付结果");
  expect(progress).not.toContain("下一步");
  expect(progress.length).toBeLessThanOrEqual(84);
});

test("the latest turn wins and a user request is never reported as completed work", () => {
  const dialogue = [
    "user: 上一轮检查登录。",
    "assistant: 上一轮已经完成登录检查。",
    "user: 这轮核对发布。",
    "assistant: 这轮发布失败，尚未验证回执。",
  ].join("\n");
  const progress = progressFromDialogue(dialogue);
  expect(progress).toContain("这轮发布失败");
  expect(progress).toContain("尚未验证回执");
  expect(progress).not.toContain("上一轮");

  const requestOnly = progressFromDialogue([
    "user: 请完成回归并发布。",
    "assistant: 验收目标：指标达到 100%，不会出现漏项。",
    "如果全部通过就发布。",
  ].join("\n"));
  expect(requestOnly).toBe("");
  expect(requestOnly).not.toContain("发布");
});

test("complete facts preserve recovery and clear counts without inventing a failure", () => {
  const progress = progressFromDialogue([
    "user: 汇报结果。",
    "assistant: 第一轮失败。",
    "第二轮已经恢复。",
    "第三轮 0 个失败。",
  ].join("\n"));
  expect(progress).toContain("第一轮失败");
  expect(progress).toContain("第二轮已经恢复");
  expect(progress).not.toContain("第三轮 0 个失败");

  const clear = progressFromDialogue("user: 汇报结果。\nassistant: 0 个失败。");
  expect(clear).toContain("0 个失败");
  expect(clear).not.toContain("阻塞");
});

test("long compact dialogue keeps the current assistant result and explicit follow-up", () => {
  const dialogue = [
    "user: 核对发布。",
    "assistant: 前情：旧资料。",
    "补充说明。".repeat(500),
    "已完成检查。",
    "下一步：等待回执。",
  ].join("\n");
  const compact = compactCurrentDialogue(dialogue);
  expect(compact).toContain("user: 核对发布");
  expect(compact).toContain("assistant: ");
  expect(compact).toContain("已完成检查");
  expect(compact).toContain("下一步：等待回执");
  expect(compact).not.toContain("旧资料");
  expect(compact.length).toBeLessThanOrEqual(1400);
});

test("negative, scope and waiting language stays intact when a result is long", () => {
  const progress = progressFromDialogue([
    "user: 复核范围。",
    "assistant: 正式环境全部节点已完成检查，但发布被权限阻塞，等待甲方回执后再继续，尚未验证回归。",
  ].join("\n"));
  expect(progress).toContain("正式环境全部节点");
  expect(progress).toContain("权限阻塞");
  expect(progress).toContain("等待甲方回执后再继续");
  expect(progress).toContain("尚未验证回归");
});

test("permission holds are facts, while plans and intention fragments are not results", () => {
  expect(progressFromDialogue("user: 汇报。\nassistant: 现在没有权限，也没有授权。"))
    .toContain("没有权限，也没有授权");
  expect(progressFromDialogue("user: 汇报。\nassistant: 缺权限，缺…记录。"))
    .toContain("缺权限，缺…记录");
  expect(progressFromDialogue("user: 汇报。\nassistant: 缺权限。"))
    .toContain("缺权限");
  expect(progressFromDialogue("user: 汇报。\nassistant: 缺记录。"))
    .toContain("缺记录");
  expect(progressFromDialogue("user: 汇报。\nassistant: 缺某某库权限，缺…、…和…的对应记录。"))
    .toContain("缺某某库权限，缺…、…和…的对应记录");
  expect(progressFromDialogue("user: 现在没有权限，也没有授权。"))
    .toContain("你上次说：现在没有权限，也没有授权");
  for (const text of ["缺面模型", "缺陷清单", "缺点说明", "缺口统计", "缺失率指标"]) {
    expect(progressFromDialogue("user: 汇报。\nassistant: " + text)).toBe("");
  }
  expect(progressFromDialogue("user: 汇报。\nassistant: 完成后再核对。\n要打磨的地方、怎么看算做好。"))
    .toBe("");
});

test("a long acceptance-plan list does not promote bare metrics or dangling references", () => {
  const progress = progressFromDialogue([
    "user: 请整理验收标准。",
    "assistant: 下面是验收标准草稿：",
    "- 点击和快捷键填入成功率 100%，不误发、不覆盖草稿。",
    "- 其中第三个最有价值，也最难做好；两者不能混用。",
    "- 完成后再决定是否发布。",
    "- 还缺同批记录，仍需授权。",
  ].join("\n"));
  expect(progress).toContain("还缺同批记录");
  expect(progress).toContain("仍需授权");
  expect(progress).not.toContain("成功率");
  expect(progress).not.toContain("第三个");
  expect(progress).not.toContain("不能混用");
});

test("parallel status facts survive an example block, while bare states, questions and P3 do not", () => {
  const progress = progressFromDialogue([
    "user: 讨论示例。",
    "assistant: 示例：",
    "P3：暂停、失败、推进",
    "暂停优化",
    "实验失败",
    "正在推进",
    "是否发布？",
  ].join("\n"));
  expect(progress).toContain("暂停优化");
  expect(progress).toContain("实验失败");
  expect(progress).toContain("正在推进");
  expect(progress).not.toContain("P3");
  expect(progress).not.toContain("是否");
  expect(progress).not.toContain("暂停、失败、推进");
  expect(progressFromDialogue("user: 讨论。\nassistant: 缺面模型仍在讨论。"))
    .toBe("");
});

test("advisorLastAssistant is local progress only and requires a matched Codex turn without a draft", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-progress-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const adapter: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex",
      activeThreadId: "same-thread",
      threadMatch: "key" as const,
      recentDialogue: "user: 这轮核对状态？",
      advisorLastAssistant: "已完成核对，尚未验证正式环境。",
    } as never),
  };
  try {
    const base = await advise(repo, { appBundle: "com.openai.codex", sessionKey: "same" }, store.project(repo), {},
      [adapter], {}, new SecretScrubber(), fetch, new AbortController().signal);
    expect(base.progress).toContain("已完成核对");
    expect(base.progress).toContain("尚未验证");
    expect(JSON.stringify(base.evidence)).not.toContain("正式环境");
    expect(base.next).not.toContain("发布");

    const draft = await advise(repo, { appBundle: "com.openai.codex", sessionKey: "same", draftText: "草稿" },
      store.project(repo), {}, [adapter], {}, new SecretScrubber(), fetch, new AbortController().signal);
    expect(draft.progress).not.toContain("已完成核对");
    expect(draft.progress).not.toContain("正式环境");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an answered selection with no verifiable fact says so instead of replaying the selection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-progress-answer-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const adapter: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex",
      activeThreadId: "answered-thread",
      threadMatch: "key" as const,
      recentDialogue: "user: 1 C B B\nassistant: 我建议选 B，具体说明见上面的讨论。",
    } as never),
  };
  try {
    const report = await advise(repo, { appBundle: "com.openai.codex", sessionKey: "answered" }, store.project(repo), {},
      [adapter], {}, new SecretScrubber(), fetch, new AbortController().signal);
    expect(report.progress).toBe("上次有回复，但我还看不出做成了什么。");
    expect(report.progress).not.toContain("1 C B B");
    expect(report.progress).not.toContain("没看到答复");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a matched final proposal keeps the user's concrete blocker and the attributed check condition", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-progress-evidence-"));
  const repo = join(dir, "shared-album");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const focus = "测试共享相册时，转发邀请链接的人把照片打开了；还没搞清是链接权限还是相册权限。下周要不要再加 20 个家庭试用？";
  const answer = "我不会直接加 20 个家庭。先把分享权限收住：撤掉这条链接，确认转发后不再可见，再决定是否扩大试用。";
  const adapter: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex",
      activeThreadId: "shared-album-thread",
      threadMatch: "key" as const,
      recentDialogue: `user: ${focus}\nassistant: ${answer}`,
      advisorLastAssistant: answer,
    } as never),
  };
  try {
    const report = await advise(repo, { appBundle: "com.openai.codex", sessionKey: "shared-album" },
      store.project(repo), {}, [adapter], {}, new SecretScrubber(), fetch,
      new AbortController().signal);
    expect(report.progress).toContain("转发邀请链接的人把照片打开了");
    expect(report.progress).toContain("还没搞清是链接权限还是相册权限");
    expect(report.progress).toContain("上次回答");
    expect(report.progress).toContain("不再可见");
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
    expect(report.progress).not.toContain("上次有回复，但我还看不出做成了什么");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("same-answer usefulness limits stay visible without authorizing a replacement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-progress-usefulness-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const focus = "新版参谋是否替换日用版？";
  const answer = [
    "开始对我有用了，但还没好到值得你日常依赖。",
    "当前只能证明部分功能有用，不能据此判断已适合日常依赖或替换旧版。",
  ].join("\n");
  const adapter: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex",
      activeThreadId: "usefulness-thread",
      threadMatch: "key" as const,
      recentDialogue: `user: ${focus}\nassistant: ${answer}`,
      advisorLastAssistant: answer,
    } as never),
  };
  try {
    const report = await advise(repo, { appBundle: "com.openai.codex", sessionKey: "usefulness" }, store.project(repo), {},
      [adapter], {}, new SecretScrubber(), fetch, new AbortController().signal);
    expect(report.progress).toContain("不能据此判断");
    expect(report.next).not.toContain("替换旧版");
    expect(report.reply).not.toContain("替换旧版");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("display-only user recall does not replace a stronger short answer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-progress-short-answer-"));
  const repo = join(dir, "offline-export");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const focus = "离线导出刚试了一次，重连后有两笔订单没回来。现在要不要先暂停上线？";
  const answer = "先暂停上线。重连后仍有两笔订单没回来，数据是否完整还没核对；先复现丢失条件并做一次恢复演练，再决定能不能继续。";
  const adapter: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex",
      activeThreadId: "offline-export-thread",
      threadMatch: "key" as const,
      recentDialogue: `user: ${focus}\nassistant: ${answer}`,
      advisorLastAssistant: answer,
    } as never),
  };
  try {
    const report = await advise(repo, { appBundle: "com.openai.codex", sessionKey: "offline-export" },
      store.project(repo), {}, [adapter], {}, new SecretScrubber(), fetch,
      new AbortController().signal);
    expect(report.progress).toContain("上次的回答");
    expect(report.progress).toContain("恢复演练");
    expect(report.progress).not.toContain("你上次说");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
