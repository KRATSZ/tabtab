import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

type CloudResult = {
  answer: string;
  next: string;
  reason: string;
  basis?: string;
  reply?: string;
  replyWhy?: string;
  progress?: string;
  decision?: string;
};

type FixtureOptions = {
  focus: string;
  answer: string;
  cloud: CloudResult;
  text?: string;
};

async function fixture(options: FixtureOptions) {
  const dir = await mkdtemp(join(tmpdir(), "pt-advisor-cloud-priority-"));
  const repo = join(dir, "project");
  await mkdir(repo);
  await writeFile(join(repo, "README.md"), "项目旧资料：全部检查通过，下一步直接交付。\n");
  const calls: string[] = [];
  const transcript: ContextAdapter = {
    id: "codex",
    watchPaths: () => [],
    collect: async () => ({
      id: "codex",
      text: "fixture transcript",
      activeThreadId: "thread",
      threadMatch: "key" as const,
      recentDialogue: `user: ${options.focus}\nassistant: ${options.answer}`,
      advisorLastAssistant: options.answer,
    }),
  };
  const fetcher = async (_url: URL, init: RequestInit) => {
    calls.push(String(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify(options.cloud) } }] });
  };
  const store = new MainlineStore(join(dir, "mainline.json"));
  const compute = new Precompute([transcript], {
    API_KEY: "fixture-key", BASE_URL: "https://fixture.invalid/v1", MODEL: "fixture",
  }, 0, 0, fetcher as typeof fetch);
  const dispatch = router(compute, undefined, { mainlines: store });
  const call = async () => {
    const response = await dispatch(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "advisor.read",
      params: {
        repoPath: repo,
        appBundle: "com.openai.codex",
        sessionKey: "exact",
        text: options.text ?? "再判断",
      },
    }));
    const envelope = JSON.parse(response!);
    expect(envelope.error).toBeUndefined();
    return envelope.result;
  };
  return {
    call,
    calls,
    async close() {
      compute.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("matched current gap beats an old README claim of success", async () => {
  const f = await fixture({
    focus: "要不要继续投入开发？",
    answer: "付费意愿尚未验证。",
    cloud: {
      answer: "可以马上继续投入开发。",
      next: "直接继续投入开发",
      reason: "项目旧资料写着全部通过。",
      basis: "README.md",
      reply: "直接继续投入开发",
      replyWhy: "条件已经足够。",
      progress: "全部通过。",
    },
  });
  try {
    const report = await f.call();
    expect(f.calls).toHaveLength(1);
    expect(report.progress).toContain("尚未验证");
    expect(report.progress).not.toContain("全部通过");
    expect(report.next).not.toBe("直接继续投入开发");
    expect(report.reply).not.toBe("直接继续投入开发");
    expect(report.reason).not.toContain("旧资料");
    expect(report.basis).toBeUndefined();
    expect(report.answer).not.toContain("马上继续投入开发");
  } finally {
    await f.close();
  }
});

test("an unrelated cloud discussion cannot replace a current verification gap", async () => {
  const f = await fixture({
    focus: "给个决定",
    answer: "缺少同批记录，完整性尚未验证。",
    cloud: {
      answer: "请继续讨论。",
      next: "请继续讨论",
      reason: "先继续讨论",
      basis: "当前对话",
      reply: "请继续讨论",
      replyWhy: "还可以继续讨论。",
    },
  });
  try {
    const report = await f.call();
    expect(report.next).not.toBe("请继续讨论");
    expect(report.reply).not.toBe("请继续讨论");
    expect(report.reason).not.toBe("先继续讨论");
    expect(report.basis).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("a cloud proposal cannot save a direct delivery decision over a current gap", async () => {
  const f = await fixture({
    focus: "现在能否整理路线图？",
    answer: "完整性尚未验证。",
    text: "整理路线图",
    cloud: {
      answer: "可以直接发布。",
      next: "直接发布",
      reason: "当前可以推进。",
      basis: "当前对话",
      reply: "直接发布",
      replyWhy: "可以执行。",
      decision: "直接发布",
    },
  });
  try {
    const report = await f.call();
    expect(report.proposal).toBeUndefined();
    expect(report.next).not.toBe("直接发布");
    expect(report.reply).not.toBe("直接发布");
  } finally {
    await f.close();
  }
});

test("a current-source read-only check remains usable in cloud mode", async () => {
  const f = await fixture({
    focus: "再判断",
    answer: "登录检查已通过。",
    cloud: {
      answer: "可以先核对新回执。",
      next: "先核对新回执",
      reason: "当前对话已有结果，只补一项核对。",
      basis: "当前对话",
      reply: "请先核对新回执",
      replyWhy: "补充当前结果。",
    },
  });
  try {
    const report = await f.call();
    expect(report.next).toBe("先核对新回执");
    expect(report.reply).toBe("请先核对新回执");
    expect(report.nextSource).toBe("cloud");
    expect(report.replySource).toBe("cloud");
    expect(report.progress).toContain("登录检查已通过");
  } finally {
    await f.close();
  }
});
