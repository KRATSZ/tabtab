/** Worker for portfolio-e2e.ts. It only receives a new temporary HOME. */
import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { advise } from "../src/advisor";
import type { ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { portfolioEvidence } from "../src/portfolio";
import { SecretScrubber } from "../src/scrubber";

const root = process.env.TABTAB_E2E_HOME ?? "";
if (!root || homedir() !== root) throw new Error("worker HOME is not the verifier root");
const currentCodex = "00000000-0000-4000-8000-000000000001";
const currentHarness = "session-current";
const codexRoot = join(root, ".codex");
const harnessRoot = join(root, ".dsh");
const repo = join(root, "current-project");
const scrubber = new SecretScrubber();
const failures: string[] = [];
const warnings: string[] = [];
const observations: Record<string, unknown>[] = [];
const check = (label: string, condition: unknown, detail: string) => { if (!condition) failures.push(`${label}: ${detail}`); };
const warn = (label: string, detail: string) => warnings.push(`${label}: ${detail}`);
const textBlock = (text: string) => ({ type: "text", text });
const codexUser = (text: string, timestamp: string) => JSON.stringify({ timestamp,
  type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
const harnessUser = (text: string, timestamp: string) => JSON.stringify({ timestamp,
  type: "user/message", data: { role: "user", content: [textBlock(text)] } });

async function writeCodex(id: string, cwd: string, turns: [string, string][]) {
  const directory = join(codexRoot, "sessions", "2026", "12", "14");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `rollout-2026-12-14T00-00-00-${id}.jsonl`);
  await writeFile(path, [JSON.stringify({ type: "session_meta", payload: { id } }),
    ...turns.map(([text, timestamp]) => codexUser(text, timestamp))].join("\n"));
  return path;
}

async function writeHarness(id: string, cwd: string, turns: [string, string][]) {
  const directory = join(harnessRoot, "sessions", "fixture", id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "session.v4.jsonl.zstd"), Bun.zstdCompressSync([
    JSON.stringify({ type: "session", version: 4, id, cwd }),
    ...turns.map(([text, timestamp]) => harnessUser(text, timestamp)),
  ].join("\n")));
}

await mkdir(repo, { recursive: true });
await writeFile(join(repo, "README.md"), "当前只做判断，不自动修改项目。");
await mkdir(codexRoot, { recursive: true });
const index = new Database(join(codexRoot, "state_5.sqlite"));
index.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, created_at INTEGER, source TEXT, archived INTEGER)");
const insert = index.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)");
const addCodex = async (id: string, cwd: string, turns: [string, string][], createdAt: number) => {
  const path = await writeCodex(id, cwd, turns);
  insert.run(id, cwd, path, createdAt, "vscode", 1);
};

await addCodex("00000000-0000-4000-8000-000000000010", join(root, "weak-goal"), [[
  "我部署本机助手的初衷，是让断网时的文档查找快一点；我更看重找对文件，不追求打字快。", "2026-12-12T08:00:00.000Z",
]], 1);
await writeHarness("session-weak-decoy", join(root, "computer-project"), [[
  "已经有一份照片压缩工具，可以复用。", "2026-12-12T09:00:00.000Z",
]]);
await addCodex("00000000-0000-4000-8000-000000000011", join(root, "strong-goal"), [[
  "我的初衷是让离线文档索引在断网时快速找到正确文件，不追求打字快。", "2026-12-12T07:00:00.000Z",
]], 2);
const meetingId = "00000000-0000-4000-8000-000000000012";
const meetingCwd = join(root, "meeting-project");
const meetingPath = await writeCodex(meetingId, meetingCwd, [[
  "我整理了会议纪要的纠错样例和人工打分，后续可以复用。", "2026-12-12T08:00:00.000Z",
]]);
insert.run(meetingId, meetingCwd, meetingPath, 3, "vscode", 1);
await addCodex("00000000-0000-4000-8000-000000000013", join(root, "switch-project"), [[
  "以前决定继续更换方案。", "2026-12-12T06:00:00.000Z",
]], 2);
await addCodex("00000000-0000-4000-8000-000000000014", join(root, "generic-a"), [[
  "速度测试和助手都在继续。", "2026-12-13T06:00:00.000Z",
]], 1);
await addCodex("00000000-0000-4000-8000-000000000015", join(root, "generic-b"), [[
  "测试助手的速度结果已经记录。", "2026-12-13T07:00:00.000Z",
]], 1);
await writeHarness(currentHarness, join(root, "active-harness"), [[
  "当前 Harness 对话里的工作，不应被带回。", "2026-12-14T08:00:00.000Z",
]]);
await writeHarness("session-old-harness", join(root, "harness-goal"), [[
  "Harness 端已有离线文档索引的人工检索结果，可用于当前判断。", "2026-12-11T08:00:00.000Z",
]]);
index.close();

