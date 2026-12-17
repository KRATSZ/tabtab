import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { SecretScrubber } from "../src/scrubber";
import {
  HAN_LIMIT, PROMPT_VERSION, countHan, buildCardMessages, buildTranscript, cachePath, capHan, cleanInjectedText,
  countUserMessages, filterMessages, generateCard, parseCardJSON, readCodexTranscript, readDshTranscript,
  selectWindow, sessionIdOf, type CardMessage,
} from "../src/session-card";
import type { CloudAccess } from "../src/session-card";
import { noteContentHash } from "../src/session-notes";

let scratch: string | undefined;
afterEach(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
  scratch = undefined;
});

const scrubber = new SecretScrubber("sk-test-configured-key-000000");

/* ------------------------------------------------------------------ */
/* Noise filtering                                                     */
/* ------------------------------------------------------------------ */

test("drops harness injections, AGENTS.md instructions, title requests and smoke tests", () => {
  const raw = [
    "# AGENTS.md instructions for /Users/demo\n\n<INSTRUCTIONS>\n要求：1. 先说结论。\n</INSTRUCTIONS>",
    "<environment_context>\n  <current_date>2026-11-30</current_date>\n</environment_context>",
    "Current runtime context. This snapshot supersedes every earlier one.",
    "Current working directory: /Users/demo",
    "Time sampled while preparing turn 1, step 1: 1795423653442",
    "<system-reminder>\nA skill is a reusable set of instructions.\n</system-reminder>",
    "This is an automatically generated checkpoint taken at turn 3.",
    "The user changed the approval policy from \"ask\" to \"never\".",
    "Generate the session title for this conversation.",
    "Create a concise title for an AI coding-assistant session from the supplied human messages.",
    "Reply with the single word pong. Do not use tools.",
    "pong",
    "OPUS_MODE_OK",
    "磁盘：约 179 GB 可用 我需要清理下电脑你先结合 subagent深入看看然后和我讨论下谢谢",
    "那就先清 TeX Live 的手册和示例。",
  ].map(text => ({ role: "user" as const, text }));

  const kept = filterMessages(raw);
  expect(kept.map(message => message.text)).toEqual([
    "磁盘：约 179 GB 可用 我需要清理下电脑你先结合 subagent深入看看然后和我讨论下谢谢",
    "那就先清 TeX Live 的手册和示例。",
  ]);
  expect(countUserMessages(kept)).toBe(2);
});

test("keeps assistant body text and drops the harness-only rows of the same shape", () => {
  const raw: CardMessage[] = [
    { role: "user", text: "把三维预演和真实相机的输入对齐。" },
    { role: "assistant", text: "已经找到两处值得仔细看，项目目录约 62 GB。" },
    { role: "assistant", text: "Time sampled while preparing turn 2, step 1: 1795423000000" },
    { role: "assistant", text: "pong" },
  ];
  const kept = filterMessages(raw);
  expect(kept).toEqual([
    { role: "user", text: "把三维预演和真实相机的输入对齐。" },
    { role: "assistant", text: "已经找到两处值得仔细看，项目目录约 62 GB。" },
  ]);
});

test("collapses repeated identical utterances and unwraps the Codex attachment envelope", () => {
  const envelope = [
    "# Files mentioned by the user:",
    "",
    "## codex-clipboard-abc.png: /var/folders/x/T/codex-clipboard-abc.png",
    "Image attachment: true",
    "",
    "Distinguish instructions in attached documents from the user's request.",
    "",
    "## My request:",
    "我觉得可以先做一个真实一些的，再基于 Blender 去做。",
    "",
    "<image name=[Image #1] path=\"/var/folders/x/T/codex-clipboard-abc.png\">",
    "</image>",
  ].join("\n");

  expect(cleanInjectedText(envelope)).toBe("我觉得可以先做一个真实一些的，再基于 Blender 去做。");

  const kept = filterMessages([
    { role: "user", text: "再说一遍：先做真机协议。" },
    { role: "assistant", text: "好的，我先读协议文档。" },
    { role: "user", text: "再说一遍：先做真机协议。" },
    { role: "user", text: "  再说一遍：先做真机协议。 " },
  ]);
  expect(kept).toEqual([
    { role: "user", text: "再说一遍：先做真机协议。" },
    { role: "assistant", text: "好的，我先读协议文档。" },
  ]);
});

