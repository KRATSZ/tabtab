import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";
import { localReply } from "../src/advisor-copy";

async function fixture(answer: string) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-boundaries-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const transcript: ContextAdapter = {
    id: "codex", watchPaths: () => [], collect: async (_, session) => ({
      id: "codex", activeThreadId: "thread", threadMatch: session?.sessionKey === "exact" ? "key" : "recent",
      text: "fixture transcript",
      ...(session?.sessionKey === "exact" ? {
        recentDialogue: `user: 请判断\nassistant: ${answer}`,
        advisorLastAssistant: answer,
      } : {}),
    }),
  };
  const compute = new Precompute([transcript], {}, 0, 0);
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

test("a missing concrete record comes before its dependent check", async () => {
  await using f = await fixture("缺同批的记录，完整性尚未验证。" );
  const report = await f.call();
  expect(report.next).toBe("先确认同批的记录能否拿到");
  expect(report.next).not.toContain("验证完整性");
});

test("a measurement that cannot represent another item selects only the unmeasured item", async () => {
  await using f = await fixture("甲的测量不能说明乙的速度，乙尚未实测。" );
  const report = await f.call();
  expect(report.next).toBe("先实测乙的速度");
  expect(report.next).not.toContain("甲");
  expect(report.reply).toContain("记录实际结果");

  await using unrelated = await fixture("离线读数不能说明实时速度，实际耗电尚未实测。" );
  const unrelatedReport = await unrelated.call();
  expect(unrelatedReport.next).toBe("先实测实际耗电");
  expect(unrelatedReport.next).not.toContain("实时速度");
});

test("a test reply states a checkable result instead of vague normal-use wording", () => {
  const reply = localReply("先测试导出", "导出还没测", true).reply;
  expect(reply).not.toContain("看看能不能正常用");
  expect(reply).toMatch(/通过|没通过|结果/);
});

test("hypothetical, historical, discussed, resolved, held, command and indivisible facts stay without a new action", async () => {
  for (const answer of [
    "如果乙尚未实测，就先实测乙。",
    "上次乙尚未实测，后来已经补测通过。",
    "讨论乙是否实测，尚未决定。",
    "乙实测已经通过，之前尚未实测。",
    "乙尚未实测，等待授权。",
    "```sh\n运行命令实测乙\n```",
    "甲和乙不可拆分，甲已测量，乙尚未实测。",
  ]) {
    await using f = await fixture(answer);
    const report = await f.call();
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
  }
});

test("a metric or a defect is not itself a verification task", async () => {
  for (const answer of ["指标不达标。", "缺点是说明不完整。", "缺点记录已补齐。"])
  {
    await using f = await fixture(answer);
    const report = await f.call();
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
  }
});

test("sensitive access material is never requested as a prerequisite", async () => {
  for (const answer of [
    "缺乏访问凭据，完整性尚未验证。",
    "缺少授权文件，完整性尚未验证。",
    "缺少密码，完整性尚未验证。",
  ]) {
    await using f = await fixture(answer);
    const report = await f.call();
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
  }
});
