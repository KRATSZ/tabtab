import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

async function fixture(answer: string, focus: string) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-comparison-gap-rpc-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const transcript: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex",
      text: "fixture transcript",
      activeThreadId: "thread",
      threadMatch: "key" as const,
      recentDialogue: `user: ${focus}\nassistant: ${answer}`,
      advisorLastAssistant: answer,
    }),
  };
  const store = new MainlineStore(join(dir, "mainline.json"));
  const compute = new Precompute([transcript], {}, 0, 0);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async () => {
    const response = await dispatch(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "advisor.read",
      params: { repoPath: repo, appBundle: "com.openai.codex", sessionKey: "exact" },
    }));
    const envelope = JSON.parse(response!);
    expect(envelope.error).toBeUndefined();
    return envelope.result;
  };
  return {
    call,
    async close() {
      compute.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("a paired comparison gap checks existing evidence instead of requesting a material", async () => {
  const answer = [
    "结论：目前不能选 B，中文字体缺字是硬阻塞；两者也都缺同一数据集和打印机实测。",
    "我的建议：先修好 B 的字体缺字，并用同一数据集实测 A/B，再决定；不要把 A 的稳定性当成已经胜出。",
    "理由：打印可读性和同题实测是当前决定的关键缺口。",
  ].join("\n");
  const f = await fixture(
    answer,
    "PDF 导出方案 A/B 哪个值得继续？A 的排版稳定但耗时 8 秒，B 快约 2 秒却有中文字体缺字；两者还没有用同一数据集和打印机实测。请独立判断。",
  );
  try {
    const report = await f.call();
    expect(report.progress).toContain("中文字体缺字");
    expect(report.progress).toContain("不能选 B");
    expect(report.next).toBe("先核对同样条件下有没有现成证据");
    expect(report.reason).toContain("同条件实测");
    expect(report.reply).toContain("现成证据");
    expect(report.reply).toContain("没有记录就直说");
    expect(report.next).not.toContain("能否拿到");
    expect(report.reply).not.toMatch(/修复|实测|现场测试/);
  } finally {
    await f.close();
  }
});

test.each([
  "方案 A 和方案 B 尚未用同一批样本测试。",
  "两种方案还没有相同条件验证。",
])("the comparison rule is structural, not tied to a report object: %s", async answer => {
  const f = await fixture(answer, "哪个方案更好？");
  try {
    const report = await f.call();
    expect(report.next).toBe("先核对同样条件下有没有现成证据");
    expect(report.reply).toContain("没有记录就直说");
    expect(report.reply).not.toMatch(/修复|实测|现场测试/);
  } finally {
    await f.close();
  }
});

test("the specific same-question hold stays ahead of the generic comparison gap", async () => {
  const f = await fixture("检查结果：方案 A 和方案 B 还没有同一组题实测。", "哪个方案更好？");
  try {
    const report = await f.call();
    expect(report.next).toBe("先核对同一组题的对比结果");
    expect(report.reply).toBe("先别选。等两边都答过同一组题，再看谁表现更好。");
    expect(report.reply).not.toContain("有没有现成证据");
  } finally {
    await f.close();
  }
});

test("ordinary missing records and logs still use the material prerequisite", async () => {
  for (const answer of [
    "缺少同批记录，完整性尚未验证。",
    "缺少运行日志，结果尚未核对。",
  ]) {
    const f = await fixture(answer, "给个决定");
    try {
      const report = await f.call();
      expect(report.next).toMatch(/^先确认.+能否拿到$/u);
      expect(report.reply).toMatch(/^请先确认.+能否拿到。$/u);
    } finally {
      await f.close();
    }
  }
});

test("a copular missing-material clause keeps the actual subject", async () => {
  const f = await fixture("缺的是能和两张发票一一对上的原始记录。", "给个决定");
  try {
    const report = await f.call();
    expect(report.next).toBe("先确认能和两张发票一一对上的原始记录能否拿到");
    expect(report.reply).toBe("请先确认能和两张发票一一对上的原始记录能否拿到。");
    expect(report.next).not.toContain("的是");
  } finally {
    await f.close();
  }
});

test("a missing character is not treated as missing material", async () => {
  const f = await fixture("中文字体缺字是硬阻塞。", "哪个方案更好？");
  try {
    const report = await f.call();
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.next).not.toContain("能否拿到");
    expect(report.reply).toBe("");
  } finally {
    await f.close();
  }
});
