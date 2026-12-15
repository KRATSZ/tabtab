import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const sessionMeta = (cwd: string) => ({ type: "session_meta", payload: { cwd } });
const rollout = (role: string, content: string) => ({
  type: "response_item", payload: { type: "message", role, content },
});

type IndexedFixture = { id: string; cwd: string; path: string; recency: number };

async function writeRollout(home: string, id: string, cwd: string, rows: unknown[]) {
  const directory = join(home, ".codex/sessions/2026/01/02");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `rollout-peer-${id}.jsonl`);
  await writeFile(path, jsonl(sessionMeta(cwd), ...rows));
  return path;
}

async function writeIndex(home: string, rows: IndexedFixture[]) {
  await mkdir(join(home, ".codex"), { recursive: true });
  const db = new Database(join(home, ".codex/state_5.sqlite"));
  try {
    db.exec(`CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, recency_at INTEGER,
      title TEXT, name TEXT, archived INTEGER, source TEXT, attached_thread_parent_id TEXT
    )`);
    const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const row of rows) insert.run(row.id, row.cwd, row.path, row.recency, null, null, 0, "vscode", null);
  } finally {
    db.close();
  }
}

test("peer excerpts retain multiline conclusions and exclude older or foreign turns", async () => {
  const home = await mkdtemp(join(tmpdir(), "pt-peer-excerpt-"));
  try {
    const project = join(home, "project");
    const foreignProject = join(home, "foreign-project");
    await Promise.all([mkdir(project), mkdir(foreignProject)]);
    const current = "11111111-1111-4111-8111-111111111111";
    const peer = "22222222-2222-4222-8222-222222222222";
    const foreign = "33333333-3333-4333-8333-333333333333";
    const currentPath = await writeRollout(home, current, project, [
      rollout("user", "当前对话请求"), rollout("assistant", "当前对话回复"),
    ]);
    const peerPath = await writeRollout(home, peer, project, [
      rollout("user", "旧用户轮次，不应夹入"),
      rollout("assistant", "旧答复，不应夹入"),
      rollout("user", "中段请求"),
      rollout("assistant", "中段第一行结论。\n中段第二行结论。"),
      rollout("user", "较新请求"),
      rollout("assistant", "较新第一行结论。\n较新第二行结论。"),
      rollout("user", "最新请求"),
      rollout("assistant", "最新第一行结论。\n最新第二行结论。"),
    ]);
    const foreignPath = await writeRollout(home, foreign, foreignProject, [
      rollout("user", "跨项目请求，不应出现"),
      rollout("assistant", "跨项目结论，不应出现"),
    ]);
    await writeIndex(home, [
      { id: current, cwd: project, path: currentPath, recency: 3 },
      { id: peer, cwd: project, path: peerPath, recency: 2 },
      { id: foreign, cwd: foreignProject, path: foreignPath, recency: 1 },
    ]);

    const result = await new CodexAdapter(home).collect(project, {
      advisor: true, appBundle: "com.openai.codex", sessionKey: `window|${current}`,
    });
    expect(result.peerDialogues).toHaveLength(1);
    const peerExcerpt = result.peerDialogues![0];
    expect(peerExcerpt).toContain("中段第一行结论。\n中段第二行结论。");
    expect(peerExcerpt).toContain("较新第一行结论。\n较新第二行结论。");
    expect(peerExcerpt).toContain("最新第一行结论。\n最新第二行结论。");
    expect(peerExcerpt).not.toContain("旧用户轮次，不应夹入");
    expect(peerExcerpt).not.toContain("跨项目");
    expect(peerExcerpt.length).toBeLessThanOrEqual(1800);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("peer excerpt drops opening and internal metadata while enforcing its local bound", () => {
  const adapter = new CodexAdapter("/tmp/peer-excerpt-test-home");
  const peerExcerpt = (adapter as unknown as { peerExcerpt(text: string): string }).peerExcerpt.bind(adapter);
  const excerpt = peerExcerpt([
    "opening_goal: 旧项目目标",
    "user: <environment_context>内部环境信息</environment_context>",
    "assistant: 内部答复",
    "user: 保留请求",
    "assistant: 保留第一行结论。\n保留第二行结论。",
  ].join("\n"));
  expect(excerpt).toContain("assistant: 保留第一行结论。\n保留第二行结论。");
  expect(excerpt).not.toContain("opening_goal:");
  expect(excerpt).not.toContain("environment_context");
  expect(excerpt).not.toContain("内部答复");

  const bounded = peerExcerpt(`user: 长答复\nassistant: ${"结论".repeat(2_000)}`);
  expect(bounded.length).toBeLessThanOrEqual(1800);
});

test("advisor.read surfaces only a local peer conflict and keeps unrelated or explicit-stop turns safe", async () => {
  const home = await mkdtemp(join(tmpdir(), "pt-advisor-peer-rpc-"));
  const project = join(home, "project");
  await mkdir(project);
  const current = "44444444-4444-4444-8444-444444444444";
  const peer = "55555555-5555-4555-8555-555555555555";
  const currentPath = await writeRollout(home, current, project, [
    rollout("user", "核对导出 CSV"),
    rollout("assistant", "导出检查已通过。"),
  ]);
  const peerPath = await writeRollout(home, peer, project, [
    rollout("user", "核对导出 CSV"),
    rollout("assistant", "第一行记录了本次环境。\n第二行保留复核条件。\n导出检查失败。"),
  ]);
  await writeIndex(home, [
    { id: current, cwd: project, path: currentPath, recency: 2 },
    { id: peer, cwd: project, path: peerPath, recency: 1 },
  ]);
  const store = new MainlineStore(join(home, "mainline.json"));
  const compute = new Precompute([new CodexAdapter(home)], {}, 0, 0);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async () => {
    const response = await dispatch(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "advisor.read",
      params: {
        repoPath: project, appBundle: "com.openai.codex", sessionKey: `window|${current}`,
        hasDraft: false,
      },
    }));
    const envelope = JSON.parse(response!);
    expect(envelope.error).toBeUndefined();
    return envelope.result;
  };
  try {
    const conflict = await call();
    expect(conflict.threadStatus).toBe("matched");
    expect(conflict.threadId).toBe(current);
    expect(conflict.next).toBe("先核对两次检查的版本和条件");
    expect(conflict.reply).toBe("先核对两次检查的版本和条件，告诉我哪条结论还能用。");
    expect(conflict.threadNote).toContain("导出检查失败");
    expect(conflict.threadNote).toContain("两次条件可能不同");
    expect(conflict.progress).toContain("导出检查已通过");
    expect(conflict.progress).not.toContain("导出检查失败");
    expect(conflict.reply).not.toContain("第一行记录了本次环境");
    expect(conflict.reply).not.toContain("第二行保留复核条件");
    expect(JSON.stringify(conflict.evidence)).not.toContain("导出检查失败");

    await writeFile(peerPath, jsonl(
      sessionMeta(project),
      rollout("user", "图标布局"),
      rollout("assistant", "图标检查失败。"),
    ));
    const unrelated = await call();
    expect(unrelated.threadNote).toBeUndefined();
    expect(unrelated.next).not.toContain("图标");
    expect(unrelated.next).not.toContain("先核对两次检查的版本和条件");
    expect(unrelated.reply).not.toContain("图标");
    expect(unrelated.reply).not.toContain("先核对两次检查的版本和条件");

    await writeFile(currentPath, jsonl(
      sessionMeta(project),
      rollout("user", "发布版本先暂停，只讨论，不执行。"),
    ));
    await writeFile(peerPath, jsonl(
      sessionMeta(project),
      rollout("user", "发布版本"),
      rollout("assistant", "继续发布版本。"),
    ));
    const explicitStop = await call();
    expect(explicitStop.next).toContain("只讨论");
    expect(explicitStop.reply).toBe("");
    expect(explicitStop.next).not.toBe("先核对两次检查的版本和条件");
    expect(explicitStop.threadNote).not.toContain("继续发布版本");
  } finally {
    compute.close();
    await rm(home, { recursive: true, force: true });
  }
});