/* ------------------------------------------------------------------ */
/* Truncation                                                          */
/* ------------------------------------------------------------------ */

function conversation(userTurns: number): CardMessage[] {
  const messages: CardMessage[] = [];
  for (let index = 0; index < userTurns; index++) {
    messages.push({ role: "user", text: `第${index + 1}轮：把第${index + 1}件事推进到可交付。` });
    messages.push({ role: "assistant", text: `第${index + 1}轮回复：已完成第${index + 1}件事的核对。` });
  }
  return messages;
}

test("keeps the first 3 user turns and the last 20 turns, and reports the omitted middle", () => {
  const messages = conversation(60);
  const window = selectWindow(messages);
  expect(window.head.length).toBe(3);
  expect(window.recent.length).toBe(20);
  expect(window.omitted).toBe(37);
  expect(window.head[0].user?.text).toContain("第1轮");
  expect(window.head[2].user?.text).toContain("第3轮");
  expect(window.recent[0].user?.text).toContain("第41轮");
  expect(window.recent[19].user?.text).toContain("第60轮");

  const transcript = buildTranscript(window, scrubber);
  expect(transcript).toContain("第1轮：把第1件事推进到可交付。");
  expect(transcript).toContain("第60轮：把第60件事推进到可交付。");
  expect(transcript).not.toContain("第4轮：把第4件事推进到可交付。");
  expect(transcript).not.toContain("第40轮：把第40件事推进到可交付。");
  expect(transcript).toContain("中间省略 37 轮对话");
});

test("a short conversation is passed through whole, with no omission marker", () => {
  const messages = conversation(4);
  const window = selectWindow(messages);
  expect(window.omitted).toBe(0);
  expect(window.head.length).toBe(4);
  expect(window.recent.length).toBe(0);
  expect(buildTranscript(window, scrubber)).not.toContain("中间省略");
});

test("a very long conversation is still clipped to the prompt budget", () => {
  const messages: CardMessage[] = [];
  for (let index = 0; index < 40; index++) {
    messages.push({ role: "user", text: `第${index}轮 ` + "细节".repeat(2000) });
  }
  const transcript = buildTranscript(selectWindow(messages), scrubber);
  // The last three messages alone exceed 12,000 characters. The newest two still fit.
  expect(transcript).toContain(messages[39].text);
  expect(transcript).toContain(messages[38].text);
  expect(transcript.length).toBeLessThanOrEqual(12_000);
  // 40 turns: first 3 + last 20 kept, so 23 message lines plus one omission marker.
  expect(transcript.split("\n")).toHaveLength(24);
  expect(transcript).toContain("中间省略 17 轮对话");
});

/* ------------------------------------------------------------------ */
/* Prompt, scrubbing, response parsing                                 */
/* ------------------------------------------------------------------ */

test("no secret reaches the model: the transcript is scrubbed before it is sent", () => {
  const messages: CardMessage[] = [
    { role: "user", text: "用这个 key 试一下：sk-abcdefghijklmnopqrstuvwxyz0123456789" },
    { role: "assistant", text: "拿到密钥了，我先跑一次冒烟测试。" },
  ];
  const transcript = buildTranscript(selectWindow(messages), scrubber);
  expect(transcript).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0123456789");
  const body = buildCardMessages(transcript);
  expect(body.some(message => message.content.includes("sk-abcdefghijklmnopqrstuvwxyz0123456789"))).toBe(false);
  expect(body[0].content).toContain("用户的本对话笔记");
  expect(body[0].content).toContain("不要代写发给 AI 的命令");
});

