import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advise } from "../src/advisor";
import { conversationOpeningIntent, conversationPurpose, projectPurposeIntro } from "../src/advisor-purpose";
import { CodexAdapter, type ContextAdapter, type SessionContext } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { SecretScrubber } from "../src/scrubber";

test.each([
  ["本项目的目标是让老人看清通知。", "对话里的目标：让老人看清通知"],
  ["项目初衷：让提醒更容易读。", "对话里的目标：让提醒更容易读"],
  ["/goal\n定位：帮助用户少走弯路。\n核心目标：减少误操作。", "对话里的目标：减少误操作"],
  ["/goal 核心目标：让设置更清楚。", "对话里的目标：让设置更清楚"],
])("extracts only an explicit conversation purpose from %s", (turn, expected) => {
  expect(conversationPurpose([turn])).toBe(expected);
});

test.each([
  "这个项目的初衷是：不管隔了多久，回来花十秒就能想起为什么做、做到哪了、接下来做什么",
  "这个项目的初衷:不管隔了多久，回来花十秒就能想起为什么做、做到哪了、接下来做什么",
])("does not keep the separator after 是/为 in %s", turn => {
  expect(conversationPurpose([turn])).toBe(
    "对话里的目标：不管隔了多久，回来花十秒就能想起为什么做、做到哪了、接下来做什么",
  );
});

test("reads the core target from a markdown-wrapped /goal block", () => {
  const turn = [
    "/goal 将 Tabtab 打磨成我的私人项目参谋。\\",
    "",
    "核心目标：\\",
    "让我切回任意项目、任意对话时，10 秒内想起项目初衷、当前进度，以及下一步最值得做什么。\\",
    "",
    "产品原则：当前对话为主，项目全局为辅。",
  ].join("\n");
  expect(conversationPurpose([turn])).toBe(
    "对话里的目标：让我切回任意项目、任意对话时，10 秒内想起项目初衷、当前进度，以及下一步最值得做什么",
  );
});

test("does not use a later section heading as an empty core target", () => {
  expect(conversationPurpose([
    [
      "/goal 将 Tabtab 打磨成我的私人项目参谋。\\",
      "",
      "核心目标：\\",
      "产品原则：当前对话为主，项目全局为辅。",
    ].join("\n"),
  ])).toBe("");
});

test.each([
  ["我想安排一个周末短途出行，重点是少折腾、别超预算。", true],
  ["我想安排一个周末短途出行，重点是少折腾、别超预算", true],
  ["我想做一个大字通知项目，为的是让老人看清关键信息。", true],
  ["我想修复导出乱码。", false],
  ["我想检查导出，重点是先跑一遍测试。", false],
  ["我想安排一个周末短途出行，重点是让你生成行程。", false],
  ["我想安排一个周末短途出行，重点是联系 user@example.com。", false],
  ["我想安排一个周末短途出行，重点是少折腾吗？", false],
  ["我想安排一个周末短途出行，重点是如果下雨就取消。", false],
  ["> 我想安排一个周末短途出行，重点是少折腾、别超预算。", false],
  ["我想安排一个周末短途出行，重点是少折腾、别超预算。\\", false],
])("keeps only a complete opening intention with a motivation", (turn, accepted) => {
  const result = conversationOpeningIntent([turn]);
  expect(Boolean(result)).toBe(accepted);
  if (accepted) expect(result).toBe(turn.replace(/[。！？!?]$/u, ""));
});

test("opening intention is temporary and is withdrawn after a changed purpose", () => {
  expect(conversationOpeningIntent([
    "我想安排一个周末短途出行，重点是少折腾、别超预算。",
    "这个项目改为只做室内活动。",
  ])).toBe("");
  expect(conversationOpeningIntent([
    "我想安排一个周末短途出行，重点是少折腾、别超预算。",
    "我改主意了，先不安排出行。",
  ])).toBe("");
  expect(conversationOpeningIntent([
    "我想安排一个周末短途出行，重点是少折腾、别超预算。",
    "我改变想法了，先不安排出行。",
  ])).toBe("");
});

test("an explicit purpose mention prevents the temporary opening fallback", () => {
  expect(conversationOpeningIntent([
    "我想安排一个周末短途出行，重点是少折腾、别超预算。",
    "本项目的目标是让老人看清通知。",
    "项目愿景是让所有人都能配置系统。",
  ])).toBe("");
});

