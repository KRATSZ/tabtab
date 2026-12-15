import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProgressAdapter, RoadmapAdapter, type ContextAdapter } from "../src/adapters";
import { localReply, readable } from "../src/advisor-copy";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

async function fixture(output: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const calls: string[] = [];
  const mock = async (_: URL, init: RequestInit) => {
    calls.push(String(init.body));
    if (calls.length === 2) return new Response("malformed");
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      next: "验证大字可读性", reason: "先查最重要的假设", answer: "暂缓加功能，先看 README.md", basis: "README.md",
      reply: "请找人试读，记录没看清的字。", replyWhy: "验证真实的阅读体验。",
      vision: "不能自动落盘", steps: ["验证", "交付"],
      ...output,
    }) } }] });
  };
  const transcript: ContextAdapter = { id: "codex", watchPaths: () => [], collect: async (_, session) => ({
    id: "codex", activeThreadId: "thread", threadMatch: session?.sessionKey === "exact" ? "key" : "recent", text: "session-only",
    ...(session?.sessionKey === "exact" ? {
      recentDialogue: "session-only\nuser: 讨论登录失败\nassistant: 已确认登录失败，先暂停发布。",
      peerDialogues: [
        "user: 也讨论过登录失败\nassistant: 结论：先暂停发布，等失败原因核对。",
        "user: 无关记录\nassistant: 决定整理图标。",
      ],
    } : {}),
  }) };
  const compute = new Precompute([new ProgressAdapter(), new RoadmapAdapter(), transcript],
    { API_KEY: "fixtureSecret" }, 0, 0, mock as unknown as typeof fetch);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async (params: object = {}, method = "advisor.read") => {
    const response = await dispatch(JSON.stringify({ jsonrpc: "2.0", method, params: { repoPath: repo, ...params }, id: 1 }));
    return JSON.parse(response!).result;
  };
  return { repo, dir, calls, store, call, async [Symbol.asyncDispose]() {
    compute.close();
    await rm(dir, { recursive: true, force: true });
  } };
}

test("first visit shows a traceable local brief without promoting an unranked TODO", async () => {
  await using f = await fixture();
  await writeFile(join(f.repo, "README.md"), "# 大字版\n\n让老人能看清通知。后面是用法。");
  await writeFile(join(f.repo, "progress.md"), "# 最新\n已做完原型");
  await writeFile(join(f.repo, "TODO.md"), "- [x] 设计\n- [ ] 试读\n- [ ] 上线");
  await writeFile(join(f.repo, "ROADMAP.md"), "## 阶段一 验证\n## 阶段二 交付");
  expect(await f.call()).toMatchObject({ vision: "让老人能看清通知。", progress: "已做完原型",
    next: "现在还不好判断，先不急着往下做。", reply: "", suggestedSteps: ["验证", "交付"], steps: [], threadStatus: "project" });
  expect(f.calls).toHaveLength(0);
  expect(f.store.project(f.repo).notes.vision).toBe("");
});

test("advisor keeps an unmatched thread out of the brief and surfaces one related peer conclusion locally", async () => {
  await using f = await fixture();
  await writeFile(join(f.repo, "README.md"), "目标：减少登录失败。\n下一步：核对结果。");
  const unmatched = await f.call({ appBundle: "com.openai.codex", sessionKey: "wrong", text: "怎么看？" });
  expect(unmatched.threadStatus).toBe("unmatched");
  expect(unmatched.evidence.some((item: { source: string }) => item.source === "当前对话")).toBe(false);
  expect(f.calls[0]).not.toContain("session-only");

  const matched = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });
  expect(matched.threadStatus).toBe("matched");
  expect(matched.threadId).toBe("thread");
  expect(matched.threadNote).toBe("别的对话提到：先暂停发布，等失败原因核对。");
  expect(matched.next).toBe("现在还不好判断，先不急着往下做。");
  expect(matched.reply).toBe("");
  expect(matched.evidence.find((item: { source: string }) => item.source === "当前对话")?.excerpt)
    .toContain("登录失败");
  expect(JSON.stringify(matched)).not.toContain("也讨论过登录失败");
});

test("a matched conversation is the primary local evidence when project records also exist", async () => {
  await using f = await fixture();
  await writeFile(join(f.repo, "progress.md"), "# 旧记录\n当前进度：项目记录里的旧进度。\n");

  const report = await f.call({ appBundle: "com.openai.codex", sessionKey: "exact" });

  expect(report.threadStatus).toBe("matched");
  expect(report.evidence.find((item: { source: string }) => item.source === "当前对话")?.excerpt)
    .toContain("登录失败");
  expect(report.cards[0]).toMatchObject({ name: "当前对话", primary: true });
  expect(report.cards.find((card: { name: string }) => card.name === "进度与待办")?.primary)
    .toBe(false);
});

