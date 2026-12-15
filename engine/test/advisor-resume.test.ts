import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

async function fixture(answer: string, session: Record<string, unknown> = {}, peers: string[] = [], projectText = "") {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-resume-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  const store = new MainlineStore(join(dir, "state.json"));
  const transcript: ContextAdapter = {
    id: "codex", watchPaths: () => [], collect: async (_, hint) => ({
      id: "codex", activeThreadId: "thread", threadMatch: hint?.sessionKey === "exact" ? "key" : "recent",
      text: "fixture transcript",
      ...(hint?.sessionKey === "exact" ? {
        recentDialogue: `user: 请判断\nassistant: ${answer}`,
        advisorLastAssistant: answer,
        ...(peers.length ? { peerDialogues: peers } : {}),
      } : {}),
    }),
  };
  const projectAdapter: ContextAdapter = {
    id: "progress", watchPaths: () => [], collect: async () => ({
      id: "progress", text: projectText,
    }),
  };
  const compute = new Precompute([transcript, ...(projectText ? [projectAdapter] : [])], {}, 0, 0);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async () => {
    const response = await dispatch(JSON.stringify({ jsonrpc: "2.0", method: "advisor.read",
      params: { repoPath: repo, appBundle: "com.openai.codex", sessionKey: "exact", ...session }, id: 1 }));
    return JSON.parse(response!).result;
  };
  return { call, async [Symbol.asyncDispose]() {
    compute.close();
    await rm(dir, { recursive: true, force: true });
  } };
}

test("strict local answer keeps a decisive middle fact and its concrete proposal", async () => {
  const answer = "背景说明".repeat(480)
    + "\n已完成登录检查，导出尚未测试。\n我的建议：先测试导出，因为它还没有结果。\n"
    + "补充说明".repeat(220);
  await using f = await fixture(answer);
  const report = await f.call();
  expect(report.progress).toMatch(/导出|登录/);
  expect(report.next).toMatch(/导出/);
  expect(report.next).not.toContain("现在还不好判断");
  expect(report.reason).not.toContain("还没定");
});

test("an unfinished window test outranks build success without suggesting replacement", async () => {
  await using f = await fixture("构建已通过，但尚未完成窗口测试，也没有替换旧版本。" );
  const report = await f.call();
  expect(report.next).toMatch(/窗口.*测试|测试.*窗口/);
  expect(report.next).not.toContain("替换");
  expect(report.reply).not.toContain("替换");
});

test("an explicit stop proposal does not fall through to an undecided fallback", async () => {
  await using f = await fixture("当前结果已收到。建议先暂停发布，因为回执还没核对。" );
  const report = await f.call();
  expect(report.next).toMatch(/暂停发布/);
  expect(report.reason).not.toContain("还没定");
});

test("a concrete repair proposal after a failure becomes a bounded reproduction check", async () => {
  await using f = await fixture("切回后恢复上次回答失败。我的建议：先解决记忆问题。");
  const report = await f.call();
  expect(report.next).toContain("复现记忆问题");
  expect(report.next).toContain("哪一步");
  expect(report.reply).toContain("复现");
  expect(report.reply).toContain("切回");
  expect(report.reply).toContain("上次回答");
  expect(report.reply).toContain("失败");
  expect(report.reply).toContain("哪一步出了问题");
  expect(report.reply).not.toMatch(/草稿(?:也)?(?:丢失|消失|不见)/u);
});

test("a high-confidence peer conflict gets one private, read-only version check", async () => {
  await using f = await fixture("登录检查已通过。", {}, ["user: 登录检查\nassistant: 登录检查失败。"]);
  const report = await f.call();
  expect(report.next).toBe("先核对两次检查的版本和条件");
  expect(report.reply).toBe("先核对两次检查的版本和条件，告诉我哪条结论还能用。");
  expect(report.reply).not.toContain("登录检查失败");
});

test("an excluded assistant section cannot fall back into local progress", async () => {
  await using f = await fixture([
    "# 验收标准",
    "- 已完成登录检查。",
    "## 历史命令",
    "运行 `bun run publish`",
  ].join("\n"), {}, [], "- [ ] 发布旧版本\n- [ ] 运行历史命令");
  const report = await f.call();
  expect(report.progress).toContain("没有可核实的进度");
  expect(report.progress).not.toContain("已完成登录检查");
  expect(report.next).toBe("现在还不好判断，先不急着往下做。");
  expect(report.next).not.toContain("发布旧版本");
  expect(report.next).not.toContain("bun run publish");
  expect(report.reply).not.toContain("bun run publish");
});

