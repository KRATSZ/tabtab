import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter } from "../src/adapters";

const id = "481586ac-cee0-4918-afd5-82afaaf43d94";
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const sessionMeta = (cwd: string) => ({ type: "session_meta", payload: { cwd } });
const response = (role: string, content: string, phase?: string) => ({
  type: "response_item", payload: { type: "message", role, content, ...(phase ? { phase } : {}) },
});
const event = (type: string, message: string, phase?: string) => ({
  type: "event_msg", payload: { type, message, ...(phase ? { phase } : {}) },
});

async function fixture(rows: unknown[]) {
  const home = await mkdtemp(join(tmpdir(), "pt-advisor-phase-"));
  const repo = join(home, "repo");
  const path = join(home, ".codex/sessions/2026/12/14", `rollout-phase-${id}.jsonl`);
  await mkdir(repo);
  await mkdir(join(home, ".codex/sessions/2026/12/14"), { recursive: true });
  await writeFile(path, jsonl(sessionMeta(repo), ...rows));
  await mkdir(join(home, ".codex"), { recursive: true });
  const db = new Database(join(home, ".codex/state_5.sqlite"));
  try {
    db.exec(`CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, recency_at INTEGER,
      title TEXT, name TEXT, archived INTEGER, source TEXT, attached_thread_parent_id TEXT
    )`);
    db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, repo, path, 1, "阶段回放", "阶段回放", 0, "vscode", null);
  } finally {
    db.close();
  }
  return {
    home, repo, path,
    session: (extra: Record<string, unknown> = {}) => ({
      advisor: true, appBundle: "com.openai.codex", sessionKey: `window|${id}`, ...extra,
    }),
    async close() { await rm(home, { recursive: true, force: true }); },
  };
}

test("strict advisor marks a latest commentary assistant after a real user", async () => {
  const f = await fixture([response("user", "请核对当前结果"), response("assistant", "我正在检查。", "commentary")]);
  try {
    const chunk = await new CodexAdapter(f.home).collect(f.repo, f.session());
    expect(chunk.advisorInterim).toBe(true);
    expect(chunk.advisorLastAssistant).toBe("我正在检查。");
    expect(chunk.text).toBe("user: 请核对当前结果\nassistant: 我正在检查。");
  } finally { await f.close(); }
});

test("event_msg and response_item duplicates keep the response phase", async () => {
  const f = await fixture([
    response("user", "请核对当前结果"),
    event("agent_message", "我正在检查。"),
    response("assistant", "我正在检查。", "commentary"),
  ]);
  try {
    const chunk = await new CodexAdapter(f.home).collect(f.repo, f.session());
    expect(chunk.text).toBe("user: 请核对当前结果\nassistant: 我正在检查。");
    expect(chunk.text.match(/^assistant: /gmu)).toHaveLength(1);
    expect(chunk.advisorInterim).toBe(true);
  } finally { await f.close(); }
});

test.each([
  ["final answer", [response("user", "请核对"), response("assistant", "已经完成。", "final_answer")]],
  ["old message without phase", [response("user", "请核对"), response("assistant", "已经完成。")]],
  ["a later user has no answer", [
    response("user", "第一轮"), response("assistant", "处理中。", "commentary"), response("user", "第二轮"),
  ]],
  ["assistant without a real user", [response("assistant", "处理中。", "commentary")]],
] as [string, unknown[]][]) ("does not mark %s as interim", async (_, rows) => {
  const f = await fixture(rows);
  try {
    const chunk = await new CodexAdapter(f.home).collect(f.repo, f.session());
    expect(chunk.advisorInterim).toBeUndefined();
  } finally { await f.close(); }
});

test("drafts and non-strict or unmatched paths cannot inherit advisorInterim", async () => {
  const f = await fixture([response("user", "请核对"), response("assistant", "处理中。", "commentary")]);
  try {
    const adapter = new CodexAdapter(f.home);
    expect((await adapter.collect(f.repo, f.session({ hasDraft: true, draftText: "草稿" }))).advisorInterim)
      .toBeUndefined();
    expect((await adapter.collect(f.repo, { appBundle: "com.openai.codex", sessionKey: `window|${id}` })).advisorInterim)
      .toBeUndefined();
    expect(await adapter.collect(f.repo, f.session({ sessionKey: "window|781586ac-cee0-4918-afd5-82afaaf43d94" })))
      .toEqual({ id: "codex", text: "" });
  } finally { await f.close(); }
});

test("phase changes distinguish the strict thread fingerprint while no phase stays stable", async () => {
  const f = await fixture([response("user", "请核对"), response("assistant", "同一段文字")]);
  try {
    const adapter = new CodexAdapter(f.home);
    const legacy = await adapter.collect(f.repo, f.session());
    const repeated = await adapter.collect(f.repo, f.session());
    expect(repeated.threadFingerprint).toBe(legacy.threadFingerprint);

    await writeFile(f.path, jsonl(sessionMeta(f.repo), response("user", "请核对"),
      response("assistant", "同一段文字", "commentary")));
    const interim = await adapter.collect(f.repo, f.session());
    expect(interim.advisorInterim).toBe(true);
    expect(interim.threadFingerprint).not.toBe(legacy.threadFingerprint);

    await writeFile(f.path, jsonl(sessionMeta(f.repo), response("user", "请核对"),
      response("assistant", "同一段文字", "final_answer")));
    const final = await adapter.collect(f.repo, f.session());
    expect(final.advisorInterim).toBeUndefined();
    expect(final.threadFingerprint).not.toBe(interim.threadFingerprint);
  } finally { await f.close(); }
});
