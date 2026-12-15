import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProgressAdapter, RoadmapAdapter, type ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

type Options = {
  dialogue?: string;
  peers?: string[];
  lastAssistant?: string;
  userTurns?: string[];
  output?: Record<string, string>;
};

async function fixture(options: Options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-regression-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const calls: string[] = [];
  const mock = async (_url: URL, init: RequestInit) => {
    calls.push(String(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      next: "发布新版本", reason: "项目记录有待办", answer: "目前证据不足，先保留判断。", basis: "README.md",
      reply: "请发布新版本。", replyWhy: "项目记录有待办。", ...options.output,
    }) } }] });
  };
  const transcript: ContextAdapter = {
    id: "codex", watchPaths: () => [], collect: async (_, session) => ({
      id: "codex", activeThreadId: "thread", threadMatch: session?.sessionKey === "exact" ? "key" : "recent",
      text: "fixture transcript",
      ...(session?.sessionKey === "exact" ? {
        recentDialogue: options.dialogue ?? "",
        ...(options.lastAssistant !== undefined ? { lastAssistant: options.lastAssistant } : {}),
        ...(options.userTurns ? { userTurns: options.userTurns } : {}),
        ...(options.peers ? { peerDialogues: options.peers } : {}),
      } : {}),
    }),
  };
  const compute = new Precompute([new ProgressAdapter(), new RoadmapAdapter(), transcript],
    { API_KEY: "fixtureSecret" }, 0, 0, mock as unknown as typeof fetch);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async (params: object = {}) => {
    const response = await dispatch(JSON.stringify({ jsonrpc: "2.0", method: "advisor.read",
      params: { repoPath: repo, ...params }, id: 1 }));
    return JSON.parse(response!).result;
  };
  return { repo, calls, call, async [Symbol.asyncDispose]() {
    compute.close();
    await rm(dir, { recursive: true, force: true });
  } };
}

