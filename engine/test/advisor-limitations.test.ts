import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProgressAdapter, RoadmapAdapter, type ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

async function fixture(dialogue: string) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-limitations-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const transcript: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex",
      activeThreadId: "thread",
      threadMatch: "key",
      text: "fixture transcript",
      // Deliberately no user turn and no advisorLastAssistant: this is the
      // read-only assistant tail that the local brief must still summarize.
      recentDialogue: dialogue,
    }),
  };
  const compute = new Precompute([new ProgressAdapter(), new RoadmapAdapter(), transcript],
    {}, 0, 0, fetch);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async () => {
    const response = await dispatch(JSON.stringify({ jsonrpc: "2.0", method: "advisor.read",
      params: { repoPath: repo, appBundle: "com.openai.codex", sessionKey: "exact" }, id: 1 }));
    return JSON.parse(response!).result;
  };
  return { call, async [Symbol.asyncDispose]() {
    compute.close();
    await rm(dir, { recursive: true, force: true });
  } };
}

test("assistant-only advisor read keeps comparison limits and stays read-only", async () => {
  await using f = await fixture([
    "assistant: 已测甲并不等于乙。当前读数无法说明另一项的结果。无关项已完成。",
  ].join("\n"));

  const report = await f.call();

  expect(report.progress).toContain("已测甲并不等于乙");
  expect(report.progress).toContain("当前读数无法说明另一项的结果");
  expect(report.progress).toMatch(/^上次聊到：已测甲并不等于乙/u);
  expect(report.next).toBe("现在还不好判断，先不急着往下做。");
  expect(report.reply).toBe("");
});
