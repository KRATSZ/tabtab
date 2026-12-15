import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContextAdapter } from "../src/adapters";
import { localReply } from "../src/advisor-copy";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

async function fixture(answer: string) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-rationale-"));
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

test("a failure-driven reproduction names the failure basis", async () => {
  await using f = await fixture("当前检查失败。我的建议：先解决记录问题。" );
  const report = await f.call();
  expect(report.next).toContain("复现记录问题");
  expect(report.reason).toContain("上次没通过，得先弄清哪一步出了错");
  expect(report.replyWhy).toContain("上次没通过，得先弄清哪一步出了错");
  expect(report.reason).not.toContain("项目里确实写了");
  expect(report.replyWhy).not.toContain("项目里确实写了");
});

test("a missing test explains that only its result is being filled in", async () => {
  await using f = await fixture("导出尚未测试。" );
  const report = await f.call();
  expect(report.next).toBe("先测试导出");
  expect(report.reason).toMatch(/尚未|测试|结果/);
  expect(report.replyWhy).toMatch(/漏测|结果/);
  expect(report.reason).not.toContain("项目里确实写了");
  expect(report.replyWhy).not.toContain("项目里确实写了");
});

test("a missing prerequisite explains why acquisition comes first", async () => {
  await using f = await fixture("缺少同批记录，完整性尚未验证。" );
  const report = await f.call();
  expect(report.next).toBe("先确认同批记录能否拿到");
  expect(report.reason).toBe("少了同批记录，后面的结果就没法核对。");
  expect(report.replyWhy).toBe("少了这份资料，后面的结果就没法核对。");
  expect(report.reason).not.toContain("项目里确实写了");
  expect(report.replyWhy).not.toContain("项目里确实写了");
});

test("a single result stays limited while the untested scope is checked for existing evidence", async () => {
  for (const [answer, scope] of [
    ["新版报告已完成并审阅。结论限定为甲、乙的一次配对。丙、丁和干净环境复测仍待补。", "丙、丁和干净环境"],
    ["新版报告已完成并审阅。目前只有一次结果可用。不同负载和全新环境尚未复测。", "不同负载和全新环境"],
  ] as const) {
    await using f = await fixture(answer);
    const report = await f.call();
    expect(report.progress).toContain("一次");
    expect(report.progress).toContain(scope);
    expect(report.next).toBe(`先核对${scope}有没有现成证据`);
    expect(report.reason).toContain("只有一次结果");
    expect(report.reply).toBe(`先别急着下结论。请核对${scope}有没有现成证据或验证结果，没有记录就直说。`);
    expect(report.replyWhy).toContain("不能代表整体");
    expect(report.reply).not.toMatch(/发布|改代码|执行|测试|实测|复测|重做/);
    expect([report.next, report.reply].join(" ")).not.toMatch(/实验|重测|复测|重做|文稿|重写/);
  }
});

test("keeps an ordinary document check read-only and spaces an English target", () => {
  const result = localReply("先核对Windows-1252 说明有没有现成证据", "只有一次结果可用。", true);
  expect(result.reply).toBe("先别急着下结论。请核对 Windows-1252 说明有没有现成证据或验证结果，没有记录就直说。");
  expect(result.replyWhy).toBe("只有一次结果，不能代表整体。");
  expect(result.reply).not.toMatch(/发布|改代码|执行|测试|实测|复测|重做/);
});

test("a collective no-comparison statement does not invent an item to measure", async () => {
  await using f = await fixture("两款谁更少拒答，我们还没有同题实测。" );
  const report = await f.call();
  expect(report.next).toBe("现在还不好判断，先不急着往下做。");
  expect(report.reply).toBe("");
  expect(report.next).not.toContain("有同题");
});