test("current unanswered issue outranks a completed login check and project paperwork", async () => {
  await using f = await fixture({ dialogue: [
    "user: 先检查登录",
    "assistant: 登录检查已通过",
    "user: 为什么新版本还没更新？",
  ].join("\n") });
  await writeFile(join(f.repo, "README.md"), "项目目标：交付论文。\n当前进度：交付论文。\n下一步：核对报告。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toMatch(/新版本|更新/);
  expect(report.progress).not.toMatch(/登录/);
  expect(report.next).not.toMatch(/登录|论文/);
  expect(report.reply).toBe("");
  expect(report.reason).not.toContain("项目记录里有待办");
});

test("a question asking for the next step is not turned into a pasteable self-question", async () => {
  await using f = await fixture({ dialogue: "user: 下一步做什么？" });
  await writeFile(join(f.repo, "README.md"), "当前进度：已交付。\n下一步：核对报告。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.next).not.toMatch(/^请?下一步做什么/);
  expect(report.next).not.toContain("下一步做什么");
  expect(report.reply).toBe("");
  expect(report.reason).toContain("上次");
});

test("an already completed task is not recommended again", async () => {
  await using f = await fixture({ dialogue: [
    "user: 先检查登录",
    "assistant: 登录检查已通过",
  ].join("\n") });
  await writeFile(join(f.repo, "README.md"), "当前进度：登录检查已通过。\n下一步：检查登录。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toMatch(/通过/);
  expect(report.next).not.toMatch(/检查登录/);
  expect(report.reply).toBe("");
});

test("a user completion statement also blocks the same project task", async () => {
  await using f = await fixture({ dialogue: "user: 已经完成检查。" });
  await writeFile(join(f.repo, "README.md"), "当前进度：已经完成检查。\n下一步：检查登录。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toMatch(/完成检查/);
  expect(report.next).not.toMatch(/检查登录/);
  expect(report.reply).toBe("");
});

test("the latest stop-and-discuss instruction blocks an old action and its opposite cloud answer", async () => {
  await using f = await fixture({ dialogue: [
    "user: 先检查登录",
    "assistant: 登录检查已通过",
    "user: 现在只讨论，不执行，也不要发布。",
  ].join("\n"), output: {
    next: "发布新版本", reason: "应该尽快发布", reply: "请发布新版本。",
  } });
  await writeFile(join(f.repo, "README.md"), "当前进度：登录检查已通过。\n下一步：发布新版本。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact", text: "给个决定" });
  expect(report.next).toMatch(/只讨论|不执行/);
  expect(report.next).not.toMatch(/^发布/);
  expect(report.reply).toBe("");
  expect(report.reason).toMatch(/按你说|先不动/);
});

test("same-topic peer failure is a local reminder while unrelated payment discussion stays out", async () => {
  await using f = await fixture({ dialogue: "user: 检查登录页面", peers: [
    "user: 登录页面已经通过\nassistant: 登录页面仍然失败。",
    "user: 支付优化\nassistant: 已决定暂停支付优化。",
  ] });
  await writeFile(join(f.repo, "README.md"), "目标：减少登录问题。\n当前进度：正在核对。\n下一步：核对结果。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.threadNote).toContain("登录页面");
  expect(report.threadNote).toContain("失败");
  expect(report.threadNote).not.toContain("支付");
  expect(JSON.stringify(report)).not.toContain("支付优化");
  expect(f.calls).toHaveLength(0);
});

test("cloud instructions permit pause, opposition and an empty reply when evidence is insufficient", async () => {
  await using f = await fixture({ dialogue: "user: 只讨论，不执行。", output: {
    next: "暂停发布", reason: "缺少发布结果证据", answer: "缺少证据，暂不建议发布。", basis: "README.md",
    reply: "", replyWhy: "缺少发布结果证据",
  } });
  await writeFile(join(f.repo, "README.md"), "当前进度：已交付，尚未核对。\n下一步：等待核对结果。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact", text: "给个决定" });
  expect(report).toMatchObject({ next: "暂停发布", reply: "", replySource: "cloud", nextSource: "cloud" });
  expect(f.calls[0]).toMatch(/暂停|反对|还没看见结果|复读问题/);
});

test("an incomplete assistant lead-in ending with a colon is not a next step or a reply", async () => {
  await using f = await fixture({ dialogue: [
    "user: 我们先讨论目标。",
    "assistant: 建议直接用下面这段作为 Goal：",
  ].join("\n") });
  await writeFile(join(f.repo, "README.md"), "当前进度：正在讨论。\n下一步：核对目标。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.next).not.toContain("Goal");
  expect(report.next).not.toMatch(/[：:]$/u);
  expect(report.reply).not.toContain("建议直接");
});

test("desktop transcript wrappers are excluded from the advisor brief", async () => {
  await using f = await fixture({ dialogue: [
    "user: Files mentioned by the user: login.md",
    "Image attachment: true",
    "assistant: Files mentioned by the user: login.md Image attachment: true",
    "user: 当前登录页是否通过？",
  ].join("\n") });
  await writeFile(join(f.repo, "README.md"), "当前进度：正在核对登录页。\n下一步：核对结果。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(JSON.stringify(report)).not.toContain("Files mentioned by the user");
  expect(JSON.stringify(report)).not.toContain("Image attachment: true");
});

test("an answered question shows the assistant fact instead of repeating the question", async () => {
  await using f = await fixture({ dialogue: [
    "user: 为什么新版本还没更新？",
    "assistant: 新版本已经发布，下一步等数据核对。",
  ].join("\n") });
  await writeFile(join(f.repo, "README.md"), "当前进度：旧版本已交付。\n下一步：发布旧版本。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toMatch(/新版本已经发布/);
  expect(report.next).not.toContain("这次在问");
  expect(report.next).toMatch(/等数据核对/);
});

test("an unanswered new user turn does not inherit an older result or project action", async () => {
  await using f = await fixture({ dialogue: [
    "user: 旧版本做了什么？",
    "assistant: 旧版本已经交付。",
    "user: 先检查新版本发布状态。",
  ].join("\n") });
  await writeFile(join(f.repo, "README.md"), "当前进度：旧版本已交付。\n下一步：发布旧版本。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toMatch(/你上次说/);
  expect(report.progress).toMatch(/还没看到结果/);
  expect(report.progress).toContain("新版本");
  expect(report.progress).not.toContain("旧版本已经交付");
  expect(report.next).not.toContain("发布旧版本");
  expect(report.reply).toBe("");
});

test("an incomplete Goal lead-in cannot become progress", async () => {
  await using f = await fixture({ dialogue: [
    "user: 请帮我确定这个项目的目标。",
    "assistant: 建议直接用下面这段作为 Goal：",
    "<tool_call>",
  ].join("\n") });
  await writeFile(join(f.repo, "README.md"), "当前进度：仍在讨论目标。\n下一步：核对目标。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toMatch(/你上次说/);
  expect(report.progress).toMatch(/还没看到结果/);
  expect(report.progress).not.toContain("Goal");
  expect(report.progress).not.toContain("还没有找到进度记录");
});

test("second-person instructions are controls, not completed facts", async () => {
  for (const text of ["你不要发布，也不要把它当成已完成。", "你准备发布，也不要把它当成已完成。"] ) {
    await using f = await fixture({ dialogue: "user: " + text });
    await writeFile(join(f.repo, "README.md"), "当前进度：等待核对。\n下一步：发布新版本。");
    const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
    expect(report.progress).not.toContain("用户说：");
    expect(report.progress).toContain("你上次说");
    if (text.startsWith("你不要")) expect(report.next).toContain("不要发布");
    expect(report.reply).toBe("");
  }
});

test("within one assistant turn the result sentence wins over an earlier suggestion", async () => {
  await using f = await fixture({ dialogue: [
    "user: 检查新版本发布状态。",
    "assistant: 建议先不要发布。登录检查已通过。下一步等报告。",
  ].join("\n") });
  await writeFile(join(f.repo, "README.md"), "当前进度：正在检查。\n下一步：发布旧版本。");
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toContain("登录检查已通过");
  expect(report.progress).not.toContain("建议先不要发布");
  expect(report.next).toMatch(/等报告/);
  expect(report.next).not.toContain("发布旧版本");
});

test("multiline assistant turns keep the result below a title and ignore the next-step line", async () => {
  await using f = await fixture({ dialogue: [
    "user: 核对新版本。",
    "assistant: 核对结果",
    "已完成登录验证。",
    "下一步：等待报告。",
  ].join("\n") });
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toContain("已完成登录验证");
  expect(report.progress).not.toContain("核对结果");
  expect(report.progress).not.toContain("下一步");
});

test("a tail from the previous assistant turn cannot answer a new user turn", async () => {
  await using f = await fixture({
    dialogue: [
      "user: 上一轮核对登录。",
      "assistant: 登录核对已完成。",
      "user: 这轮为什么还没更新？",
    ].join("\n"),
    lastAssistant: "登录核对已完成。",
    userTurns: ["上一轮核对登录。", "这轮为什么还没更新？"],
  });
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toContain("你上次问");
  expect(report.progress).toContain("还没更新");
  expect(report.progress).not.toContain("登录核对已完成");
  expect(report.reply).toBe("");
});

test("a blank assistant turn does not pair an old user turn with the new question", async () => {
  await using f = await fixture({
    dialogue: "user: 现在要不要发布？\nassistant:   ",
    lastAssistant: "旧版本已经发布。",
    userTurns: ["旧版本已经发布。", "现在要不要发布？"],
  });
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toContain("你上次问");
  expect(report.progress).toContain("要不要发布");
  expect(report.progress).not.toContain("旧版本已经发布");
});

test("long role messages stay bounded without cutting away the latest assistant result", async () => {
  await using f = await fixture({ dialogue: [
    "user: " + "请核对新版本状态。" + "说明".repeat(300),
    "assistant: 标题\n新版本检查失败，等待修复回执。\n" + "补充".repeat(300),
  ].join("\n") });
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  const current = report.evidence.find((item: { source: string }) => item.source === "当前对话")?.excerpt ?? "";
  expect(current.length).toBeLessThanOrEqual(1400);
  expect(current).toMatch(/^user: /);
  expect(current).toContain("assistant: ");
  expect(report.progress).toContain("检查失败");
  expect(report.progress).toContain("等待修复回执");
});

test("a long result table keeps the current blocker instead of its markdown heading", async () => {
  await using f = await fixture({ dialogue: [
    "user: 核对发布状态。",
    "assistant: 发布结果表",
    "| 项目 | 状态 |",
    "| --- | --- |",
    "| 新版本发布 | 阻塞，等待回执 |",
    "背景：旧版本已经交付。",
  ].join("\n") });
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toContain("新版本发布");
  expect(report.progress).toContain("阻塞");
  expect(report.progress).not.toBe("上次聊到：发布结果表");
  expect(report.progress).not.toContain("背景");
});

test("background context cannot replace the final delivery fact", async () => {
  await using f = await fixture({ dialogue: [
    "user: 核对交付状态。",
    "assistant: 交付包已经交付。",
    "背景：之前构建失败，当前正在修复。",
  ].join("\n") });
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(report.progress).toContain("交付包已经交付");
  expect(report.progress).not.toContain("背景");
  expect(report.progress).not.toContain("正在修复");
});

test("evidence keeps the adapter's bounded tail while local progress uses the compact fact", async () => {
  const tail = "尾部资料保留".repeat(400);
  await using f = await fixture({ dialogue: [
    "user: 核对交付状态。",
    "assistant: 交付检查已经完成。\n" + tail,
  ].join("\n") });
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  const excerpt = report.evidence.find((item: { source: string }) => item.source === "当前对话")?.excerpt ?? "";
  expect(report.progress).toContain("交付检查已经完成");
  expect(excerpt.length).toBeLessThanOrEqual(1400);
  expect(excerpt).toContain("尾部资料保留");
});

test("assistant-only context shows its verified source without borrowing an older user turn", async () => {
  await using f = await fixture({
    dialogue: "assistant: 发布检查已通过。",
    lastAssistant: "上一轮已经交付。",
    userTurns: ["上一轮发布准备。"],
  });
  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  const excerpt = report.evidence.find((item: { source: string }) => item.source === "当前对话")?.excerpt ?? "";
  expect(report.progress).toContain("发布检查已通过");
  expect(report.progress).not.toContain("上一轮已经交付");
  expect(excerpt).toContain("发布检查已通过");
});

test("the brief keeps the user's words and the assistant's words distinct", async () => {
  await using done = await fixture({ dialogue: "user: 已经完成检查。" });
  const userReport = await done.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(userReport.progress).toBe("你上次说：已经完成检查。");

  await using answered = await fixture({ dialogue: [
    "user: 检查登录。",
    "assistant: 登录检查已通过。",
  ].join("\n") });
  const assistantReport = await answered.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(assistantReport.progress).toBe("上次聊到：登录检查已通过。");
});