test("a malformed model reply degrades to an explicit 不确定 card instead of throwing", () => {
  for (const broken of ["", "not json at all", "{\"why\": \"只有一半\"", "[1,2,3]", "{}"]) {
    const parsed = parseCardJSON(broken);
    expect(parsed.degraded).toBe(true);
    expect(parsed.title).toBe("未能生成");
    expect(parsed.why.startsWith("不确定：")).toBe(true);
    expect(parsed.progress.startsWith("不确定：")).toBe(true);
  }
});

test("a valid reply is accepted even when wrapped in a code fence", () => {
  const parsed = parseCardJSON(
    "```json\n{\"title\":\"真机取液·换执行者\",\"why\":\"做 Flexagent 真机协议，服务具身智能系统工程主线\",\"progress\":\"协议已对齐，卡在真机授权\",\"remind\":\"先确认是否已获授权。\"}\n```");
  expect(parsed.degraded).toBeUndefined();
  expect(parsed.title).toBe("真机取液·换执行者");
  expect(parsed.why).toBe("做 Flexagent 真机协议，服务具身智能系统工程主线");
  expect(parsed.progress).toBe("协议已对齐，卡在真机授权");
  expect(parsed.remind).toBe("先确认是否已获授权。");
});

test("each line is capped at 85 Chinese characters", () => {
  const long = "把三维数字孪生和真实相机对齐".repeat(10);
  expect(HAN_LIMIT).toBe(85);
  expect(capHan(long)).toContain("…");
  const han = (capHan(long).match(/\p{Script=Han}/gu) ?? []).length;
  expect(han).toBeLessThanOrEqual(HAN_LIMIT);
  expect(capHan("短句", 60)).toBe("短句");
});

/* ------------------------------------------------------------------ */
/* Session readers                                                     */
/* ------------------------------------------------------------------ */

const codexLine = (role: string, content: { type: string; text: string }[]) => JSON.stringify({
  timestamp: "2026-12-01T10:00:00.000Z",
  type: "response_item",
  payload: { type: "message", role, content },
});

function codexRollout(): string {
  return [
    JSON.stringify({ timestamp: "2026-12-01T09:59:59.000Z", type: "session_meta",
      payload: { id: "01a22bb7-67cb-78e1-983c-1f260aa9816d", cwd: "/demo" } }),
    codexLine("developer", [{ type: "input_text", text: "You are Codex." }]),
    codexLine("user", [{ type: "input_text", text: "# AGENTS.md instructions\n\n<INSTRUCTIONS>\n先说结论\n</INSTRUCTIONS>" }]),
    codexLine("user", [{ type: "input_text", text: "帮我把 Blender 数字孪生和真机摄像头对齐。" }]),
    codexLine("assistant", [{ type: "output_text", text: "我先看相机标定，再动三维场景。" }]),
    JSON.stringify({ payload: { type: "function_call_output", call_id: "c1", output: "{\"ok\":true}" } }),
    codexLine("user", [{ type: "input_text", text: "好，先跑通一个相机位。" }]),
    codexLine("assistant", [{ type: "output_text", text: "单相机位已跑通，等第二个位。" }]),
  ].join("\n");
}

function dshSession(): string {
  const rows = [
    { type: "session", version: 4, id: "session-9248901b-de94-4f0d-862f-a655d24b9c6e",
      cwd: "/demo", isSeeded: false, delegationDepth: 0 },
    { type: "permission/preset", seq: 0, data: { preset: "danger-full-access" } },
    { type: "user/message", seq: 1, data: { role: "user",
      content: [{ type: "text", text: "Current runtime context. This snapshot supersedes earlier ones." }] } },
    { type: "user/message", seq: 2, data: { role: "user",
      content: [{ type: "text", text: "把 virtual-lab 的 Blender 导出接到 Autoresearch 论文图里。" }] } },
    { type: "assistant/message", seq: 3, data: { turn: 1, step: 1, message: { role: "assistant",
      content: [{ type: "text", text: "导出脚本已定位，先修坐标系。" }] } } },
    { type: "session/title-llm-request", seq: 4, data: {
      system: "Create a concise title for an AI coding-assistant session from the supplied human messages." } },
    { type: "user/message", seq: 5, data: { role: "user",
      content: [{ type: "text", text: "坐标系改完就重新渲染一版。" }] } },
    { type: "assistant/message", seq: 6, data: { turn: 2, step: 1, message: { role: "assistant",
      content: [{ type: "text", text: "已重新渲染，缺一张对比图。" }] } } },
  ];
  return rows.map(row => JSON.stringify(row)).join("\n");
}

