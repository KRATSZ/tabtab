import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advisorFollowup, isAdvisorPauseCommand } from "../src/advisor-followup";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";
import type { ContextAdapter } from "../src/adapters";

test.each([
  ["先别做了", true],
  ["我不同意，先停一下。", true],
  ["先不做决定", true],
  ["暂停一下", true],
  ["这条建议先放一放", true],
  ["为什么先别做了？", false],
  ["如果暂停一下呢", false],
  ["「先别做了」", false],
  ["愿景改成先别做了", false],
  ["暂停发布", false],
])("pause command stays strict: %s", (text, expected) => {
  expect(isAdvisorPauseCommand(text)).toBe(expected);
});

test("pause is local, clears the suggestion and never calls cloud", () => {
  const result = advisorFollowup("暂停一下", {
    available: true, progress: "已完成一轮核对。", next: "继续发布", reason: "还缺正式环境回执。",
  });
  expect(result).toEqual({
    answer: "这条建议先放一放。", analyzed: true, next: "", reply: "", replyWhy: "", reason: "",
    nextSource: "paused", replySource: "local",
  });
});

test("local why uses only the current concrete reason and progress", () => {
  expect(advisorFollowup("为什么先做这个？", {
    available: false, progress: "已完成一轮核对。", next: "继续发布",
    reason: "还缺正式环境回执。",
  })).toEqual({ answer: "还缺正式环境回执。", analyzed: true });
  expect(advisorFollowup("依据是什么？", { available: false })).toEqual({
    answer: "我现在没有足够的本地依据说明为什么先做这个。",
    analyzed: true, reply: "", replyWhy: "", replySource: "local",
  });
});

test("cloud follow-up is left for the model, while pause remains local", () => {
  expect(advisorFollowup("为什么？", { available: true, reason: "本地理由" })).toBeUndefined();
  expect(advisorFollowup("先别做了", { available: true, reason: "本地理由" })?.nextSource).toBe("paused");
});

test("a previous local pause does not bring the old suggestion back", () => {
  expect(advisorFollowup("为什么？", {
    available: false, history: "我：先别做了\n参谋：这条建议先放一放。\n我：为什么？",
    progress: "已完成一轮核对。", next: "继续发布", reason: "还缺正式环境回执。",
  })).toMatchObject({
    answer: "你刚才说先放一放，我就不接着推荐了。",
    next: "", reply: "", replyWhy: "", reason: "", nextSource: "paused", replySource: "local", analyzed: true,
  });
});

test("a later user decision resumes the local follow-up", () => {
  expect(advisorFollowup("为什么？", {
    available: false, history: "我：先别做了\n参谋：这条建议先放一放。\n我：决定继续核对",
    progress: "已完成一轮核对。", next: "继续发布", reason: "还缺正式环境回执。",
  })).toEqual({ answer: "还缺正式环境回执。", analyzed: true });
});

test("a quoted resume command does not end a pause", () => {
  expect(advisorFollowup("为什么？", {
    available: false, history: "我：先别做了\n参谋：这条建议先放一放。\n我：引用『继续核对』",
    progress: "已完成一轮核对。", next: "继续发布", reason: "还缺正式环境回执。",
  })).toMatchObject({ next: "", nextSource: "paused", reply: "", reason: "" });
});

async function rpcFixture(cloud: Record<string, string>, fetcher: typeof fetch) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-followup-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  await writeFile(join(repo, "README.md"), "帮助团队核对交付边界。\n");
  const store = new MainlineStore(join(dir, "mainline.json"));
  const transcript: ContextAdapter = {
    id: "codex", watchPaths: () => [],
    collect: async () => ({
      id: "codex", text: "synthetic", activeThreadId: "thread", threadMatch: "key",
      recentDialogue: "user: 当前交付\nassistant: 已完成一轮核对，但正式环境尚未复测。",
      lastAssistant: "已完成一轮核对，但正式环境尚未复测。",
    }),
  };
  const compute = new Precompute([transcript], cloud, 0, 0, fetcher);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async (text: string, history = "") => JSON.parse(String(await dispatch(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "advisor.read",
    params: { repoPath: repo, sessionKey: "thread", appBundle: "com.openai.codex", text, history },
  }))));
  return { call, store, dir, compute };
}

test("real advisor.read RPC pauses without cloud or project writes", async () => {
  let calls = 0;
  const fetcher = (async () => { calls++; throw new Error("cloud must not be called"); }) as typeof fetch;
  const fixture = await rpcFixture({ BASE_URL: "https://example.test/v1", API_KEY: "fixture-key" }, fetcher);
  try {
    const before = fixture.store.project(fixture.dir + "/project");
    const response = (await fixture.call("我不同意，先停一下。")).result;
    expect(response).toMatchObject({
      next: "", reply: "", replyWhy: "", reason: "", nextSource: "paused", replySource: "local",
      analyzed: true, answer: "这条建议先放一放。",
    });
    expect(calls).toBe(0);
    expect(fixture.store.project(fixture.dir + "/project")).toEqual(before);
  } finally {
    fixture.compute.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("real advisor.read RPC answers a local why without cloud", async () => {
  let calls = 0;
  const fetcher = (async () => { calls++; throw new Error("cloud must not be called"); }) as typeof fetch;
  const fixture = await rpcFixture({}, fetcher);
  try {
    const response = (await fixture.call("为什么先做这个？")).result;
    expect(response.answer).toContain("已完成一轮核对");
    expect(response.reply).toBe("");
    expect(response.analyzed).toBe(true);
    expect(calls).toBe(0);
  } finally {
    fixture.compute.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("real advisor.read RPC keeps pause through two whys and resumes on a new decision", async () => {
  const fixture = await rpcFixture({}, fetch);
  try {
    const first = (await fixture.call("先别做了")).result;
    const firstHistory = `我：先别做了\n参谋：${first.answer}`;
    const second = (await fixture.call("为什么？", firstHistory)).result;
    const secondHistory = `${firstHistory}\n我：为什么？\n参谋：${second.answer}`;
    const third = (await fixture.call("为什么？", secondHistory)).result;
    expect(second).toMatchObject({ next: "", nextSource: "paused", reply: "", reason: "" });
    expect(third).toMatchObject({ next: "", nextSource: "paused", reply: "", reason: "" });

    const resumed = (await fixture.call("为什么？", `${secondHistory}\n我：决定继续核对`)).result;
    expect(resumed.nextSource).not.toBe("paused");
    expect(resumed.answer).toContain("已完成一轮核对");
  } finally {
    fixture.compute.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});
