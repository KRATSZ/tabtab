import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

async function fixture(dialogue: string) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-decisions-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const transcript: ContextAdapter = {
    id: "codex", watchPaths: () => [], collect: async (_, session) => ({
      id: "codex", activeThreadId: "thread", threadMatch: session?.sessionKey === "exact" ? "key" : "recent",
      text: "fixture transcript",
      ...(session?.sessionKey === "exact" ? { recentDialogue: dialogue } : {}),
    }),
  };
  const compute = new Precompute([transcript], {}, 0, 0);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async () => {
    const response = await dispatch(JSON.stringify({ jsonrpc: "2.0", method: "advisor.read",
      params: { repoPath: repo, appBundle: "com.openai.codex", sessionKey: "exact" }, id: 1 }));
    return JSON.parse(response!).result;
  };
  return { repo, call, async [Symbol.asyncDispose]() {
    compute.close();
    await rm(dir, { recursive: true, force: true });
  } };
}

test("an assistant result does not repeat the user's already answered request", async () => {
  await using f = await fixture("user: 先检查登录\nassistant: 登录检查已通过。");
  await writeFile(join(f.repo, "README.md"), "当前进度：登录检查已通过。\n下一步：检查登录。");
  const report = await f.call();
  expect(report.next).not.toContain("检查登录");
  expect(report.reply).toBe("");
});

test("a partial result does not clear a compound project task", async () => {
  await using f = await fixture("user: 检查登录和支付\nassistant: 登录检查已通过，支付检查尚未完成。");
  await writeFile(join(f.repo, "README.md"), "下一步：检查登录和支付。");
  const report = await f.call();
  expect(report.next).not.toContain("检查登录和支付");
  expect(report.reason).toMatch(/结果|定/);
});

test("an explicit missing test yields one concrete bounded action", async () => {
  await using f = await fixture("user: 请判断\nassistant: 登录检查已经通过，导出还没测。");
  const report = await f.call();
  expect(report.next).toBe("先测试导出");
  expect(report.reason).toContain("导出");
  expect(report.reply).toBe("只测一下导出，记录通过还是没通过。");
});

test("an explicit recommendation with a concrete target wins over a vague stop", async () => {
  await using f = await fixture("user: 先讨论一下\nassistant: 我的建议：先解决登录问题。");
  const report = await f.call();
  expect(report.next).toBe("上次建议先解决登录问题。");
  expect(report.reply).toBe("");

  await using vague = await fixture("user: 先讨论一下\nassistant: 我建议先解决第一项。");
  const noTarget = await vague.call();
  expect(noTarget.next).toBe("现在还不好判断，先不急着往下做。");
  expect(noTarget.reply).toBe("");
});

test("known failure, hypothetical failure, and missing authorization do not invent work", async () => {
  for (const dialogue of [
    "user: 请判断\nassistant: 接口测试失败，原因是超时。",
    "user: 请判断\nassistant: 如果接口失败，就回退到旧版。",
    "user: 请判断\nassistant: 尚未部署，等待授权。",
  ]) {
    await using f = await fixture(dialogue);
    const report = await f.call();
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
    expect(report.next).not.toMatch(/部署|授权|回退|核对失败/);
  }
});

test("a missing prerequisite comes before its dependent validation", async () => {
  await using f = await fixture("user: 请判断\nassistant: 原始凭据仍缺同批数据，完整性尚未验证。");
  const report = await f.call();
  expect(report.next).toBe("先确认同批数据能否拿到");
  expect(report.next).not.toContain("验证完整性");
  expect(report.reason).toContain("同批数据");
  expect(report.reply).toContain("请先确认同批数据能否拿到");

  await using log = await fixture("user: 请判断\nassistant: 还缺同次运行日志，物理一致性尚未验证。");
  const logReport = await log.call();
  expect(logReport.next).toBe("先确认同次运行日志能否拿到");

  for (const dialogue of [
    "user: 请判断\nassistant: 没有替换，无法继续。",
    "user: 请判断\nassistant: 无错误，无须改动。",
    "user: 请判断\nassistant: 尚未连接，也没有继续制作交接材料。",
  ]) {
    await using negative = await fixture(dialogue);
    const noMaterial = await negative.call();
    expect(noMaterial.next).toBe("现在还不好判断，先不急着往下做。");
    expect(noMaterial.reply).toBe("");
  }
});

test("an explicit rollback is turned into confirmation, not a destructive command", async () => {
  await using f = await fixture("user: 请判断\nassistant: 接口测试失败，下一步回退到旧版。");
  const report = await f.call();
  expect(report.next).toBe("先确认回退到旧版是否完成");
  expect(report.reply).toContain("请先确认回退到旧版是否完成");
  expect(report.reply).not.toMatch(/^请回退/);
});

test("assessment-like and waiting turns stay non-command decisions", async () => {
  await using assessment = await fixture("user: 下一步值不值得做。");
  const unanswered = await assessment.call();
  expect(unanswered.next).toBe("现在还不好判断，先不急着往下做。");
  expect(unanswered.reply).toBe("");

  await using waiting = await fixture("user: 等回执再决定。\nassistant: 下一步发布新版本。");
  const held = await waiting.call();
  expect(held.next).toContain("等回执");
  expect(held.next).not.toContain("发布新版本");
  expect(held.reply).toBe("");
});