let currentText = "";
let currentAnswer = "上次仍在讨论。";
const codexAdapter: ContextAdapter = {
  id: "codex", watchPaths: () => [],
  collect: async () => ({ id: "codex", activeThreadId: currentCodex, threadMatch: "key" as const,
    recentDialogue: `user: ${currentText}\nassistant: ${currentAnswer}` }),
};
const harnessAdapter: ContextAdapter = {
  id: "deepseek-harness", watchPaths: () => [],
  collect: async () => ({ id: "deepseek-harness", activeThreadId: currentHarness, threadMatch: "key" as const,
    recentDialogue: `user: ${currentText}\nassistant: ${currentAnswer}` }),
};
const project = new MainlineStore(join(root, "mainline.json")).project(repo);
const noNetwork = async () => { throw new Error("network call in offline E2E"); };

async function run(label: string, question: string, source: "codex" | "harness" = "codex") {
  currentText = question;
  const activeId = source === "harness" ? currentHarness : currentCodex;
  const evidence = await portfolioEvidence(activeId, question, scrubber, undefined, source);
  const report = await advise(repo, { appBundle: source === "harness" ? "com.deepseek.dsh" : "com.openai.codex",
    sessionKey: activeId }, project, { text: "" }, [source === "harness" ? harnessAdapter : codexAdapter], {}, scrubber,
    noNetwork as typeof fetch, new AbortController().signal);
  const visible = { progress: report.progress ?? "", next: report.next ?? "", reply: report.reply ?? "",
    basis: report.basis ?? "", threadNote: report.threadNote ?? "", threadStatus: report.threadStatus ?? "",
    cards: report.cards ?? [] };
  observations.push({ label, evidence, visible });
  return { evidence, visible };
}

const weak = await run("weak-goal-is-observation", "我们这台电脑生成回答太慢，值得继续压缩首字等待吗？");
if (!weak.evidence.length) warn("weak-goal-is-observation", "没有命中，保留为弱样本观察");
const strong = await run("strong-shared-object", "离线文档索引的首字等待太慢，值得继续压缩吗？");
check("strong/evidence", strong.evidence.some(item => item.kind === "goal" && item.excerpt.includes("离线文档索引")), "没有发现共享唯一对象的长期初衷");

const meeting = await run("meeting-asset-before-withdrawal", "还要单独做一套会议纪要的纠错评测吗？");
check("meeting/evidence", meeting.evidence.some(item => item.kind === "opportunity" && item.excerpt.includes("会议纪要")), "没有发现可复用评测资产");
check("meeting/visible", meeting.visible.next.includes("会议纪要") && meeting.visible.next.includes("纠错")
  && meeting.visible.reply.includes("会议纪要") && meeting.visible.reply.includes("纠错")
  && meeting.visible.basis.includes("meeting-project") && meeting.visible.threadNote.includes("会议纪要"), "用户可见建议没有具体动作、依据和来源");