test.each([
  "先修复导出乱码。",
  "另一个项目目标是让老人看清通知。",
  "本项目的目标是什么？",
  "示例如“本项目目标是让老人看清通知”。",
  "引用『本项目目标是让老人看清通知』。",
  "本项目的目标不是让老人看清通知。",
  "本项目的目标可能是让老人看清通知。",
  "本项目的目标是让老人看清吗？",
  "本项目的目标是让老人看清[…].",
  "assistant: 本项目的目标是让老人看清通知。",
  "<environment_context>本项目的目标是让老人看清通知。</environment_context>",
  "本项目的目标是联系 user@example.com。",
  "/goal 修几个错字。",
  "/goal\n定位：帮助用户少走弯路。",
  "本项目的目标是让大家在所有平台和各种复杂情况下都能快速、稳定、清楚地完成完整流程，并且始终保留全部历史记录和上下文信息，方便以后继续使用。",
])("does not infer a purpose from unsafe or ordinary user text: %s", turn => {
  expect(conversationPurpose([turn])).toBe("");
});

test.each([
  ["日常技能从项目配置加载。\n\n配置项说明：统一加载技能。", ""],
  ["配置工具：从项目配置加载技能。", ""],
  ["# 项目简介\n\n让 AI 在同一个平台学习设计和管理实验室。\n\n配置项说明：统一加载技能。", "让 AI 在同一个平台学习设计和管理实验室。"],
  ["帮助实验室团队管理样本。\n\n后面是使用说明。", "帮助实验室团队管理样本。"],
])("keeps a human-facing README purpose but rejects mechanics: %s", (readme, expected) => {
  expect(projectPurposeIntro(readme)).toBe(expected);
});

test("rejects ambiguous or later-changed purposes instead of choosing one", () => {
  expect(conversationPurpose([
    "本项目的目标是让老人看清通知。",
    "项目愿景是让所有人都能配置系统。",
  ])).toBe("");
  expect(conversationPurpose([
    "本项目的目标是让老人看清通知。",
    "项目目标改为面向所有用户。",
  ])).toBe("");
  expect(conversationPurpose([
    "本项目的目标是让老人看清通知。",
    "这个项目停止了。",
  ])).toBe("");
  expect(conversationPurpose([
    "本项目的目标是让老人看清通知。",
    "本项目的目标不是让老人看清通知。",
  ])).toBe("");
  expect(conversationPurpose([
    "本项目的目标是让老人看清通知。",
    "另一个项目目标是让大家配置系统。",
  ])).toBe("对话里的目标：让老人看清通知");
  expect(conversationPurpose([
    "本项目的目标是让老人看清通知。允许建议停止，不要覆盖草稿。",
  ])).toBe("对话里的目标：让老人看清通知");
  expect(conversationPurpose([
    "本项目的目标是让老人看清通知。",
    "本项目的目标是让老人看清通知。",
  ])).toBe("对话里的目标：让老人看清通知");
});

type FixtureOptions = {
  advisorPurpose?: string;
  advisorOpeningIntent?: string;
  userTurns?: string[];
  readme?: string;
  notesVision?: string;
  threadMatch?: "key" | "exact" | "recent";
  session?: Partial<SessionContext>;
};

async function fixture(options: FixtureOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-purpose-"));
  const repo = join(dir, "project-without-purpose-name");
  await mkdir(repo);
  if (options.readme !== undefined) await writeFile(join(repo, "README.md"), options.readme);
  const store = new MainlineStore(join(dir, "mainline.json"));
  if (options.notesVision) {
    const current = store.project(repo);
    store.confirm(repo, current.revision, { vision: options.notesVision, decisions: "" }, []);
  }
  const transcript: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex", text: "synthetic transcript", activeThreadId: "same-thread",
      threadMatch: options.threadMatch ?? "key", userTurns: options.userTurns,
      advisorPurpose: options.advisorPurpose,
      advisorOpeningIntent: options.advisorOpeningIntent,
    }),
  };
  const session: SessionContext = {
    appBundle: "com.openai.codex", sessionKey: "same-thread", ...options.session,
  };
  const report = await advise(repo, session, store.project(repo), {}, [transcript], {},
    new SecretScrubber(), fetch, new AbortController().signal);
  return {
    dir, repo, store, report, async close() { await rm(dir, { recursive: true, force: true }); },
  };
}