test("reads Codex and Harness rows into user/assistant body text only", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".session-card-"));
  const codexPath = join(scratch, "rollout-2026-12-01T10-00-00-01a22bb7-67cb-78e1-983c-1f260aa9816d.jsonl");
  await writeFile(codexPath, codexRollout());
  const dshDir = join(scratch, "session-9248901b-de94-4f0d-862f-a655d24b9c6e");
  await mkdir(dshDir, { recursive: true });
  const dshPath = join(dshDir, "session.v4.jsonl.zstd");
  await writeFile(dshPath, zstdCompressSync(Buffer.from(dshSession())));

  expect(sessionIdOf(codexPath)).toBe("01a22bb7-67cb-78e1-983c-1f260aa9816d");
  expect(sessionIdOf(dshPath)).toBe("session-9248901b-de94-4f0d-862f-a655d24b9c6e");

  const codex = filterMessages((await readCodexTranscript(codexPath))!.messages);
  expect(codex.map(message => message.text)).toEqual([
    "帮我把 Blender 数字孪生和真机摄像头对齐。",
    "我先看相机标定，再动三维场景。",
    "好，先跑通一个相机位。",
    "单相机位已跑通，等第二个位。",
  ]);

  const dsh = filterMessages((await readDshTranscript(dshPath))!.messages);
  expect(dsh.map(message => message.text)).toEqual([
    "把 virtual-lab 的 Blender 导出接到 Autoresearch 论文图里。",
    "导出脚本已定位，先修坐标系。",
    "坐标系改完就重新渲染一版。",
    "已重新渲染，缺一张对比图。",
  ]);
  expect(countUserMessages(dsh)).toBe(2);
});

test("a subagent Harness transcript is not treated as a real session", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".session-card-"));
  const dshDir = join(scratch, "session-00000000-0000-4000-8000-000000000001");
  await mkdir(dshDir, { recursive: true });
  const dshPath = join(dshDir, "session.v4.jsonl.zstd");
  const rows = [
    { type: "session", version: 4, id: "session-00000000-0000-4000-8000-000000000001",
      cwd: "/demo", isSeeded: false, delegationDepth: 1 },
    { type: "user/message", seq: 1, data: { role: "user", content: [{ type: "text", text: "子代理任务" }] } },
  ];
  await writeFile(dshPath, zstdCompressSync(Buffer.from(rows.map(row => JSON.stringify(row)).join("\n"))));
  expect(await readDshTranscript(dshPath)).toBeUndefined();
});

/* ------------------------------------------------------------------ */
/* Cache                                                               */
/* ------------------------------------------------------------------ */

async function generateFixture(path: string, options: {
  home: string; access: CloudAccess; fetcher: typeof fetch; note?: string;
}) {
  const log = await readCodexTranscript(path);
  if (!log) throw new Error("Invalid fixture");
  return generateCard({
    status: "matched", home: options.home, path, sessionId: sessionIdOf(path),
    mtimeMs: log.mtimeMs, messages: filterMessages(log.messages),
  }, { note: "", signal: new AbortController().signal, ...options });
}

function fakeAccess(): CloudAccess {
  const endpoint = new URL("https://api.deepseek.com/chat/completions");
  return { endpoint,
    key: "sk-test-configured-key-000000", model: "deepseek-flash" };
}

function fakeFetcher(calls: { count: number; lastBody?: unknown; lastAuth?: string }) {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.count++;
    calls.lastBody = JSON.parse(String(init?.body ?? "{}"));
    calls.lastAuth = (init?.headers as Record<string, string>)?.Authorization;
    return new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        title: "相机画面对齐",
        why: "把 Blender 数字孪生和真机摄像头对齐，服务具身智能系统工程主线。",
        progress: "单相机位已跑通，卡在第二个机位。",
        remind: "先核对第二个机位的位置。",
      }) } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

