import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter, type ContextAdapter, type ContextChunk, type SessionContext } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

const threadId = "481586ac-cee0-4918-afd5-82afaaf43d94";
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const sessionMeta = (cwd: string) => ({ type: "session_meta", payload: { cwd } });
const rollout = (role: string, content: string) => ({
  type: "response_item", payload: { type: "message", role, content },
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "pt-advisor-draft-"));
  const repo = join(home, "project");
  const sessions = join(home, ".codex/sessions/2026/01/02");
  await mkdir(repo);
  await mkdir(sessions, { recursive: true });
  const rolloutPath = join(sessions, `rollout-advisor-${threadId}.jsonl`);
  await writeFile(rolloutPath, jsonl(
    sessionMeta(repo),
    rollout("user", "核对当前状态"),
    rollout("assistant", "已完成核对，尚未验证正式环境。"),
  ));
  await mkdir(join(home, ".codex"), { recursive: true });
  const db = new Database(join(home, ".codex/state_5.sqlite"));
  try {
    db.exec(`CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, recency_at INTEGER,
      title TEXT, name TEXT, archived INTEGER, source TEXT, attached_thread_parent_id TEXT
    )`);
    db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      threadId, repo, rolloutPath, 1, "参谋回归", "参谋回归", 0, "vscode", null,
    );
  } finally {
    db.close();
  }

  const codex = new CodexAdapter(home);
  const seen: Array<{ session?: SessionContext; chunk?: ContextChunk }> = [];
  const adapter: ContextAdapter = {
    id: "codex",
    watchPaths: repoPath => codex.watchPaths(repoPath),
    collect: async (repoPath, session) => {
      const observation: { session?: SessionContext; chunk?: ContextChunk } = { session };
      seen.push(observation);
      observation.chunk = await codex.collect(repoPath, session);
      return observation.chunk;
    },
  };
  const store = new MainlineStore(join(home, "mainline.json"));
  const compute = new Precompute([adapter], {}, 0, 0);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async (params: Record<string, unknown>) => {
    const response = await dispatch(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "advisor.read", params: { repoPath: repo, ...params },
    }));
    return JSON.parse(response!);
  };
  return { home, repo, seen, compute, call };
}

test("advisor.read passes only a boolean draft state and keeps legacy reply windows", async () => {
  const f = await fixture();
  try {
    const base = await f.call({ appBundle: "com.openai.codex", sessionKey: `window|${threadId}`, hasDraft: false });
    expect(base.error).toBeUndefined();
    const noDraft = f.seen.at(-1)!;
    expect(noDraft.session).toMatchObject({ hasDraft: false });
    expect(noDraft.session?.draftText).toBeUndefined();
    expect(noDraft.chunk?.recentDialogue).toContain("user: 核对当前状态");
    expect(noDraft.chunk?.lastAssistant).toBeDefined();
    expect(noDraft.chunk?.advisorLastAssistant).toContain("尚未验证正式环境");

    const draft = await f.call({ appBundle: "com.openai.codex", sessionKey: `window|${threadId}`, hasDraft: true });
    expect(draft.error).toBeUndefined();
    const withDraft = f.seen.at(-1)!;
    expect(withDraft.session).toMatchObject({ hasDraft: true });
    expect(withDraft.session?.draftText).toBeUndefined();
    expect(withDraft.chunk?.advisorLastAssistant).toBeUndefined();
    expect(withDraft.chunk?.recentDialogue).toBe(noDraft.chunk?.recentDialogue);
    expect(withDraft.chunk?.lastAssistant).toBe(noDraft.chunk?.lastAssistant);

    const legacyDraft = "不应进入参谋上下文的草稿";
    const legacy = await f.call({ appBundle: "com.openai.codex", sessionKey: `window|${threadId}`, draftText: legacyDraft });
    expect(legacy.error).toBeUndefined();
    const merged = f.seen.at(-1)!;
    expect(merged.session).toMatchObject({ hasDraft: true });
    expect(merged.session?.draftText).toBeUndefined();
    expect(merged.chunk?.advisorLastAssistant).toBeUndefined();
    expect(JSON.stringify(legacy)).not.toContain(legacyDraft);

    const invalid = await f.call({ appBundle: "com.openai.codex", sessionKey: `window|${threadId}`, hasDraft: "true" });
    expect(invalid.error?.code).toBe(-32602);
    expect(f.seen).toHaveLength(3);
  } finally {
    f.compute.close();
    await rm(f.home, { recursive: true, force: true });
  }
});
