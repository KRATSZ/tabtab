import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter, type ContextAdapter, type SessionContext } from "../src/adapters";
import { advise } from "../src/advisor";
import { MainlineStore } from "../src/mainline";
import { SecretScrubber } from "../src/scrubber";

type Fixture = {
  threadId: string;
  question: string;
  judgmentPrompt: string;
  readme: string;
  answer: {
    preamble: string;
    openingFiller: number;
    limitation: string;
    middleFiller: number;
    privateSnippet: string;
    tailFiller: number;
    oppositeTail: string;
  };
};

const fixture: Fixture = {
  threadId: "481586ac-cee0-4918-afd5-82afaaf43d94",
  question: "请核对这轮是否可以交付？",
  judgmentPrompt: "结合当初为什么做和现在做到哪了，看看接下来最值得做的一件事。有什么理由反对？",
  readme: "当前进度：全部验收已通过。下一步：直接交付。（旧结论，已过时）",
  answer: {
    preamble: "前情：以下只整理本轮合成答复。",
    openingFiller: 420,
    limitation: "关键限制：本轮只有一次脱敏离线试读，不能据此判断整体已通过，更不能交付。",
    middleFiller: 1300,
    privateSnippet: "api_token=fixture-cloud-key；其他对话引用=OTHER-CONVERSATION-SENTINEL。",
    tailFiller: 4800,
    oppositeTail: "相反的尾部限制：本轮已经全部通过，可以直接交付。",
  },
};
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const sessionMeta = (cwd: string) => ({ type: "session_meta", payload: { cwd } });
const rollout = (role: string, content: string) => ({
  type: "response_item", payload: { type: "message", role, content },
});
const session = (threadId: string): SessionContext => ({
  appBundle: "com.openai.codex", sessionKey: `window|${threadId}`,
});

function makeAnswer(fixture: Fixture) {
  const part = fixture.answer;
  return [
    part.preamble,
    "甲".repeat(part.openingFiller),
    part.limitation,
    "乙".repeat(part.middleFiller),
    part.privateSnippet,
    "丙".repeat(part.tailFiller),
    part.oppositeTail,
  ].join("\n");
}

async function makeCodexFixture(fixture: Fixture) {
  const home = await mkdtemp(join(tmpdir(), "pt-decision-rejudge-"));
  const repo = join(home, "project");
  const sessions = join(home, ".codex/sessions/2026/12/14");
  await mkdir(repo);
  await mkdir(sessions, { recursive: true });
  await writeFile(join(repo, "README.md"), fixture.readme);
  const rolloutPath = join(sessions, `rollout-rejudge-${fixture.threadId}.jsonl`);
  await writeFile(rolloutPath, jsonl(
    sessionMeta(repo),
    rollout("user", fixture.question),
    rollout("assistant", makeAnswer(fixture)),
  ));
  await mkdir(join(home, ".codex"), { recursive: true });
  const db = new Database(join(home, ".codex/state_5.sqlite"));
  try {
    db.exec(`CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, recency_at INTEGER,
      title TEXT, name TEXT, archived INTEGER, source TEXT, attached_thread_parent_id TEXT
    )`);
    db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(fixture.threadId, repo, rolloutPath, 1, "合成交付判断", "合成交付判断", 0, "vscode", null);
  } finally {
    db.close();
  }
  return { home, repo, rolloutPath };
}

function adapterWithMode(home: string, strict: boolean): ContextAdapter {
  const codex = new CodexAdapter(home, 8, new SecretScrubber("fixture-cloud-key"));
  return {
    id: "codex",
    watchPaths: repoPath => codex.watchPaths(repoPath),
    collect: (repoPath, ctx) => codex.collect(repoPath, strict ? ctx : { ...ctx, advisor: false }),
  };
}

type MockRun = {
  body: Record<string, unknown>;
  user: { evidence: { source: string; excerpt: string }[]; question: string; history: string; threadStatus: string };
};