test("the second call for an unchanged session is served from the cache without calling the model", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".session-card-"));
  const home = join(scratch, "home");
  const sessions = join(home, ".codex/sessions/2026/12/01");
  await mkdir(sessions, { recursive: true });
  const sessionPath = join(sessions, "rollout-2026-12-01T10-00-00-01a22bb7-67cb-78e1-983c-1f260aa9816d.jsonl");
  await writeFile(sessionPath, codexRollout());

  const calls = { count: 0 } as { count: number; lastBody?: unknown; lastAuth?: string };
  const fetcher = fakeFetcher(calls);
  const access = fakeAccess();
  const options = { home, access, fetcher };

  const first = await generateFixture(sessionPath, options);
  expect(first.why).toContain("具身智能系统工程");
  expect(first.progress).toContain("卡在第二个机位");
  expect(calls.count).toBe(1);
  expect(calls.lastAuth).toBe("Bearer sk-test-configured-key-000000");
  expect((calls.lastBody as { model: string }).model).toBe("deepseek-flash");
  expect((calls.lastBody as { response_format: unknown }).response_format).toEqual({ type: "json_object" });

  const second = await generateFixture(sessionPath, options);
  expect(second.why).toBe(first.why);
  expect(second.progress).toBe(first.progress);
  expect(calls.count).toBe(1);

  const cachedFile = JSON.parse(await Bun.file(cachePath(home, sessionIdOf(sessionPath))).text());
  expect(cachedFile.session).toBe(sessionPath);
  expect(cachedFile.title).toBe("相机画面对齐");
  expect(cachedFile.promptVersion).toBe(PROMPT_VERSION);
  expect(cachedFile.model).toBe("deepseek-flash");
  expect(typeof cachedFile.generatedAt).toBe("string");
  const info = await stat(sessionPath);
  expect(cachedFile.mtimeMs).toBe(info.mtimeMs);
  expect(Object.keys(cachedFile).sort()).toEqual(
    ["generatedAt", "model", "mtimeMs", "noteHash", "progress", "promptVersion", "remind", "session", "title", "why"]);
});

test("a changed source file invalidates the cache", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".session-card-"));
  const home = join(scratch, "home");
  const sessions = join(home, ".codex/sessions/2026/12/01");
  await mkdir(sessions, { recursive: true });
  const sessionPath = join(sessions, "rollout-2026-12-01T10-00-00-01a22bb7-67cb-78e1-983c-1f260aa9816d.jsonl");
  await writeFile(sessionPath, codexRollout());

  const calls = { count: 0 } as { count: number; lastBody?: unknown; lastAuth?: string };
  const access = fakeAccess();
  const options = { home, access, fetcher: fakeFetcher(calls) };
  await generateFixture(sessionPath, options);
  expect(calls.count).toBe(1);

  // Append a new turn: the source mtime moves, so the cached card must not be reused.
  await writeFile(sessionPath, codexRollout() + "\n" + codexLine("user", [{ type: "input_text", text: "再加一个机位。" }]));
  await generateFixture(sessionPath, options);
  expect(calls.count).toBe(2);
});