const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const sessionMeta = (cwd: string) => ({ type: "session_meta", payload: { cwd } });
const rollout = (role: string, content: string) => ({
  type: "response_item", payload: { type: "message", role, content },
});

async function codexPurposeFixture(userContent: string, hasDraft = false) {
  const home = await mkdtemp(join(tmpdir(), "pt-advisor-purpose-codex-"));
  const repo = join(home, "project");
  const id = "66666666-6666-4666-8666-666666666666";
  const sessions = join(home, ".codex/sessions/2026/01/02");
  await mkdir(repo);
  await mkdir(sessions, { recursive: true });
  const path = join(sessions, `rollout-purpose-${id}.jsonl`);
  await writeFile(path, jsonl(sessionMeta(repo), rollout("user", userContent), rollout("assistant", "收到")));
  await mkdir(join(home, ".codex"), { recursive: true });
  const db = new Database(join(home, ".codex/state_5.sqlite"));
  try {
    db.exec(`CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, recency_at INTEGER,
      title TEXT, name TEXT, archived INTEGER, source TEXT, attached_thread_parent_id TEXT
    )`);
    db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, repo, path, 1, "目标回归", "目标回归", 0, "vscode", null);
  } finally {
    db.close();
  }
  const chunk = await new CodexAdapter(home).collect(repo, {
    advisor: true, appBundle: "com.openai.codex", sessionKey: `window|${id}`, hasDraft,
  });
  return { home, repo, chunk, async close() { await rm(home, { recursive: true, force: true }); } };
}

test("uses an exact no-draft Codex user's explicit purpose only for this view", async () => {
  const f = await fixture({ advisorPurpose: "对话里的目标：让老人看清通知" });
  try {
    const before = f.store.project(f.repo);
    expect(f.report.vision).toBe("对话里的目标：让老人看清通知");
    expect(f.report.notes.vision).toBe("");
    expect(f.store.project(f.repo)).toEqual(before);
    expect(await Bun.file(join(f.dir, "mainline.json")).exists()).toBe(false);
  } finally {
    await f.close();
  }
});

test("uses a complete opening intention only as a temporary view fallback", async () => {
  const f = await fixture({
    advisorOpeningIntent: "我想安排一个周末短途出行，重点是少折腾、别超预算",
  });
  try {
    expect(f.report.vision).toBe("你当时说：我想安排一个周末短途出行，重点是少折腾、别超预算");
    expect(f.report.notes.vision).toBe("");
    expect(await Bun.file(join(f.dir, "mainline.json")).exists()).toBe(false);
  } finally {
    await f.close();
  }
});

test.each([
  { advisorOpeningIntent: "我想安排一个周末短途出行，重点是少折腾", notesVision: "已确认的项目愿景" },
  { advisorOpeningIntent: "我想安排一个周末短途出行，重点是少折腾", readme: "项目目标：资料里写的愿景。" },
  { advisorPurpose: "对话里的目标：对话里已明确的目标", advisorOpeningIntent: "我想安排一个周末短途出行，重点是少折腾" },
])("does not let the temporary opening intention outrank an existing purpose source", async options => {
  const f = await fixture(options);
  try {
    expect(f.report.vision).not.toContain("你当时说");
  } finally {
    await f.close();
  }
});

test.each([
  ["日常技能从项目配置加载。\n\n配置项说明：统一加载技能。", ""],
  ["# 项目简介\n\n让 AI 在同一个平台学习设计和管理实验室。", "让 AI 在同一个平台学习设计和管理实验室。"],
])("advisor does not mistake an unlabeled mechanism for the project purpose: %s", async (readme, expected) => {
  const f = await fixture({ readme });
  try {
    expect(f.report.vision).toBe(expected);
  } finally {
    await f.close();
  }
});

