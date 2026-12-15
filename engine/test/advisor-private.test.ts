import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter } from "../src/adapters";
import { SecretScrubber } from "../src/scrubber";

const idA = "481586ac-cee0-4918-afd5-82afaaf43d94";
const idB = "581586ac-cee0-4918-afd5-82afaaf43d94";
const idC = "681586ac-cee0-4918-afd5-82afaaf43d94";

const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");
const sessionMeta = (cwd: string) => ({ type: "session_meta", payload: { cwd } });
const rollout = (role: string, content: string) => ({
  type: "response_item", payload: { type: "message", role, content },
});

async function writeRollout(home: string, id: string, repo: string, ...rows: unknown[]) {
  const directory = join(home, ".codex/sessions/2026/12/14");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `rollout-private-${id}.jsonl`);
  await writeFile(path, jsonl(sessionMeta(repo), ...rows));
  return path;
}

type IndexRow = { id: string; cwd: string; path: string; title?: string; name?: string; recency?: number };

async function writeIndex(home: string, rows: IndexRow[]) {
  await mkdir(join(home, ".codex"), { recursive: true });
  const db = new Database(join(home, ".codex/state_5.sqlite"));
  try {
    db.exec(`CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, recency_at INTEGER,
      title TEXT, name TEXT, archived INTEGER, source TEXT, attached_thread_parent_id TEXT
    )`);
    const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const row of rows) {
      insert.run(row.id, row.cwd, row.path, row.recency ?? 1, row.title ?? null, row.name ?? null,
        0, "vscode", null);
    }
  } finally {
    db.close();
  }
}

const advisorSession = (sessionKey: string) => ({
  advisor: true,
  appBundle: "com.openai.codex",
  sessionKey: `window|${sessionKey}`,
});

test("strict Codex advisor keeps a scrubbed local answer window without changing the old tail", async () => {
  const home = await mkdtemp(join(tmpdir(), "pt-advisor-private-"));
  const repo = join(home, "repo");
  await mkdir(repo);
  try {
    const middle = "中段进展：尚未通过，等待人工核对。";
    const answer = ["已开始检查。", "甲".repeat(850), middle, "fixture-private-marker", "乙".repeat(850), "结尾。"].join("\n");
    await writeRollout(home, idA, repo, rollout("user", "检查当前实现"), rollout("assistant", answer));
    const result = await new CodexAdapter(home, 8, new SecretScrubber("fixture-private-marker"))
      .collect(repo, advisorSession(idA));

    expect(result).toMatchObject({ activeThreadId: idA, threadMatch: "key" });
    expect(result.advisorLastAssistant).toContain(middle);
    expect(result.advisorLastAssistant).toContain("[REDACTED]");
    expect(result.advisorLastAssistant).not.toContain("fixture-private-marker");
    expect(result.advisorLastAssistant?.length).toBeLessThanOrEqual(4_000);
    expect(result.lastAssistant).toHaveLength(600);
    expect(result.lastAssistant).not.toContain(middle);
    expect(result.recentDialogue).not.toContain(middle);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("advisorLastAssistant is absent for drafts, unverified callers, wrong app, and missing threads", async () => {
  const home = await mkdtemp(join(tmpdir(), "pt-advisor-private-"));
  const repo = join(home, "repo");
  await mkdir(repo);
  try {
    await writeRollout(home, idA, repo, rollout("user", "检查"), rollout("assistant", "中段结论：等待核对。"));
    const adapter = new CodexAdapter(home);

    const draft = await adapter.collect(repo, { ...advisorSession(idA), draftText: "正在写草稿" });
    expect(draft.advisorLastAssistant).toBeUndefined();

    const ordinary = await adapter.collect(repo, { appBundle: "com.openai.codex", sessionKey: `window|${idA}` });
    expect(ordinary.advisorLastAssistant).toBeUndefined();
    expect(ordinary.lastAssistant).toBeDefined();

    expect(await adapter.collect(repo, { ...advisorSession(idA), appBundle: "com.anthropic.claude" }))
      .toEqual({ id: "codex", text: "" });
    expect(await adapter.collect(repo, advisorSession(idB))).toEqual({ id: "codex", text: "" });
    expect(await adapter.collect(repo, { advisor: true, appBundle: "com.openai.codex", sessionTitle: "检查" }))
      .toEqual({ id: "codex", text: "" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("advisorLastAssistant follows the selected thread and never replays a prior turn", async () => {
  const home = await mkdtemp(join(tmpdir(), "pt-advisor-private-"));
  const repo = join(home, "repo");
  await mkdir(repo);
  try {
    await writeRollout(home, idA, repo,
      rollout("user", "A 的请求"), rollout("assistant", "A 的中段结论：已完成。"));
    await writeRollout(home, idB, repo,
      rollout("user", "B 的请求"), rollout("assistant", "B 的中段结论：尚未完成。"));
    const adapter = new CodexAdapter(home);
    const a = await adapter.collect(repo, advisorSession(idA));
    const b = await adapter.collect(repo, advisorSession(idB));
    expect(a.advisorLastAssistant).toContain("A 的中段结论");
    expect(a.advisorLastAssistant).not.toContain("B 的中段结论");
    expect(b.advisorLastAssistant).toContain("B 的中段结论");
    expect(b.advisorLastAssistant).not.toContain("A 的中段结论");

    await writeRollout(home, idC, repo,
      rollout("user", "上一轮请求"), rollout("assistant", "上一轮答复：已完成。"),
      rollout("user", "这一轮还没有答复"));
    const unanswered = await adapter.collect(repo, advisorSession(idC));
    expect(unanswered.advisorLastAssistant).toBeUndefined();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("only a unique exact indexed title receives the private answer window", async () => {
  const home = await mkdtemp(join(tmpdir(), "pt-advisor-private-"));
  const repo = join(home, "repo");
  await mkdir(repo);
  try {
    const path = await writeRollout(home, idA, repo,
      rollout("user", "精确标题的请求"), rollout("assistant", "精确标题的中段结论：等待核对。"));
    await writeIndex(home, [{ id: idA, cwd: repo, path, title: "精确标题" }]);
    const matched = await new CodexAdapter(home).collect(repo, {
      advisor: true, appBundle: "com.openai.codex", sessionTitle: "精确标题",
    });
    expect(matched).toMatchObject({ activeThreadId: idA, threadMatch: "exact" });
    expect(matched.advisorLastAssistant).toContain("精确标题的中段结论");
  } finally {
    await rm(home, { recursive: true, force: true });
  }

  const duplicateHome = await mkdtemp(join(tmpdir(), "pt-advisor-private-"));
  const duplicateRepo = join(duplicateHome, "repo");
  await mkdir(duplicateRepo);
  try {
    const first = await writeRollout(duplicateHome, idA, duplicateRepo,
      rollout("user", "重复一"), rollout("assistant", "重复一的答复"));
    const second = await writeRollout(duplicateHome, idB, duplicateRepo,
      rollout("user", "重复二"), rollout("assistant", "重复二的答复"));
    await writeIndex(duplicateHome, [
      { id: idA, cwd: duplicateRepo, path: first, title: "同名窗口" },
      { id: idB, cwd: duplicateRepo, path: second, title: "同名窗口" },
    ]);
    const unmatched = await new CodexAdapter(duplicateHome).collect(duplicateRepo, {
      advisor: true, appBundle: "com.openai.codex", sessionTitle: "同名窗口",
    });
    expect(unmatched).toEqual({ id: "codex", text: "" });
    expect(unmatched.advisorLastAssistant).toBeUndefined();
  } finally {
    await rm(duplicateHome, { recursive: true, force: true });
  }
});