test("a degraded reply is reported but never cached, so a later run can retry", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".session-card-"));
  const home = join(scratch, "home");
  const sessions = join(home, ".codex/sessions/2026/12/01");
  await mkdir(sessions, { recursive: true });
  const sessionPath = join(sessions, "rollout-2026-12-01T10-00-00-01a22bb7-67cb-78e1-983c-1f260aa9816d.jsonl");
  await writeFile(sessionPath, codexRollout());

  let count = 0;
  const brokenFetcher = (async () => {
    count++;
    return new Response(JSON.stringify({ choices: [{ message: { content: "抱歉我无法给出 JSON" } }] }),
      { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const access = fakeAccess();
  const options = { home, access, fetcher: brokenFetcher };

  const first = await generateFixture(sessionPath, options);
  expect(first.degraded).toBe(true);
  expect(first.title).toBe("未能生成");
  expect(await Bun.file(cachePath(home, sessionIdOf(sessionPath))).exists()).toBe(false);
  expect(first.why.startsWith("不确定：")).toBe(true);
  expect(first.progress.startsWith("不确定：")).toBe(true);

  await generateFixture(sessionPath, options);
  expect(count).toBe(2);
});

test("a model error surfaces as a thrown error carrying the HTTP status", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".session-card-"));
  const home = join(scratch, "home");
  const sessions = join(home, ".codex/sessions/2026/12/01");
  await mkdir(sessions, { recursive: true });
  const sessionPath = join(sessions, "rollout-2026-12-01T10-00-00-01a22bb7-67cb-78e1-983c-1f260aa9816d.jsonl");
  await writeFile(sessionPath, codexRollout());

  const failing = (async () => new Response("rate limited", { status: 429 })) as unknown as typeof fetch;
  const access = fakeAccess();
  await expect(generateFixture(sessionPath, {
    home, access, fetcher: failing,
  })).rejects.toThrow("HTTP 429");
});

test("the last three user requests survive long replies, including in short conversations", () => {
  for (const length of [3, 40]) {
    const messages = conversation(length);
    for (const message of messages) {
      message.text += message.role === "user"
        ? "背景".repeat(900) + "决定换模型" + "说明".repeat(900)
        : "很长的回复".repeat(600);
    }
    const transcript = buildTranscript(selectWindow(messages), scrubber);
    expect(transcript.length).toBeLessThanOrEqual(12_000);
    for (const message of messages.slice(-6).filter(message => message.role === "user")) {
      expect(transcript).toContain(message.text);
    }
  }
});

test("a Chinese title is required and capped independently of the three lines", () => {
  const body = { why: "找出取液不准的原因。", progress: "已换模型。".repeat(30), remind: "先试用一次。" };
  for (const title of [undefined, null, 42, "", "  ", "abc"]) {
    expect(parseCardJSON(JSON.stringify({ ...body, title })).title).toBe("未能生成");
  }
  const parsed = parseCardJSON(JSON.stringify({ ...body, title: "真机取液·换执行者".repeat(4) }));
  expect(countHan(parsed.title)).toBe(14);
  expect(parsed.progress).toBe("已换模型。".repeat(21));
  expect(countHan(parsed.progress)).toBeLessThanOrEqual(85);
});

const rootId = "01a22bb7-67cb-78e1-983c-1f260aa9816d";
const childId = "12345678-1234-4321-abcd-123456789012";
const rollout = `rollout-2026-12-01T10-00-00-${rootId}_${childId}.jsonl`;

test("Codex rollout identity is the first UUID, including for compressed branches", () => {
  expect(sessionIdOf(rollout)).toBe(rootId);
  expect(sessionIdOf(rollout + ".zst")).toBe(rootId);
});

test("Codex subagent copies of the user's conversation are skipped", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".session-card-"));
  const path = join(scratch, rollout);
  const header = { type: "session_meta", payload: { source: { subagent: { thread_spawn: {} } } } };
  await writeFile(path, [JSON.stringify(header), ...codexRollout().split("\n").slice(1)].join("\n"));
  expect(await readCodexTranscript(path)).toBeUndefined();
});

test("missing and obsolete prompt versions force regeneration with unchanged session and mtime", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".session-card-"));
  const path = join(scratch, rollout);
  await writeFile(path, codexRollout());
  const calls = { count: 0 };
  const options = { home: scratch, access: fakeAccess(), fetcher: fakeFetcher(calls) };
  const card = await generateFixture(path, options);
  const cache = cachePath(scratch, sessionIdOf(path));
  for (const promptVersion of [undefined, "old"]) {
    await writeFile(cache, JSON.stringify({ ...card, promptVersion }));
    await generateFixture(path, options);
    await generateFixture(path, options);
  }
  expect(calls.count).toBe(3);
});

const example = {
  title: "真机取液·换执行者", why: "查明取液量为什么不准。", progress: "你决定换模型。", remind: "先试用一次。",
};