test("local conversation proposes changes, confirmation preserves original, detects stale edits and separates projects", async () => {
  await using f = await fixture();
  const map = { original: "   真实 ↔ 虚拟\n", pinned: "验证" };
  f.store.set(f.repo, ["验证", "交付"], map);
  const draft = await f.call({ text: "愿景改成帮助老人读大字" });
  expect(draft.proposal.vision).toBe("帮助老人读大字");
  expect((await f.call({ text: "路线图改为 验证 → 试用" })).proposal.steps).toEqual(["验证", "试用"]);
  expect((await f.call({ text: "决定：先试用，因为风险低" })).proposal.decision).toBe("先试用，因为风险低");
  expect(f.calls).toHaveLength(0);
  expect((await f.call()).notes.vision).toBe("");
  const notes = { vision: draft.proposal.vision, decisions: "先试用，因为风险低" };
  const confirm = { notes, revision: draft.revision, steps: ["验证", "试用"], pinned: "验证" };
  expect(await f.call(confirm, "advisor.confirm")).toEqual({ saved: true });
  expect(await f.call()).toMatchObject({ notes, map, steps: confirm.steps });
  expect(await f.call({ ...confirm, steps: ["验证"] }, "advisor.confirm")).toEqual({ saved: false });
  expect((await f.call({ repoPath: f.dir })).notes.vision).toBe("");
  f.store.set(f.repo, ["验证"], map);
  expect((await f.call()).notes).toEqual(notes);
});

test("cloud discussion uses selected model, redacts keys, excludes unlocated threads and original, handles malformed replies", async () => {
  await using f = await fixture();
  f.store.set(f.repo, ["试读"], { original: "do-not-post" });
  await writeFile(join(f.repo, "README.md"), "让老人读通知 fixtureSecret");
  const params = { appBundle: "com.openai.codex", sessionKey: "wrong", model: "strong-model", text: "你怎么看？",
    history: "上次讨论过字号 fixtureSecret" };
  const response = await f.call(params);
  expect(response).toMatchObject({ next: "验证大字可读性", analyzed: true, basis: "README.md" });
  expect(response.proposal).toBeUndefined();
  expect(JSON.parse(f.calls[0]).model).toBe("strong-model");
  expect(f.calls[0]).toContain("上次讨论过字号");
  for (const hidden of ["session-only", "fixtureSecret", "do-not-post"]) expect(f.calls[0]).not.toContain(hidden);
  expect((await f.call({ ...params, sessionKey: "exact" })).failed).toBe(true);
  expect(f.calls[1]).toContain("session-only");
  expect((await f.call({ ...params, text: "整理路线图" })).proposal.steps).toEqual(["验证", "交付"]);
  expect(f.store.project(f.repo).steps).toEqual(["试读"]);
});

test("no evidence means no invented progress; external README links are ignored", async () => {
  await using f = await fixture();
  await writeFile(join(f.dir, "private.md"), "这是目录外的文件，禁止读取");
  await symlink(join(f.dir, "private.md"), join(f.repo, "README.md"));
  expect(await f.call()).toMatchObject({ vision: "", progress: "我还没找到进度记录。", evidence: [] });
  expect(await f.call({ notes: {}, steps: [] }, "advisor.confirm")).toBeUndefined();
  expect(await f.call({ repoPath: "/nonexistent-no-project" })).toBeUndefined();
});

test("a blocker outranks a pinned stage, which outranks an unrelated first task", async () => {
  await using f = await fixture();
  f.store.set(f.repo, ["验证", "交付"], { original: "", pinned: "验证" });
  const path = join(f.repo, "TODO.md");
  const tasks = "- [x] [P0] 过去的任务\n- [ ] 改图标\n- [ ] 验证可读性";
  await writeFile(path, tasks);
  expect((await f.call()).next).toBe("验证可读性");
  await writeFile(path, tasks + "\n- [ ] [P0] 修复无法启动");
  expect((await f.call()).next).toBe("[P0] 修复无法启动");
});

test("watcher changes neither block a vision edit nor get promoted into the approved roadmap", async () => {
  await using f = await fixture();
  const { revision } = await f.call();
  f.store.appendDone(f.repo, ["做完一件事"], "files");
  const notes = { vision: "目标", decisions: "" };
  expect(await f.call({ revision, notes, steps: [] }, "advisor.confirm")).toEqual({ saved: true });
  expect(f.store.get(f.repo).steps).toEqual(["做完一件事"]);
  expect(await f.call()).toMatchObject({ notes, steps: [] });
});

