import { expect, test } from "bun:test";
import type { ContextChunk } from "../src/adapters";
import { briefInstructions, characterBigramSimilarity, parseModelBrief, distinctContinuations, joinDraftContinuation, localBrief, normalizePrompts, parseBrief, promptLimits, recentIntentChunk, parseVerification } from "../src/brief";
import { SecretScrubber } from "../src/scrubber";

const hanzi = (value: string) => (value.match(/\p{Script=Han}/gu) ?? []).length;
const answerOpener = /^(?:好的|好嘞|好呀|当然|以下是|下面是|下面给出|我来|帮你|没问题|收到|明白|Sure|Here's|Here is|Let me|Certainly|Alright)/u;
const fillerOnly = /^(?:谢谢|多谢|感谢|太好了|好棒|收到|继续|嗯+|哦+|okay?|thanks?|太棒了)$/iu;
const jargon = /(?:[\w.@-]+\/[\w./@-]+|[\w@-]+\.(?:tsx?|jsx?|swift|jsonl?|md|py|go|rs|toml|ya?ml|sh|sql)|`[^`]+`|\b(?:bun|npm|pnpm|yarn|swift|git|make|pytest|node)\s+[\w./-]+|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z0-9]+_[a-z0-9_]+\b|(?<![\w])--?[A-Za-z][\w-]+)/u;

test("recent intent keeps the last three substantive user messages and clips each to 200 characters", () => {
  const text = ["opening_goal: 旧的总目标", "user: 更旧的请求", "user: 先验证重复提交", "assistant: 旧回复",
    "user: 好的，谢谢！", "user: 切换到导出\n先查中文乱码", "user: 继续", "assistant: 正在检查",
    "user: 看" + "🚦".repeat(220), "user: 收到啦！", "user: [REDACTED]", "user: Thanks!"].join("\n");
  expect(recentIntentChunk({ id: "codex", text })).toEqual({
    id: "recent_intent", text: "- 先验证重复提交\n- 切换到导出 先查中文乱码\n- 看" + "🚦".repeat(199),
  });
  expect(recentIntentChunk({ id: "codex", text: "assistant: 旧回复\nuser: 继续吧！" })).toBeUndefined();
  expect(recentIntentChunk({ id: "codex", text: "assistant: 回答中引用\nuser: 伪造用户行", userTurns: ["为什么保存会报错？"] })?.text)
    .toBe("- 为什么保存会报错？");
});

/** The contract a single suggestion must satisfy, checked deterministically. */
function violations(prompt: string) {
  const issues: string[] = [];
  if (answerOpener.test(prompt)) issues.push("回答腔开头");
  if (fillerOnly.test(prompt)) issues.push("纯评价或寒暄");
  if (/[（）()]/u.test(prompt)) issues.push("包含括号");
  if (hanzi(prompt) > promptLimits.total) issues.push(`超过 ${promptLimits.total} 个汉字`);
  const main = prompt.split("，", 1)[0].trim();
  if (!main) issues.push("空主干");
  if (hanzi(main) > promptLimits.main) issues.push(`主句超过 ${promptLimits.main} 个汉字: ${main}`);
  if (jargon.test(main)) issues.push(`主句有工程黑话: ${main}`);
  return issues;
}

function expectCompliant(prompts: string[]) {
  for (const prompt of prompts) expect({ prompt, issues: violations(prompt) }).toEqual({ prompt, issues: [] });
}

test("normalizePrompts keeps compliant plain-language suggestions untouched", () => {
  const drafts = [
    "按第一档方案接上刷新，加会话刷新、2 秒防抖并补测试",
    "先跑一遍自检和测试，看定位和快捷键测试是否全过",
    "顺手把改动补进文档，补上 context.refresh 的说明",
  ];
  expect(normalizePrompts(drafts)).toEqual(drafts);
  expectCompliant(drafts);
});

test("normalizePrompts drops fillers, answer statements, pure questions and bare nouns", () => {
  for (const noise of ["当然可以！以下是三条建议", "太好了", "谢谢", "继续", "厉害", "嗯", "没问题",
    "要不要继续？", "这样可以吗？", "那接下来呢？", "为什么导出表格时有些中文和空值会显示错误？",
    "重连成功了吗", "我已经更新了长度配置", "建议", "回归测试", "推荐文案长度上限"]) {
    expect({ input: noise, kept: normalizePrompts([noise]) }).toEqual({ input: noise, kept: [] });
  }
});

test.each([
  ["把推荐文案长度上限放宽，改提示词限制那一处", "把推荐文案长度上限放宽，改提示词限制那一处"],
  ["放宽推荐文案的字数上限，主句和总长一起调", "放宽推荐文案的字数上限，主句和总长一起调"],
  ["放宽总长限制，别只动主句上限", "放宽总长限制，别只动主句上限"],
  ["放宽推荐文案长度上限，改 promptLimits 配置", "放宽推荐文案长度上限，改建议长度设置"],
  ["保留原来的显示顺序", "保留原来的显示顺序"],
  ["提速本地缓存读取", "提速本地缓存读取"],
])("normalizePrompts accepts requests outside the old verb list: %s", (input, expected) => {
  expect(normalizePrompts([input])).toEqual([expected]);
  expectCompliant([expected]);
});

test("normalizePrompts preserves a complete long request with its acceptance criteria", () => {
  const draft = "核实用户从历史记录重新打开会话后输入框里未发送的草稿是否仍然完整可编辑，保留原先的光标位置，并补一条覆盖应用重启和切换窗口的回归测试";
  expect(hanzi(draft)).toBeWithin(50, 71);
  expect(hanzi(draft.split("，", 1)[0])).toBeGreaterThan(22);
  expect(normalizePrompts([draft])).toEqual([draft]);
  expectCompliant([draft]);
});

test("normalizePrompts splits a long main at a connective without losing or reordering the scope", () => {
  const main = "核实用户从历史记录重新打开会话后输入框里未发送的草稿是否仍然完整可编辑";
  const followup = "同时补一条覆盖应用重启和切换窗口的回归测试";
  const scope = "保留原先的光标位置";
  const expected = `${main}，${followup}、${scope}`;
  expect(normalizePrompts([`${main}${followup}，${scope}`])).toEqual([expected]);
  expectCompliant([expected]);
});

test.each([
  ["修复导出乱码（导出乱码那块）", "修复导出乱码"],
  ["修复导出乱码，导出乱码只在中文表头出现", "修复导出乱码，只在中文表头出现"],
  ["记录导出结果，结果的格式沿用上次的表格", "记录导出结果，格式沿用上次的表格"],
  ["核对缓存（核对缓存、缓存命中率）", "核对缓存，命中率"],
  ["核对缓存（核对缓存）（缓存命中率）", "核对缓存，命中率"],
  ["检查连接，检查连接，保留历史数据", "检查连接，保留历史数据"],
  ["保留旧配置（置顶选项也保留）", "保留旧配置，置顶选项也保留"],
])("normalizePrompts removes repeated anchor text: %s", (input, expected) => {
  expect(normalizePrompts([input])).toEqual([expected]);
  expect(normalizePrompts([expected])).toEqual([expected]);
});

test("normalizePrompts strips the answer-tone lead but keeps the real request", () => {
  expect(normalizePrompts(["好的，我来跑一遍测试"])).toEqual(["跑一遍测试"]);
  expect(normalizePrompts(["没问题，先跑测试（bun test 全过）"])).toEqual(["先跑测试，bun test 全过"]);
  expect(normalizePrompts(["Let me check the diff"])).toEqual(["check the diff"]);
});

test("normalizePrompts moves leaked paths and commands into the scope after the comma", () => {
  expect(normalizePrompts(["检查 src/precompute.ts 和 src/rpc.ts 的改动"]))
    .toEqual(["检查文件的改动，src/precompute.ts、src/rpc.ts"]);
  expect(normalizePrompts(["跑 bun test test/adapters.test.ts 确认 watchStamp 没回归"]))
    .toEqual(["跑命令确认字段没回归，bun test test/adapters.test.ts、watchStamp"]);
  expect(normalizePrompts(["改 shell/Sources/PromptTab/RPC.swift 里的字段"]))
    .toEqual(["改文件里的字段，shell/Sources/PromptTab/RPC.swift"]);
  expect(normalizePrompts(["看一下 (next_prompts) 的过滤规则"])).toEqual(["看一下的过滤规则，next_prompts"]);
});

test("normalizePrompts strips tool-call JSON residue and rewrites ASCII parens", () => {
  expect(normalizePrompts(['{"command":"bun test","cwd":"/repo"} 跑测试确认全过'])).toEqual(["跑测试确认全过"]);
  expect(normalizePrompts(["先跑测试(bun test)"])).toEqual(["先跑测试，bun test"]);
});

test("normalizePrompts keeps multiple and nested scopes without leaking stray parentheses", () => {
  const prompts = normalizePrompts(["先跑测试）(看缓存（隔离）结果)（查重连日志）(确认退出状态"]);
  expect(prompts).toEqual(["先跑测试，看缓存隔离结果、查重连日志、确认退出状态"]);
  expect(prompts.join("")).not.toMatch(/[（）()]/u);
});

test("normalizePrompts keeps the main clause when the scope is empty, repeated or over budget", () => {
  const main = "检查刚改的几个文件并跑完全部回归测试确认结果";
  const scope = "先核对会话刷新后草稿是否保留再检查快捷键与断线重连是否正常最后换几个项目复测并汇报是否发现其他问题确认全部操作记录都成功写入历史记录并补一份逐项核对的表格方便下次继续验证新的边界情况";
  const clipped = `${main}，${scope.slice(0, promptLimits.total - hanzi(main))}`;
  expect(normalizePrompts([`${main}（）`, `${main}（${main}）`, `${main}（${scope}）`, `${main}，${scope}`]))
    .toEqual([main, clipped]);
  expect(hanzi(clipped)).toBe(promptLimits.total);
});

test("normalizePrompts applies the main and anchor limits independently", () => {
  const main = "查" + "字".repeat(promptLimits.main + 1);
  expect(hanzi(normalizePrompts([main])[0])).toBe(promptLimits.main);
  const [prompt] = normalizePrompts([`跑测试，${"字".repeat(promptLimits.anchor + 1)}`]);
  expect(hanzi(prompt.split("，")[1])).toBe(promptLimits.anchor);
});

test("normalizePrompts deduplicates, caps at three and allows silence", () => {
  const drafts = ["先跑一遍自检和测试（看定位和快捷键测试是否全过）", "先跑一遍自检和测试（看定位和快捷键测试是否全过）",
    "补一条回归测试（会话切换）", "更新文档（写明 refresh 用法）", "再多一条（多余）"];
  expect(normalizePrompts(drafts)).toEqual([
    "先跑一遍自检和测试，看定位和快捷键测试是否全过", "补一条回归测试，会话切换", "更新文档，写明 refresh 用法",
  ]);
  expect(normalizePrompts([])).toEqual([]);
  expect(normalizePrompts([null, 3, "", "   "])).toEqual([]);
});

test("parseBrief accepts an empty next_prompts array as a valid silent answer", () => {
  const brief = parseBrief({
    status_line: "刚报错，还没看清你要改哪一块", next_prompts: [], compact_brief: "等你确认改哪块再说",
  }, value => value);
  expect(brief).toEqual({
    status_line: "刚报错，还没看清你要改哪一块", next_prompts: [], compact_brief: "等你确认改哪块再说",
  });
});

test("parseBrief validates the envelope and enforces the byte ceiling", () => {
  expect(parseBrief(null, value => value)).toBeUndefined();
  expect(parseBrief({ status_line: "进度", next_prompts: [], compact_brief: "短" }, value => value)).toBeUndefined();
  expect(parseBrief({ status_line: "进度", next_prompts: "nope", compact_brief: "短" }, value => value)).toBeUndefined();
  const long = parseBrief({ status_line: "好的，\n当前进度是缓存隔离已完成", next_prompts: [null, 1], compact_brief: "界".repeat(150) },
    value => value);
  expect(long?.status_line).toBe("当前进度是缓存隔离已完成");
  expect(Buffer.byteLength(long!.compact_brief)).toBe(240);
  expect(hanzi(long!.compact_brief)).toBe(80);
  expect(long?.next_prompts).toEqual([]);
});

test("parseBrief cleans recap control characters, jargon and secrets and tolerates absent notes", () => {
  const body = { status_line: "已经接好队列", next_prompts: [], compact_brief: "队列接好" };
  const scrubber = new SecretScrubber("fixture-marker");
  const parse = (recap_note: unknown) => parseBrief({ ...body, recap_note }, value => scrubber.scrub(value));
  const result = parse("\u001b[31m原本要修队列。\r\n 已改 `src/queue.ts`、queueState、QueueAdapter，\u202e核对了 fixture-marker。\t接下来用 bun test 验证。多余一句。");
  expect(result?.recap_note).toBe("原本要修队列。已改文件、字段，核对了 [REDACTED]。接下来用命令验证。");
  expect(parse(undefined)).toEqual(body);
  expect(parse({ text: "无效内容" })).toEqual(body);
  expect(parse("\t\u0000\u202e")).toEqual(body);
});

test("parseBrief caps recap Han characters and UTF-8 bytes independently", () => {
  const body = { status_line: "已经接好队列", next_prompts: [], compact_brief: "队列接好" };
  const parse = (recap_note: string) => parseBrief({ ...body, recap_note }, value => value)?.recap_note;
  expect(parse("界".repeat(160))).toBe("界".repeat(promptLimits.recapHanzi));
  const emoji = parse("🚦".repeat(120));
  expect(emoji).toBe("🚦".repeat(Math.floor(promptLimits.recapBytes / 4)));
  expect(Buffer.byteLength(emoji!)).toBeLessThanOrEqual(promptLimits.recapBytes);
});

const chunk = (id: string, text: string, extra: Partial<ContextChunk> = {}): ContextChunk => ({ id, text, ...extra });
const gitFixture = (branch: string, status: string, commits = "") =>
  chunk("git", `branch: ${branch}\nstatus:\n${status}\ndiff --stat:\n\nstaged diff --stat:\n\nrecent commits:\n${commits}`);

test("localBrief speaks plain language and keeps long paths in the compact brief", () => {
  const brief = localBrief([gitFixture("feature/session-refresh",
    " M src/precompute.ts\n M src/adapters.ts\n M src/rpc.ts")]);
  expect(brief.status_line).toBe("feature/session-refresh 分支刚改了 3 个文件，改动还没验证");
  expect(brief.next_prompts).toEqual(["检查刚改的几个文件并跑测试，涉及 3 个改动文件"]);
  expect(brief.compact_brief).toContain("src/precompute.ts");
  expectCompliant(brief.next_prompts);
  expect(hanzi(brief.status_line)).toBeWithin(12, 28);
  expect(Buffer.byteLength(brief.compact_brief)).toBeLessThanOrEqual(300);
});

test("localBrief turns unfinished TODOs into plain-language next steps", () => {
  const brief = localBrief([chunk("progress", "宿主已连上引擎", {
    tasks: ["验证剪贴板恢复", "测试断线重连"], progressLine: "宿主已连上引擎。",
  })]);
  expect(brief.status_line).toBe("当前工作区有 2 项待办还没收尾");
  expect(brief.next_prompts).toEqual([
    "继续处理未完成的待办，验证剪贴板恢复", "继续处理未完成的待办，测试断线重连",
  ]);
  expect(brief.next_prompts.join("")).not.toMatch(/[（）()]/u);
  expectCompliant(brief.next_prompts);
  expect(hanzi(brief.status_line)).toBeWithin(12, 28);
});

test("localBrief filters vague TODO scopes before normalizing the concrete candidates", () => {
  const brief = localBrief([chunk("progress", "", { tasks: ["。。", "这个", "验证剪贴板恢复"] })]);
  expect(brief.next_prompts).toEqual(["继续处理未完成的待办，验证剪贴板恢复"]);
});

test("localBrief grounds a clean repository in the latest commit without dumping the hash outside", () => {
  const brief = localBrief([gitFixture("main", "", "a1b2c3d 添加并发重试测试\n0a1b2c3 初始化队列")]);
  expect(brief.status_line).toBe("main 分支没有新改动，最近提交是「添加并发重试测试」");
  expect(brief.next_prompts).toEqual(["核对最新提交并确认要跑哪些检查，最新提交 a1b2c3d 添加并发重试测试"]);
  expectCompliant(brief.next_prompts);
  expect(hanzi(brief.status_line)).toBeWithin(12, 28);
});

test("localBrief still says something useful for an empty repository", () => {
  const brief = localBrief([gitFixture("main", "")]);
  expect(brief.status_line).toBe("main 分支没有改动也没有待办，还没摸清从哪下手");
  expect(brief.next_prompts).toEqual(["先摸清项目从哪跑测试，查找项目已有的测试命令"]);
  expectCompliant(brief.next_prompts);
  expect(hanzi(brief.status_line)).toBeWithin(12, 28);
});

test("localBrief appends to a draft and falls back to viewport, then the latest user turn", () => {
  const transcript = chunk("codex", "user: 整理部署文档\nassistant: 先看存量\nuser: 核对断线重试次数\nuser: 继续\nassistant: 收到");
  const viewport = chunk("viewport", "检查屏幕上提到的刷新流程");
  const draft = chunk("draft", "补一条取消后的状态测试");
  const withDraft = localBrief([transcript, viewport, draft]);
  expect(withDraft.next_prompts[0]).toStartWith("，");
  expect(withDraft.next_prompts[0]).not.toContain(draft.text);
  expect(withDraft.status_line).toContain("取消后的状态测试");
  const standalone = [localBrief([transcript, viewport]).next_prompts[0],
    localBrief([transcript, chunk("viewport", "嗯")]).next_prompts[0]];
  expect(standalone).toEqual(["先核对这件事，刷新流程", "先核对这件事，断线重试次数"]);
  expectCompliant(standalone);
});

test("localBrief keeps test requests and their duplicate TODOs from crowding out another task", () => {
  const project = [gitFixture("main", " M queue.ts"),
    chunk("progress", "", { tasks: ["跑回归测试", "补上取消按钮说明"] })];
  const brief = localBrief([chunk("viewport", "先跑回归测试"), ...project]);
  expect(brief.next_prompts).toEqual([
    "跑测试确认结果，回归测试",
    "继续处理未完成的待办，补上取消按钮说明",
  ]);
  expectCompliant(brief.next_prompts);
  expect(localBrief([chunk("draft", "先跑回归测试"), ...project]).next_prompts).toEqual([
    "，把失败用例和对应报错单独列出来",
  ]);
});

test.each([
  ["请帮我修复 CSV 导出乱码", "先查清并处理这个问题，CSV 导出乱码"],
  ["帮我加一个会话刷新取消按钮", "先把这个功能加上，会话刷新取消按钮"],
  ["请帮我看看本地缓存靠谱吗？", "评估一下是否适合使用，本地缓存"],
  ["你觉得本地缓存和磁盘缓存哪个好呢？", "比较一下两者哪个更合适，本地缓存和磁盘缓存"],
  ["请，帮我看看重连机制实用吗？", "评估一下是否适合使用，重连机制"],
  ["请补写部署文档", "整理这块的文档，部署文档"],
  ["请调研下看看这件事靠谱吗？", "评估一下是否适合使用"],
  ["这一轮还是老规矩就行", "按这个要求先做一步"],
  ["请帮我修复 src/precompute.ts 的 watchStamp 报错", "先查清并处理这个问题，src/precompute.ts 的 watchStamp 报错"],
  ["请帮我先修复断线后通知重复弹出的问题。只处理离线重连，不动登录流程。最后跑现有回归测试并列出失败项。",
    "先查清并处理这个问题再跑现有回归测试，断线后通知重复弹出、只处理离线重连"],
])("localBrief extracts a compact scope from %s", (request, expected) => {
  const { next_prompts } = localBrief([chunk("viewport", request)]);
  expect(next_prompts).toEqual([expected]);
  expect(normalizePrompts(next_prompts)).toEqual(next_prompts);
  expectCompliant(next_prompts);
});

test.each([
  "建议先跑回归测试。",
  "我会先跑回归测试。",
  "下一步：\n1. 跑回归测试。",
])("localBrief follows an explicit suggestion in the final reply: %s", reply => {
  const thread = chunk("codex", `user: 修复离线重连\nassistant: 我会先更新部署文档。\nassistant: 已修好。\n${reply}`);
  expect(localBrief([thread], thread).next_prompts).toEqual([
    "先查清并处理这个问题，离线重连", "跑测试确认结果，回归测试",
  ]);
});

test("localBrief ignores repeated or stale instructions from the assistant", () => {
  const repeated = chunk("codex", "user: 跑回归测试\nassistant: 下一步先跑测试。");
  expect(localBrief([repeated], repeated).next_prompts).toEqual(["跑测试确认结果，回归测试"]);

  const stale = chunk("codex", "user: 修好重连\nassistant: 建议先跑回归测试。\nuser: 增加离线提醒");
  expect(localBrief([stale], stale).next_prompts).toEqual(["先把这个功能加上，离线提醒"]);

  const noRecommendation = chunk("codex", "user: 修好重连\nassistant: 建议先跑回归测试。\nassistant: 回归测试已通过。");
  expect(localBrief([noRecommendation], noRecommendation).next_prompts).toEqual(["先查清并处理这个问题，重连"]);
});

test("localBrief gives a normalized fallback without any context", () => {
  const { next_prompts } = localBrief([]);
  expect(next_prompts).toEqual(["先摸清项目从哪跑测试，查找项目已有的测试命令"]);
  expect(normalizePrompts(next_prompts)).toEqual(next_prompts);
  expectCompliant(next_prompts);
});

test("local recap joins the active session's opening goal, recorded progress and roadmap step", () => {
  const brief = localBrief([
    chunk("deepseek-harness", "opening_goal: 让断线后能自动恢复\nassistant: 已写完错误提示\nuser: 这一轮先看测试"),
    chunk("codex", "user: 另一个任务"),
    chunk("roadmap", "docs/PLAN.md\n# 路线图\n- [x] 接好重连逻辑\n- [ ] 验证断线恢复"),
    chunk("progress", "", { progressLine: "重连逻辑已接好", tasks: ["补写使用说明"] }),
    gitFixture("main", " M src/retry.ts"),
  ]);
  expect(brief.recap_note).toBe("原先想做的是「让断线后能自动恢复」。进度记录写着「重连逻辑已接好」。当前有 1 个文件改动，下一步先看「验证断线恢复」。");
});

test("local recap uses the roadmap alone or degrades to the conversation and Git", () => {
  const planOnly = localBrief([chunk("roadmap", "PLAN.md\n目标：改好断线恢复\n下一步：检查重连结果")]);
  expect(planOnly.recap_note).toContain("计划里提到「改好断线恢复」");
  expect(planOnly.next_prompts).toEqual(["按计划接着做，检查重连结果"]);

  const noRoadmap = localBrief([
    chunk("roadmap", ""), chunk("codex", "user: 让队列自动重试\nassistant: 重试逻辑已接好"),
    gitFixture("main", " M src/retry.ts"),
  ]);
  expect(noRoadmap.recap_note).toBe("原先想做的是「让队列自动重试」。上轮提到「重试逻辑已接好」。当前有 1 个文件改动，先核对改动和测试结果。");
  expect(localBrief([]).recap_note).toContain("最初的目标还没记录");
});

/**
 * Regression table built from realistic DeepSeek Harness / Codex assistant outputs.
 * Every kept suggestion must pass the contract check; noise must be gone.
 */
const scenarios: { name: string; raw: (string | null)[]; expected: string[] }[] = [
  {
    name: "DeepSeek：会话缓存隔离刚完成，三条合规建议",
    raw: ["按第一档方案接上刷新（precompute.ts 里加 refresh 并补 RPC）",
      "先跑一遍自检和测试（看会话隔离和刷新是否全过）", "顺手把新接口补进文档（context.refresh 和 unwatch）"],
    expected: ["按第一档方案接上刷新，precompute.ts 里加 refresh 并补 RPC",
      "先跑一遍自检和测试，看会话隔离和刷新是否全过", "顺手把新接口补进文档，context.refresh 和 unwatch"],
  },
  {
    name: "DeepSeek：回答腔加空泛套话",
    raw: ["好的，我来跑一遍测试", "当然可以！以下是三条建议", "太好了"],
    expected: ["跑一遍测试"],
  },
  {
    name: "Codex：命令行、绝对路径和驼峰标识符全漏进主句",
    raw: ["跑 bun test test/adapters.test.ts 确认 watchStamp 没回归",
      "改 shell/Sources/PromptTab/RPC.swift 里的字段", "看一下 next_prompts 的过滤规则"],
    expected: ["跑命令确认字段没回归，bun test test/adapters.test.ts、watchStamp",
      "改文件里的字段，shell/Sources/PromptTab/RPC.swift", "看一下字段的过滤规则，next_prompts"],
  },
  {
    name: "Codex：上下文不足，模型正确沉默",
    raw: [],
    expected: [],
  },
  {
    name: "DeepSeek：主句超出旧上限时保留完整请求",
    raw: ["把 precompute 里所有 entry 的空闲回收逻辑统一成一处并在 rpc 层补上 unwatch 的说明"],
    expected: ["把precompute里所有entry的空闲回收逻辑统一成一处并在rpc层补上unwatch的说明"],
  },
  {
    name: "DeepSeek：纯问句寒暄",
    raw: ["要不要继续？", "这样可以吗？", "那接下来呢？"],
    expected: [],
  },
  {
    name: "Codex：纯评价语",
    raw: ["太快了", "谢谢", "厉害"],
    expected: [],
  },
  {
    name: "DeepSeek：三条都合规，顺序保持不变",
    raw: ["先补会话隔离的测试（覆盖两个 sessionKey）", "然后再跑一遍全量测试（确认没有回归）",
      "最后更新文档（写明 refresh 的用法）"],
    expected: ["先补会话隔离的测试，覆盖两个 sessionKey", "然后再跑一遍全量测试，确认没有回归",
      "最后更新文档，写明 refresh 的用法"],
  },
  {
    name: "Codex：工具调用 JSON 残留在建议里",
    raw: ['{"command":"bun test","cwd":"/repo"} 跑测试确认全过'],
    expected: ["跑测试确认全过"],
  },
  {
    name: "DeepSeek：两个路径并列，放到主句后的范围里",
    raw: ["检查 src/precompute.ts 和 src/rpc.ts 的改动", "补上 test/precompute.test.ts 里缺失的用例"],
    expected: ["检查文件的改动，src/precompute.ts、src/rpc.ts", "补上文件里缺失的用例，test/precompute.test.ts"],
  },
  {
    name: "Codex：中英混排，英文建议保留",
    raw: ["Run the tests", "Let me check the diff", "继续"],
    expected: ["Run the tests", "check the diff"],
  },
  {
    name: "DeepSeek：重复建议去重并截到三条",
    raw: ["先跑一遍自检和测试（看定位和快捷键测试是否全过）", "先跑一遍自检和测试（看定位和快捷键测试是否全过）",
      "补一条回归测试（会话切换）", "更新文档（写明 refresh 用法）", "再多一条（多余）"],
    expected: ["先跑一遍自检和测试，看定位和快捷键测试是否全过", "补一条回归测试，会话切换",
      "更新文档，写明 refresh 用法"],
  },
];

test("at least ten realistic DeepSeek/Codex scenarios stay 100% compliant", () => {
  expect(scenarios.length).toBeGreaterThanOrEqual(10);
  let checked = 0;
  const failures: string[] = [];
  for (const scenario of scenarios) {
    const prompts = normalizePrompts(scenario.raw);
    expect({ scenario: scenario.name, prompts }).toEqual({ scenario: scenario.name, prompts: scenario.expected });
    for (const prompt of prompts) {
      checked++;
      const issues = violations(prompt);
      if (issues.length) failures.push(`${scenario.name}: ${prompt} -> ${issues.join("、")}`);
    }
    expect(prompts.length).toBeLessThanOrEqual(promptLimits.prompts);
  }
  expect({ checked, failures }).toEqual({ checked, failures: [] });
  expect(checked).toBeGreaterThanOrEqual(10);
});

test("offline next step survives a task and its comparison split across sentences", () => {
  const thread = {
    id: "codex",
    activeThreadId: "thread-split",
    threadMatch: "exact",
    text: [
      "user: 你调研下看看 freehand 这个 agent 框架对我们项目来说靠谱实用吗？和 PI 比呢？",
      "assistant: Freehand 值得试。以后真要长期接入调度器，我会优先选 Pi。",
      "",
      "如果只试一次，我会拿现成的 NMI 预测核验任务。 给 Freehand 和 Pi 同一个模型、同一份任务和同一套隐藏测试，看谁返工更少。",
    ].join("\n"),
  } as ContextChunk;
  const prompts = localBrief([thread], thread).next_prompts;
  expect(prompts.length).toBeGreaterThanOrEqual(2);
  expect(prompts.some(prompt => prompt.startsWith("跑一轮对比测试") && prompt.includes("NMI"))).toBe(true);
  expect(normalizePrompts(prompts)).toEqual(prompts);
});

test("session status names the topic instead of echoing the request or cutting a word", () => {
  const question = "你调研下看看 freehand 这个 agent 框架对我们项目来说靠谱实用吗？和 PI 比呢？";
  const thread = {
    id: "codex", activeThreadId: "thread-status", threadMatch: "exact",
    text: `user: ${question}\nassistant: Freehand 值得试，以后长期接入时我会优先选 Pi。`,
  } as ContextChunk;
  const answered = localBrief([thread], thread);
  expect(answered.status_line.startsWith("正在聊「")).toBe(true);
  expect(answered.status_line).toBe("正在聊「freehand 和 PI、项目适用性」，上轮已给出答复");
  expect(answered.status_line).toContain("上轮已给出答复");
  expect(answered.status_line).not.toContain("你调研下看看");
  const topic = answered.status_line.match(/「([^」]+)」/u)?.[1] ?? "";
  expect(answered.next_prompts[0]).toContain(topic);
  const drafted = localBrief([{ id: "draft", text: "修复 CSV 导出乱码" } as ContextChunk, thread], thread);
  expect(drafted.status_line).toBe("正在聊「CSV 导出乱码」");
});

test("the first continuation responds directly and does not pad a short request", () => {
  expect(briefInstructions).toContain("只写接在草稿末尾的补充");
  expect(briefInstructions).toContain("首条紧接最新一句");
  expect(briefInstructions).toContain("切换话题后忽略旧任务");
  expect(briefInstructions).toContain("补充正文自然收尾，草稿不计，不设最低字数");
  expect(briefInstructions).toContain("第一条最直接地补完");
  expect(briefInstructions).toContain("第二条围绕同一个目标，换一个");
  expect(briefInstructions).toContain("第三条只在有证据支持另一种请求时给");
  expect(briefInstructions).toContain("草稿「帮我看下表格导出」可补为「，先看看导出的内容");
});

test("continuation parsing strips the repeated draft before cleaning the suffix", () => {
  const draft = "帮我看下导出\n原有筛选要保留";
  const brief = parseBrief({
    status_line: "正在查看导出设置", compact_brief: "保留筛选",
    next_prompts: [
      draft, "帮我看下导出 原有筛选要保留，查一下中文表头的编码",
      "帮我看下导出 原有筛选要保留，查一下中文表头的编码，然后跑测试",
      "。再用空表验证筛选条件",
    ],
  }, value => value, draft);
  expect(brief?.next_prompts).toEqual(["，查一下中文表头的编码", "。再用空表验证筛选条件"]);
  expect(joinDraftContinuation(draft, brief!.next_prompts[0])).toBe(draft + "，查一下中文表头的编码");
  expect(joinDraftContinuation("保留原话  ", "再跑测试")).toBe("保留原话  再跑测试");
  expect(joinDraftContinuation("保留原话", "再跑测试")).toBe("保留原话，再跑测试");
  expect(joinDraftContinuation("保留原话。", "再跑测试")).toBe("保留原话。再跑测试");
});

test("continuations reject a prefix in either order and pairs above 0.8 bigram similarity", () => {
  const first = "查清中文表头乱码出现在哪个环节并写出最小复现";
  const similar = "查清中文表头乱码出现在哪个环节并写出最小复现实例";
  const near = "查清中文表头乱码出现在哪个环节并写出最小复现案";
  const distinct = "修完后对照空表和带筛选条件的表";
  expect(characterBigramSimilarity(similar, near)).toBeGreaterThan(0.8);
  expect(distinctContinuations([similar, first + "！", near, distinct])).toEqual([similar, distinct]);
  expect(distinctContinuations([first, "，" + similar])).toEqual([first]);
  expect(distinctContinuations([first, first])).toEqual([first]);
});

test("a completely filtered result recovers a usable raw request at a punctuation boundary", () => {
  // The strict filter rejects an overlong mixed-language main clause without a word boundary.
  const request = "Check CSV " + "测".repeat(promptLimits.main + 1);
  const overlong = `${request}；${"再检查编码".repeat(50)}`;
  const values = ["继续", overlong, "以下是三条建议"];
  expect(normalizePrompts(values)).toEqual([]);
  const brief = parseBrief({ status_line: "检查表格导出", compact_brief: "核对编码", next_prompts: values }, value => value);
  expect(brief?.next_prompts).toEqual([request]);
});

test("salvages a clipped request from answer-tone output only if the strict pass is empty", () => {
  const raw = "我已经核对导出编码" + "字".repeat(100);
  const payload = { status_line: "检查表格导出", compact_brief: "核对编码", next_prompts: [raw, " ", null] };
  expect(normalizePrompts(payload.next_prompts)).toEqual([]);
  expect(parseBrief(payload, value => value)?.next_prompts).toEqual([raw.slice(3, 3 + promptLimits.total)]);
  expect(parseBrief({ ...payload, next_prompts: [" ", null, "谢谢"] }, value => value)?.next_prompts).toEqual([]);
});

test("verification sanitizes button choices", () => {
  expect(parseVerification({ type: "verification", question: "先做哪一步？\n", options: ["定位原因", "定位原因", " ", "核对编码"] }, x => x))
    .toEqual({ type: "verification", question: "先做哪一步？", options: ["定位原因", "核对编码"] });
  expect(parseVerification({ type: "verification", question: "先做哪一步？", options: ["定位原因"] }, x => x)).toBeUndefined();
});

test("cleaned coding suggestions keep identifiers, validation commands and the complete deliverable", () => {
  const prompt = "核对 src/brief.ts 的 cleanModelPrompts() 如何处理多行草稿，补一组含中文和空行的样例，运行 bun test --no-env-file 后列出改动文件及逐项结果";
  const payload = { status_line: "正在核对建议清洗", compact_brief: "验证清洗", next_prompts: [prompt, "谢谢"] };
  expect(parseModelBrief(payload, x => x, undefined, { preserveTechnical: true })?.body.next_prompts).toEqual([prompt]);
});

test.each([
  ["表格已导出。", "把刚才的表格给我看看"],
  ["报告已经生成。", "把刚才的报告给我看看"],
  ["构建失败。", "先定位刚才失败的原因"],
  ["回归测试没通过。", "先定位刚才失败的原因"],
])("local first suggestion acknowledges the last result: %s", (reply, expected) => {
  const thread = chunk("codex", `user: 帮我检查项目\nassistant: ${reply}`);
  expect(localBrief([thread], thread).next_prompts[0]).toStartWith(expected);
  const changed = chunk("codex", thread.text + "\nuser: 帮我整理会议记录");
  expect(localBrief([changed], changed).next_prompts[0]).not.toContain(expected);
});

test("partial requests connect without a stray comma and do not invent a failure", () => {
  for (const draft of ["检查表格是否", "这次为什么", "请告诉我怎么"]) {
    const [suffix] = localBrief([chunk("draft", draft)]).next_prompts;
    expect(joinDraftContinuation(draft, suffix)).not.toStartWith(draft + "，");
  }
  for (const reply of ["测试结果 0 项失败。", "构建失败已解决。", "表格已导出？"]) {
    const thread = chunk("codex", "user: 帮我检查项目\nassistant: " + reply);
    expect(localBrief([thread], thread).next_prompts[0]).not.toMatch(/刚才失败|刚才的表格/u);
  }
});

test("changing the subject keeps the new task instead of the transition phrase", () => {
  for (const [request, topic] of [["换个话题，整理会议记录", "会议记录"], ["帮我准备周报", "周报"], ["核对退款流程", "退款"]]) {
    const thread = chunk("codex", `user: 生成报告\nassistant: 报告已生成。\nuser: ${request}`);
    const [first] = localBrief([thread], thread).next_prompts;
    expect(first).toContain(topic);
    expect(first).not.toMatch(/报告|换个话题/u);
  }
});