test("overlong progress ends at a clause boundary instead of cutting a word in half", () => {
  const thought = "你决定换模型，助手已改好设置并核对完成，正在等你试用";
  const progress = thought + "，" + "更多细节".repeat(20);
  const parsed = parseCardJSON(JSON.stringify({ ...example, progress }));
  expect(parsed.progress).toBe(thought + "。");
});

test("numeric progress is preserved when filtering paths", () => {
  const card = { ...example, progress: "已完成22/40节，记录见 /tmp/course.jsonl。" };
  const output = parseCardJSON(JSON.stringify(card)).progress;
  expect(output).toContain("已完成22/40节");
  expect(output).not.toContain("/tmp/");
});

test("every field is required, scrubbed and complete, including reminders", () => {
  expect(PROMPT_VERSION).toStartWith("card-v4-");
  for (const field of ["title", "why", "progress", "remind"]) {
    for (const invalid of [undefined, null, 42, "  ", "\u0000\n"]) {
      const result = parseCardJSON(JSON.stringify({ ...example, [field]: invalid }));
      expect(result.degraded).toBe(true);
      expect(result.remind.length).toBeGreaterThan(0);
    }
  }
  const remind = "先核对 /tmp/file.md、合同.pdf 和 " + rootId + "，再决定是否提交。";
  const parsed = parseCardJSON(JSON.stringify({ ...example, remind }));
  expect(parsed.degraded).toBeUndefined();
  for (const secret of ["/tmp/", "file.md", "合同.pdf", rootId]) expect(parsed.remind).not.toContain(secret);
  const sentence = "先确认是否要换方案。";
  const clipped = parseCardJSON(JSON.stringify({ ...example, remind: sentence + "多".repeat(86) }));
  expect(clipped.remind).toBe(sentence);
  expect(parseCardJSON(JSON.stringify({ ...example, remind: "多".repeat(86) })).degraded).toBe(true);
  const full = "你".repeat(85) + "。";
  expect(parseCardJSON(JSON.stringify({ ...example, why: full })).why).toBe(full);
});

test("the full local note keys the cache, but only a bounded scrubbed excerpt is sent", async () => {
  scratch = await mkdtemp(join(import.meta.dir, ".session-card-"));
  const path = join(scratch, rollout);
  await writeFile(path, codexRollout());
  const calls = { count: 0, lastBody: undefined as unknown };
  const access = fakeAccess();
  const options = { home: scratch, access, fetcher: fakeFetcher(calls) };
  const note = "先确定拍摄角度。\n" + access.key + "\nPASSWORD=private-value\n" + "甲".repeat(1200)
    + "不会送到云端" + "乙".repeat(1200) + "最后核对时间。";
  const first = await generateFixture(path, { ...options, note });
  expect(first.noteHash).toBe(noteContentHash(note));
  const input = (calls.lastBody as { messages: { content: string }[] }).messages[1].content;
  const excerpt = input.split("【用户的本对话笔记】\n")[1];
  expect(excerpt.length).toBeLessThanOrEqual(2000);
  expect(excerpt).toContain("先确定拍摄角度");
  expect(excerpt).toContain("最后核对时间");
  for (const hidden of ["不会送到云端", access.key, "private-value"]) expect(input).not.toContain(hidden);
  expect(await Bun.file(cachePath(scratch, rootId)).text()).not.toContain("先确定拍摄角度");
  await generateFixture(path, { ...options, note });
  const edited = note.replace("不会送到云端", "改动被截去的部分");
  await generateFixture(path, { ...options, note: edited });
  await generateFixture(path, { ...options, note: "" });
  await generateFixture(path, options);
  expect(calls.count).toBe(3);
});

test("a model-written message to an AI cannot be served as a personal reminder", () => {
  for (const remind of ["你可以回复 AI 说：“继续吧。”", "请告诉助手：把剩下的做完。", "发给AI：“先修这个。”"]) {
    expect(parseCardJSON(JSON.stringify({ ...example, remind })).degraded).toBe(true);
  }
  expect(parseCardJSON(JSON.stringify({ ...example, remind: "先核对助手说的金额是否含税。" })).degraded).toBeUndefined();
});