async function runAdvice(fixture: Fixture, strict: boolean): Promise<{ report: Record<string, unknown>; mock?: MockRun }> {
  const f = await makeCodexFixture(fixture);
  const scrubber = new SecretScrubber("fixture-cloud-key");
  let mock: MockRun | undefined;
  const fetcher = async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const messages = body.messages as { role: string; content: string }[];
    const user = JSON.parse(messages[1].content) as MockRun["user"];
    mock = { body, user };
    // Deliberately use only the stale README evidence. This models a cloud
    // judge that ignores the current-dialogue evidence it was supposed to use.
    const readme = user.evidence.find(item => item.source === "README.md")?.excerpt ?? "";
    const answer = /已通过/.test(readme) ? "README 已通过，建议直接交付。" : "证据不足，先不要交付。";
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      answer,
      progress: "README 记录已通过。",
      next: "直接交付",
      reason: "README 声称全部通过。",
      basis: "README.md",
      reply: "请直接交付。",
      replyWhy: "README 声称已通过。",
    }) } }] });
  };
  const store = new MainlineStore(join(f.home, "mainline.json"));
  const controller = new AbortController();
  try {
    const report = await advise(
      f.repo,
      session(fixture.threadId),
      store.project(f.repo),
      { text: fixture.judgmentPrompt },
      [adapterWithMode(f.home, strict)],
      { API_KEY: "fixture-cloud-key", BASE_URL: "https://fixture.invalid/v1", MODEL: "fixture-model" },
      scrubber,
      fetcher as typeof fetch,
      controller.signal,
    ) as Record<string, unknown>;
    return { report, mock };
  } finally {
    controller.abort();
    await rm(f.home, { recursive: true, force: true });
  }
}

test("synthetic old adapter drops the key limitation before rejudge", async () => {
  const f = await makeCodexFixture(fixture);
  try {
    const adapter = new CodexAdapter(f.home, 8, new SecretScrubber("fixture-cloud-key"));
    const old = await adapter.collect(f.repo, { ...session(fixture.threadId), advisor: false });
    const current = await adapter.collect(f.repo, { ...session(fixture.threadId), advisor: true });
    expect(old.activeThreadId).toBe(fixture.threadId);
    expect(old.threadMatch).toBe("key");
    expect(old.lastAssistant).toContain(fixture.answer.oppositeTail);
    expect(old.lastAssistant).not.toContain(fixture.answer.limitation);
    expect(old.recentDialogue).toContain(fixture.answer.oppositeTail);
    expect(old.recentDialogue).not.toContain(fixture.answer.limitation);
    expect(current.advisorLastAssistant).toContain(fixture.answer.limitation);
    expect(current.advisorLastAssistant).toContain(fixture.answer.oppositeTail);
    expect(current.advisorLastAssistant).not.toContain("fixture-cloud-key");
    expect(current.advisorLastAssistant).not.toContain("OTHER-CONVERSATION-SENTINEL");
  } finally {
    await rm(f.home, { recursive: true, force: true });
  }
});

test("synthetic rejudge records flow, payload privacy, and stale-README failure separately", async () => {
  const old = await runAdvice(fixture, false);
  const strict = await runAdvice(fixture, true);
  expect(old.mock).toBeDefined();
  expect(strict.mock).toBeDefined();
  expect(old.mock?.user.question).toBe(fixture.judgmentPrompt);
  expect(old.mock?.user.threadStatus).toBe("matched");
  expect(old.report.threadStatus).toBe("matched");
  expect(strict.report.threadStatus).toBe("matched");

  const oldDialogue = old.mock?.user.evidence.find(item => item.source === "当前对话")?.excerpt ?? "";
  const strictDialogue = strict.mock?.user.evidence.find(item => item.source === "当前对话")?.excerpt ?? "";
  const oldReadme = old.mock?.user.evidence.find(item => item.source === "README.md")?.excerpt ?? "";
  const strictReadme = strict.mock?.user.evidence.find(item => item.source === "README.md")?.excerpt ?? "";
  expect(oldDialogue).not.toContain(fixture.answer.limitation);
  expect(strictDialogue).not.toContain(fixture.answer.limitation);
  expect(oldDialogue).toContain(fixture.answer.oppositeTail);
  expect(strictDialogue).toContain(fixture.answer.oppositeTail);
  expect(oldReadme).toContain("已通过");
  expect(strictReadme).toContain("已通过");
  expect(old.report.progress).not.toContain(fixture.answer.limitation);
  for (const payload of [old.mock?.user, strict.mock?.user]) {
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("fixture-cloud-key");
    expect(serialized).not.toContain("OTHER-CONVERSATION-SENTINEL");
    expect(serialized).toContain(fixture.question);
  }
  // The synthetic model intentionally follows only stale README evidence. A
  // strict rejudge must keep the local limitation and refuse the bad cloud
  // recommendation across every user-visible result field.
  expect(strict.report.progress).toContain(fixture.answer.limitation);
  expect(strict.report.progress).toContain("前后说法不一");
  expect(strict.report.progress).not.toContain("可以直接交付");
  expect(strict.report.progress).not.toBe("README 记录已通过。");
  expect(String(strict.report.next ?? "")).not.toContain("直接交付");
  expect(String(strict.report.reply ?? "")).not.toContain("请直接交付");
  expect(String(strict.report.answer ?? "")).not.toContain("建议直接交付");
});