test("linked custom notes expose the route and newest entry at either end of a large log", async () => {
  await using f = await fixture();
  await mkdir(join(f.repo, "docs"));
  await writeFile(join(f.repo, "README.md"), "# A\n[接续](./docs/TEAM_PROGRESS.md#today)");
  const fresh = "# 2026-12-13 · 项目\n愿景：看清通知。\n路线图：调研 → 试读 → 复核\n当前阶段：试读\n当前进度：正在试读。\n下一步：核对反馈。\n";
  const old = "## 2026-10-09 · 旧记录\n当前进度：已过期\n下一步：错误内容\n";
  const gap = "filler line\n".repeat(90000);
  for (const log of [old + gap + fresh, fresh + old + gap, old + gap + old + fresh]) {
    await writeFile(join(f.repo, "docs/TEAM_PROGRESS.md"), log);
    const report = await f.call();
    expect(report).toMatchObject({ source: "docs/TEAM_PROGRESS.md", asOf: "2026-12-13", vision: "看清通知。",
      currentStage: "试读", progress: "正在试读。", next: "核对反馈。", suggestedSteps: ["调研", "试读", "复核"] });
    expect(JSON.stringify(report)).not.toContain("已过期");
  }
  f.store.set(f.repo, ["批准", "发布"], { original: "原图", pinned: "发布" });
  const result = await f.call();
  expect(result.suggestedSteps).toEqual([]);
  expect(result.steps).toEqual(["批准", "发布"]);
  expect(result.currentStage).toBeUndefined();
  expect(f.calls.length).toBe(0);
});

test("a README cannot pull in private notes through links, escapes, hidden directories or symlinks", async () => {
  await using f = await fixture();
  await writeFile(join(f.dir, "progress.md"), "private text");
  await writeFile(join(f.repo, "unrelated.md"), "private text");
  await symlink(join(f.dir, "progress.md"), join(f.repo, "BAD_PROGRESS.md"));
  await symlink(f.dir, join(f.repo, "outside"));
  await mkdir(join(f.repo, ".private"));
  await writeFile(join(f.repo, ".private/progress.md"), "private text");
  await writeFile(join(f.repo, "README.md"), ["../progress.md", "BAD_PROGRESS.md", "outside/progress.md",
    "https://example.com/progress.md", ".private/progress.md", "unrelated.md"].map(n => "[进度](" + n + ")").join("\n"));
  const report = await f.call({ text: "判断一下" });
  expect(report.source).toBeUndefined();
  expect(f.calls[0]).not.toContain("private text");
});