test("Codex keeps ordinary denoised userTurns but advisorPurpose reads the raw user message", async () => {
  const quoted = await codexPurposeFixture("> 本项目的目标是让老人看清通知。");
  const explicit = await codexPurposeFixture("本项目的目标是让老人看清通知。");
  const drafted = await codexPurposeFixture("本项目的目标是让老人看清通知。", true);
  try {
    expect(quoted.chunk.userTurns).toContain("本项目的目标是让老人看清通知。");
    expect(quoted.chunk.advisorPurpose).toBeUndefined();
    expect(explicit.chunk.advisorPurpose).toBe("对话里的目标：让老人看清通知");
    expect(explicit.chunk.advisorPurpose?.length).toBeLessThanOrEqual(60);
    expect(drafted.chunk.advisorPurpose).toBeUndefined();

    const adapter = new CodexAdapter(explicit.home);
    const store = new MainlineStore(join(explicit.home, "mainline.json"));
    const report = await advise(explicit.repo,
      { appBundle: "com.openai.codex", sessionKey: "window|66666666-6666-4666-8666-666666666666" },
      store.project(explicit.repo), {}, [adapter], {}, new SecretScrubber(), fetch,
      new AbortController().signal);
    expect(report.vision).toBe("对话里的目标：让老人看清通知");
  } finally {
    await quoted.close();
    await explicit.close();
    await drafted.close();
  }
});

test("Codex forwards the complete opening intention only for an exact no-draft thread", async () => {
  const opening = await codexPurposeFixture("我想安排一个周末短途出行，重点是少折腾、别超预算。");
  const drafted = await codexPurposeFixture("我想安排一个周末短途出行，重点是少折腾、别超预算。", true);
  try {
    expect(opening.chunk.advisorOpeningIntent).toBe("我想安排一个周末短途出行，重点是少折腾、别超预算");
    expect(drafted.chunk.advisorOpeningIntent).toBeUndefined();

    const adapter = new CodexAdapter(opening.home);
    const store = new MainlineStore(join(opening.home, "mainline.json"));
    const report = await advise(opening.repo,
      { advisor: true, appBundle: "com.openai.codex", sessionKey: "window|66666666-6666-4666-8666-666666666666" },
      store.project(opening.repo), {}, [adapter], {}, new SecretScrubber(), fetch,
      new AbortController().signal);
    expect(report.vision).toBe("你当时说：我想安排一个周末短途出行，重点是少折腾、别超预算");
    expect(report.notes.vision).toBe("");
    expect(await Bun.file(join(opening.home, "mainline.json")).exists()).toBe(false);
  } finally {
    await opening.close();
    await drafted.close();
  }
});

test("Codex keeps a markdown goal's purpose label readable", async () => {
  const fixture = await codexPurposeFixture([
    "/goal 将 Tabtab 打磨成我的私人项目参谋。\\",
    "",
    "核心目标：\\",
    "让我切回任意项目、任意对话时，10 秒内想起项目初衷、当前进度，以及下一步最值得做什么。\\",
  ].join("\n"));
  try {
    expect(fixture.chunk.advisorPurpose).toBe(
      "对话里的目标：让我切回任意项目、任意对话时，10 秒内想起项目初衷、当前进度，以及下一步最值得做什么",
    );
  } finally {
    await fixture.close();
  }
});

test("advisor does not treat a denoised userTurns value as a purpose without the strict field", async () => {
  const f = await fixture({ userTurns: ["本项目的目标是让老人看清通知。"] });
  try {
    expect(f.report.vision).toBe("");
  } finally {
    await f.close();
  }
});

test("confirmed memory and explicit project material outrank conversation purpose", async () => {
  const memory = await fixture({
    notesVision: "已确认的项目愿景",
    readme: "项目目标：资料里写的愿景。",
    advisorPurpose: "对话里的目标：对话里的另一目标",
  });
  const documented = await fixture({
    readme: "项目目标：资料里写的愿景。",
    advisorPurpose: "对话里的目标：对话里的另一目标",
  });
  try {
    expect(memory.report.vision).toBe("已确认的项目愿景");
    expect(documented.report.vision).toBe("资料里写的愿景。");
  } finally {
    await memory.close();
    await documented.close();
  }
});

test.each([
  ["recent", {}, ""],
  ["key", { draftText: "正在输入的草稿" }, ""],
  ["key", { appBundle: "com.apple.Terminal" }, ""],
])("does not use conversation purpose without an exact no-draft Codex thread (%s)", async (threadMatch, session, expected) => {
  const f = await fixture({
    threadMatch: threadMatch as FixtureOptions["threadMatch"], session,
    advisorPurpose: "对话里的目标：让老人看清通知",
  });
  try {
    expect(f.report.vision).toBe(expected);
  } finally {
    await f.close();
  }
});
