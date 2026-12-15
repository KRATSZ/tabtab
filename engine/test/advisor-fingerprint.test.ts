import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advise } from "../src/advisor";
import { CodexAdapter, type ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { SecretScrubber } from "../src/scrubber";

const id = "481586ac-cee0-4918-afd5-82afaaf43d94";
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const sessionMeta = (cwd: string) => ({ type: "session_meta", payload: { cwd } });
const rollout = (role: string, content: string) => ({
  type: "response_item", payload: { type: "message", role, content },
});
const advisorSession = (sessionKey: string, extra: Record<string, unknown> = {}) => ({
  advisor: true, appBundle: "com.openai.codex", sessionKey: `window|${sessionKey}`, ...extra,
});

async function indexedFixture(answer: string) {
  const home = await mkdtemp(join(tmpdir(), "pt-advisor-fingerprint-"));
  const repo = join(home, "repo");
  const directory = join(home, ".codex/sessions/2026/12/14");
  const path = join(directory, `rollout-fingerprint-${id}.jsonl`);
  await mkdir(repo);
  await mkdir(directory, { recursive: true });
  await writeFile(path, jsonl(sessionMeta(repo), rollout("user", "核对当前结果"), rollout("assistant", answer)));
  await mkdir(join(home, ".codex"), { recursive: true });
  const db = new Database(join(home, ".codex/state_5.sqlite"));
  try {
    db.exec(`CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, recency_at INTEGER,
      title TEXT, name TEXT, archived INTEGER, source TEXT, attached_thread_parent_id TEXT
    )`);
    db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, repo, path, 1, "指纹回归", "指纹回归", 0, "vscode", null);
  } finally { db.close(); }
  return { home, repo, path, async close() { await rm(home, { recursive: true, force: true }); } };
}

test("strict Codex fingerprint is local, draft-stable, and sees the middle of a long answer", async () => {
  const firstAnswer = "开头。" + "甲".repeat(5_200) + "。结尾。";
  const f = await indexedFixture(firstAnswer);
  try {
    const adapter = new CodexAdapter(f.home);
    const first = await adapter.collect(f.repo, advisorSession(id));
    const repeated = await adapter.collect(f.repo, advisorSession(id));
    const draft = await adapter.collect(f.repo, advisorSession(id, { hasDraft: true, draftText: "do-not-hash-this" }));

    expect(first.threadFingerprint).toMatch(/^[a-f0-9]{64}$/u);
    expect(repeated.threadFingerprint).toBe(first.threadFingerprint);
    expect(draft.threadFingerprint).toBe(first.threadFingerprint);
    expect(draft.advisorLastAssistant).toBeUndefined();

    await writeFile(f.path, jsonl(sessionMeta(f.repo), rollout("user", "核对当前结果"),
      rollout("assistant", firstAnswer), rollout("user", "新一轮未答复")));
    const unanswered = await adapter.collect(f.repo, advisorSession(id));
    expect(unanswered.threadFingerprint).not.toBe(first.threadFingerprint);

    await writeFile(f.path, jsonl(sessionMeta(f.repo), rollout("user", "核对当前结果"),
      rollout("assistant", "开头。" + "乙".repeat(5_200) + "。结尾。")));
    const changed = await adapter.collect(f.repo, advisorSession(id));
    expect(changed.threadFingerprint).not.toBe(first.threadFingerprint);

    const ordinary = await adapter.collect(f.repo, { appBundle: "com.openai.codex", sessionKey: `window|${id}` });
    expect(ordinary.threadFingerprint).toBeUndefined();
    expect(await adapter.collect(f.repo, { ...advisorSession(id), appBundle: "com.anthropic.claude" })).toEqual({ id: "codex", text: "" });
    expect(await adapter.collect(f.repo, advisorSession("781586ac-cee0-4918-afd5-82afaaf43d94")))
      .toEqual({ id: "codex", text: "" });
  } finally { await f.close(); }
});

test("advisor report exposes the local fingerprint without evidence or memory promotion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-fingerprint-report-"));
  const repo = join(dir, "repo");
  await mkdir(repo);
  const fingerprint = "a".repeat(64);
  const transcript: ContextAdapter = {
    id: "codex", watchPaths: () => [],
    collect: async () => ({
      id: "codex", text: "local transcript", activeThreadId: id, threadMatch: "key" as const,
      threadFingerprint: fingerprint, recentDialogue: "user: 核对\nassistant: 已完成。",
    }),
  };
  const store = new MainlineStore(join(dir, "mainline.json"));
  try {
    const report = await advise(repo, { appBundle: "com.openai.codex", sessionKey: `window|${id}` },
      store.project(repo), {}, [transcript], {}, new SecretScrubber(), fetch, new AbortController().signal) as Record<string, unknown>;
    expect(report.threadFingerprint).toBe(fingerprint);
    expect(JSON.stringify(report.evidence)).not.toContain(fingerprint);
    expect(store.project(repo).notes.vision).toBe("");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