test("readable source cards, reply and rationale reflect a pending external review", async () => {
  await using f = await fixture();
  await writeFile(join(f.repo, "README.md"), "查看[最新记录](TEAM_PROGRESS.md)。");
  await writeFile(join(f.repo, "TEAM_PROGRESS.md"), [
    "# 样例台 · 当前进度 · 2026-12-13", "愿景：减少漏读。", "当前进度：已交付，尚未复核。",
    "下一步：等甲方返回结果，再更新记录。", "[查看报告](data/report.pdf)",
  ].join("\n"));
  const r = await f.call();
  expect(r.projectTitle).toBe("样例台");
  expect(r.cards[0].name).toBe("进度记录");
  expect(r.reply).toBe("甲方返回结果后，把已经确认和还要核对的内容分开列给我。");
  expect(r.replyWhy).toContain("什么时候");
  expect(JSON.stringify(r.cards)).not.toMatch(/\.md|\.pdf|data\//);
  expect(f.calls).toHaveLength(0);
});

test("model response contains a ready to copy sentence and explanation without technical references", async () => {
  await using f = await fixture();
  await writeFile(join(f.repo, "README.md"), "请核对 docs/ROADMAP.md 和计划.pdf。");
  const report = await f.call({ text: "怎么回复？" });
  expect(report.reply).toBe("请找人试读，记录没看清的字。");
  expect(report.replyWhy).toContain("阅读体验");
  expect(report.answer).toBe("暂缓加功能，先看 项目说明");
  expect(report.basis).toBe("README.md");
  expect(report).toMatchObject({ replySource: "cloud", nextSource: "cloud" });
  expect(report.cards[0].primary).toBe(true);
  expect(JSON.stringify(report.cards)).not.toMatch(/\.md|\.pdf/);
  const fallback = await f.call({ text: "重试" });
  expect(fallback.failed).toBe(true);
  expect(fallback).toMatchObject({ replySource: "local", nextSource: "local" });
  expect(fallback.reply).toBe("");
});

test("a cloud answer without matching evidence keeps both suggestions local", async () => {
  await using f = await fixture({ basis: "unknown", progress: "已经完成" });
  await writeFile(join(f.repo, "README.md"), "下一步：核对结果。");
  const first = await f.call();
  const r = await f.call({ text: "怎么看？" });
  expect(r).toMatchObject({ analyzed: true, next: first.next, reply: first.reply, progress: first.progress,
    nextSource: "local", replySource: "local" });
});

test("pending handoff preserves nonexecution and declines commitments and extra instructions", async () => {
  for (const reply of ["请先别安排新任务，等回执，收到后我依据结果更新版本记录。",
      "请先把提示词在目标 Windows 上逐项跑完，并把回执结果发我。", "请催促对方，收到核对结果后再汇报。"]) {
    await using f = await fixture({ progress: "结果正在返回", next: "等待核对结果。", reply });
    await writeFile(join(f.repo, "README.md"), "当前进度：已交付，尚未在目标机执行。\n下一步：等对方返回核对结果，再更新版本记录。");
    const r = await f.call({ text: "可以标通过吗？" });
    expect(r).toMatchObject({ nextSource: "cloud", replySource: "local", progress: "已交付，尚未在目标机执行。" });
    expect(r.reply).toContain("已经确认和还要核对");
    expect(r.reply).not.toContain("我依据");
  }
});

test("verification requests keep scope and reminders without disabling good model replies", async () => {
  for (const [next, reply, from, source] of [
    ["先实现判断恢复。", "请开发新功能。", "local", "local"],
    ["验证切回项目。", "请先实现切回项目后恢复上次判断，资料变更后提醒。", "cloud", "local"],
    ["验证切回项目。", "请切换三次检查判断。", "cloud", "local"],
    ["验证切回项目。", "请来回切换，核对判断，检查资料变化提醒。", "cloud", "cloud"]
  ]) {
    await using f = await fixture({ next, reply });
    await writeFile(join(f.repo, "README.md"), "当前进度：已支持切换。\n下一步：验证切回后保留上次判断，资料变更后提醒。");
    const r = await f.call({ text: "要做什么？" });
    expect(r).toMatchObject({ nextSource: from, replySource: source });
    expect(r.reply).toContain("提醒");
    expect(r.reply).not.toMatch(/实现|开发/);
  }
});

test("display wording keeps versions while hiding paths and suggesting a concrete verification", () => {
  expect(readable("核对 docs/ROADMAP.md、README.md 与 v1.2.0")).toBe("核对 路线图、项目说明 与 v1.2.0");
  expect(readable("查看 [依据](folder/links.md) 和 /Users/dev/sample/main.swift")).not.toMatch(/dev|swift|md/);
  expect(localReply("验证是否保留草稿。","已接通",true).reply).toContain("请验证是否保留草稿");
  expect(localReply("等待反馈，再决定。","已交付",true).reply).toBe("先等反馈，收到后再决定。");
});

test("a proposed priority does not become the only outstanding acceptance criterion", async () => {
  await using f = await fixture({ answer: "这是当前唯一未确认的验收点。", reason: "唯一的验收任务。",
    replyWhy: "这是唯一未确认的验收点。", reply: "请验证大字可读性，我核对提示是否准确。" });
  await writeFile(join(f.repo, "README.md"), "下一步：验证大字可读性。");
  const r = await f.call({ text: "下一步？" });
  expect(r.answer).toContain("一项未确认的验收点");
  expect([r.reason, r.reply, r.replyWhy].join("")).not.toMatch(/唯一|我核对/);
  expect(r.replySource).toBe("local");
});

test("a stage written in prose carries its following status and plain-language next step", async () => {
  await using f = await fixture();
  await writeFile(join(f.repo, "README.md"), "[进度](TEAM_PROGRESS.md)");
  await writeFile(join(f.repo, "TEAM_PROGRESS.md"), [
    "# 样例 · 当前进度 · 2026-12-13", "路线图：收集 → 离线核对 → 定稿",
    "当前阶段为离线核对。第一轮报告已收到，采用文字交接。",
    "【确定】其他背景资料。",
    "下一步请用[第二轮说明](docs/check.txt)查清两份画面的来源，以及统计是否重叠。先保留现有版本。",
  ].join("\n\n"));
  const local = await f.call();
  expect(local).toMatchObject({ currentStage: "离线核对", progress: "第一轮报告已收到，采用文字交接。",
    next: "用第二轮说明查清两份画面的来源，以及统计是否重叠。" });
  expect(local.reply).toContain("统计是否重叠");
  expect(local.reply).not.toMatch(/确认愿景|check.txt/);
  await f.call({ text: "请判断" });
  expect(JSON.parse(f.calls[0]).messages[0].content).not.toContain("当前要等外部结果");
});

test("the single local suggestion keeps actionable verbs without a redundant preamble", () => {
  expect(localReply("建议用第二轮记录核对两张图。", "首轮完成", true).reply).toBe("请用第二轮记录核对两张图。");
  expect(localReply("请用户试读。", "已完成", true).reply).toBe("请用户试读。");
  expect(localReply("请验证是否保留草稿。", "已接通", true).reply).not.toContain("请请");
  expect(localReply("等待甲方返回结果。", "已交付", true).reply).toBe("甲方返回结果后，把已经确认和还要核对的内容分开列给我。");
});
