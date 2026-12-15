import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advise } from "../src/advisor";
import { type ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { SecretScrubber } from "../src/scrubber";

type Fixture = {
  dialogue: string;
  peers?: string[];
  threadMatch?: "key" | "recent";
};

async function run(fixture: Fixture) {
  const root = await mkdtemp(join(tmpdir(), "pt-advisor-peer-"));
  const repo = join(root, "project");
  await mkdir(repo);
  await writeFile(join(repo, "README.md"), "目标：减少项目误判。\n当前进度：正在核对。\n下一步：核对结果。\n");
  const store = new MainlineStore(join(root, "state.json"));
  const transcript: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex",
      text: "fixture transcript",
      activeThreadId: "current-thread",
      threadMatch: fixture.threadMatch ?? "key",
      recentDialogue: fixture.dialogue,
      peerDialogues: fixture.peers,
    }),
  };
  try {
    return await advise(repo, { appBundle: "com.openai.codex", sessionKey: "exact", advisor: true },
      store.project(repo), {}, [transcript], {}, new SecretScrubber(), fetch, new AbortController().signal);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("peer matching ignores a shared status word when subjects differ", async () => {
  const report = await run({
    dialogue: "user: 导出 CSV\nassistant: 导出检查已完成。",
    peers: ["user: 图标布局\nassistant: 结论：图标检查失败。"],
  });
  expect(report.threadNote).toBeUndefined();
});

test("generic machine and experiment context cannot link unrelated peers", async () => {
  const report = await run({
    dialogue: "user: 比较两种本地加速方案\nassistant: 两种改法都没稳定提速，本机实测第二轮略慢。",
    peers: ["user: 样本实验\nassistant: 本次实验所用的样本尚未从本机记录核实。"],
  });
  expect(report.threadNote).toBeUndefined();
});

test("machine-context variants cannot bridge different subjects", async () => {
  for (const context of ["在本机完成验证", "本机上测试", "从本机导出", "本机记录待核实", "本次测试失败", "同一台设备已完成"]) {
    const report = await run({
      dialogue: "user: 比较两种本地加速方案\nassistant: 两种改法都没稳定提速，本机实测第二轮略慢。",
      peers: [`user: 样本项目\nassistant: ${context}，样本引物尚未核实。`],
    });
    expect(report.threadNote).toBeUndefined();
  }
});

test("different explicit option labels do not link through a shared choice noun", async () => {
  const report = await run({
    dialogue: "user: 比较方案 A\nassistant: 方案 A 已通过。",
    peers: ["user: 比较方案 B\nassistant: 结论：方案 B 已通过。"],
  });
  expect(report.threadNote).toBeUndefined();
});

test("a single shared short context word does not link different subjects", async () => {
  const cases = [
    ["本地渲染变快。", "本地账单尚未同步。"],
    ["首页导出上周完成。", "新头像上周尚未确认。"],
  ] as const;
  for (const [current, peer] of cases) {
    const report = await run({
      dialogue: `user: 当前检查\nassistant: ${current}`,
      peers: [`user: 另一个检查\nassistant: ${peer}`],
    });
    expect(report.threadNote).toBeUndefined();
  }
});

test("an exact repeated conclusion is not shown again", async () => {
  const report = await run({
    dialogue: "user: 核对登录结果。\nassistant: 登录检查已通过。",
    peers: ["user: 核对登录结果。\nassistant: 结论：登录检查已通过。"],
  });
  expect(report.threadNote).toBeUndefined();
});

test("opposite results become an explicit read-only conflict", async () => {
  const report = await run({
    dialogue: "user: 核对导出 CSV。\nassistant: 导出检查已通过。",
    peers: ["user: 核对导出 CSV。\nassistant: 结论：导出检查失败。"],
  });
  expect(report.threadNote).toContain("另一段对话却说");
  expect(report.threadNote).toContain("两次条件可能不同");
  expect(report.threadNote).toContain("导出检查失败");
});

test("a current stop outranks another thread's continuation", async () => {
  const report = await run({
    dialogue: "user: 发布版本先暂停，只讨论，不执行。",
    peers: ["user: 发布版本\nassistant: 结论：继续发布版本。"],
  });
  expect(report.next).toContain("只讨论");
  expect(report.reply).toBe("");
  expect(report.threadNote).toBe("还是按你刚说的，先停一下。");
});

test("a new unanswered user turn cannot borrow the prior assistant topic", async () => {
  const report = await run({
    dialogue: "user: 登录页需要核对。\nassistant: 登录页检查失败。\nuser: 现在先看支付报表。",
    peers: ["user: 登录页\nassistant: 结论：登录页检查失败。"],
  });
  expect(report.progress).toContain("支付报表");
  expect(report.threadNote).toBeUndefined();
});

test("an explicit conflict wins over an earlier same-topic agreement", async () => {
  const report = await run({
    dialogue: "user: 核对导出 CSV。\nassistant: 导出检查已通过。",
    peers: [
      "user: 核对导出 CSV。\nassistant: 结论：导出检查成功。",
      "user: 核对导出 CSV。\nassistant: 结论：导出检查失败。",
    ],
  });
  expect(report.threadNote).toContain("另一段对话却说");
  expect(report.threadNote).toContain("导出检查失败");
  expect(report.threadNote).not.toContain("导出检查成功");
});

test("an unresolved identity never contributes a peer note or current evidence", async () => {
  const report = await run({
    dialogue: "user: 另一个项目发布\nassistant: 发布检查失败。",
    peers: ["user: 另一个项目发布\nassistant: 结论：发布检查失败。"],
    threadMatch: "recent",
  });
  expect(report.threadStatus).toBe("unmatched");
  expect(report.threadNote).toBeUndefined();
  expect(report.evidence.some((entry: { source: string }) => entry.source === "当前对话")).toBe(false);
});

test("a related peer failure remains visible as a blocker", async () => {
  const report = await run({
    dialogue: "user: 登录页面\nassistant: 登录页面尚未验证。",
    peers: ["user: 登录页面\nassistant: 结论：登录页面仍然失败。"],
  });
  expect(report.threadNote).toContain("这里还卡着");
  expect(report.threadNote).toContain("登录页面仍然失败");
});