const withdrawalDb = new Database(join(codexRoot, "state_5.sqlite"));
const withdrawnId = "00000000-0000-4000-8000-000000000016";
const withdrawnPath = await writeCodex(withdrawnId, meetingCwd, [[
  "会议纪要纠错样例标注错了，我决定不再用这批记录。", "2026-12-14T07:00:00.000Z",
]]);
withdrawalDb.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)", withdrawnId, meetingCwd, withdrawnPath, 4, "vscode", 1);
withdrawalDb.close();
await new Promise(resolve => setTimeout(resolve, 300));
const withdrawn = await run("meeting-asset-after-withdrawal", "还要单独做一套会议纪要的纠错评测吗？");
check("meeting/withdrawal", !withdrawn.evidence.some(item => item.kind === "opportunity" && item.excerpt.includes("会议纪要"))
  && withdrawn.visible.reply === ""
  && !/(?:先用|再用|复用|继续用|拿.*(?:评测|比较))/u.test(withdrawn.visible.next), "撤回后仍给出旧资产动作或可填回复");

// Keep this purpose distinct from the Harness asset above. The assertion must
// prove that the visible source, note and citation card are the same goal, not
// merely that some other evidence row happened to contain the target words.
const uniqueGoalId = "00000000-0000-4000-8000-000000000017";
const uniqueGoalCwd = join(root, "MetaBioFab");
const uniqueGoalPath = await writeCodex(uniqueGoalId, uniqueGoalCwd, [[
  "MetaBioFab 的核心目标是让实验台校准结果可复现，最重要的衡量标准是重复实验一致。", "2026-12-13T08:00:00.000Z",
]]);
const uniqueDb = new Database(join(codexRoot, "state_5.sqlite"));
uniqueDb.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)", uniqueGoalId, uniqueGoalCwd, uniqueGoalPath, 5, "vscode", 1);
uniqueDb.close();
await new Promise(resolve => setTimeout(resolve, 300));
const unique = await run("unique-purpose-background", "MetaBioFab 下一阶段优先级如何取舍？");
const uniqueSource = unique.evidence.find(item => item.source.includes("MetaBioFab"))?.source ?? "";
const uniqueCards = JSON.stringify(unique.visible.cards);
check("unique/evidence", unique.evidence.length === 1 && uniqueSource.length > 0, "唯一目标案例被其他证据混淆");
check("unique/report", !/(?:先用|再用|复用|继续用|拿.*(?:评测|比较))/u.test(unique.visible.next)
  && unique.visible.basis.includes(uniqueSource)
  && unique.visible.threadNote.includes("重复实验一致") && uniqueCards.includes(uniqueSource)
  && uniqueCards.includes("MetaBioFab"), "目标、来源、threadNote 和引用卡片没有指向同一条");

const stopped = await run("current-stop-overrides-old-plan", "不改了，保留当前设置，先用一周。");
check("stop", stopped.evidence.length === 0 && stopped.visible.reply === "", "当前停手决定没有保持静默");

const generic = await run("generic-unrelated-is-silent", "这个助手的速度和测试还要继续吗？");
check("generic", generic.evidence.length === 0 && Object.values(generic.visible).every(value => !String(value).includes("跨项目") && !String(value).includes("本机助手")), "通用词带入了无关历史或可见初衷");

const reverse = await run("harness-current-exclusion", "离线文档索引的检索结果能否帮助当前判断？", "harness");
check("harness/current-exclusion", reverse.evidence.every(item => !item.excerpt.includes("当前 Harness 对话里的工作")), "当前 Harness 对话被带回");
check("harness/old-history", reverse.evidence.some(item => item.source.includes("DeepSeek Harness") && item.excerpt.includes("离线文档索引")), "Harness 旧历史未被读到");
check("harness/report", `${reverse.visible.basis} ${reverse.visible.threadNote}`.includes("离线文档索引"), "反向 Harness 报告没有显示跨端依据");

console.log(JSON.stringify({ pass: failures.length === 0, failures, warnings, observations }));
if (failures.length) process.exitCode = 1;
