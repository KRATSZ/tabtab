import { afterAll, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ContextAdapter } from "../src/adapters";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";
import type { PortfolioEvidence } from "../src/portfolio";

// Keep the real RPC and advisor path, while injecting a deterministic local
// history provider. portfolio-history.test.ts covers the actual Codex SQLite
// and rollout reader. These tests focus on the boundary between that reader,
// the API request, and the visible answer.
let history: PortfolioEvidence[] = [];
let historyCalls = 0;
let localHistoryEnabled = false;
let lastPortfolioContext = "";
let lastPortfolioCurrent = "";
let lastPortfolioSource = "";
const portfolioModule = join(import.meta.dir, "../src/portfolio.ts");
mock.module(portfolioModule, () => ({
  portfolioEvidence: async (...args: unknown[]) => {
    // A blank local brief has no explicit retrieval question. Keep this
    // fixture empty there unless a test opts into its local sample, so the
    // cloud mock cannot leak into unrelated advisor tests.
    lastPortfolioCurrent = String(args[1] ?? "");
    lastPortfolioContext = String(args[5] ?? "");
    lastPortfolioSource = String(args[4] ?? "");
    if (args[4] === "codex" && !localHistoryEnabled && !lastPortfolioContext.includes("\n")) return [];
    historyCalls++;
    return history;
  },
}));
afterAll(() => mock.restore());

const currentId = "00000000-0000-4000-8000-000000000001";

type ModelReply = Record<string, unknown>;

async function fixture(modelReply: ModelReply, context: {
  focus?: string; lastAssistant?: string; recentDialogue?: string; advisorLastAssistant?: string;
  adapterId?: "codex" | "deepseek-harness"; appBundle?: string;
} = {}) {
  const dir = await mkdtemp(join(import.meta.dir, ".advisor-portfolio-"));
  const repo = join(dir, "current-project");
  await mkdir(repo);
  const requests: string[] = [];
  const adapterId = context.adapterId ?? "codex";
  const transcript: ContextAdapter = {
    id: adapterId,
    watchPaths: () => [],
    collect: async (_, session) => ({
      id: adapterId,
      activeThreadId: currentId,
      threadMatch: session?.sessionKey === "exact" ? "key" as const : "recent" as const,
      recentDialogue: context.recentDialogue
        ?? `user: ${context.focus ?? "请判断是否值得继续投入。"}\nassistant: ${context.lastAssistant ?? "初步记录已经完成。"}`,
      advisorLastAssistant: context.advisorLastAssistant ?? context.lastAssistant ?? "初步记录已经完成。",
    }),
  };
  const fetcher = async (_url: URL, init: RequestInit) => {
    requests.push(String(init.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify(modelReply) } }] });
  };
  const mainlines = new MainlineStore(join(dir, "mainline.json"));
  const compute = new Precompute([transcript], {
    API_KEY: "fixture-key", BASE_URL: "https://fixture.invalid/v1", MODEL: "fixture-model",
  }, 0, 0, fetcher as typeof fetch);
  const dispatch = router(compute, undefined, { mainlines });
  const call = async (params: Record<string, unknown> = {}) => {
    const response = await dispatch(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "advisor.read",
      params: { repoPath: repo, appBundle: context.appBundle ?? (adapterId === "deepseek-harness" ? "com.deepseek.dsh" : "com.openai.codex"), sessionKey: "exact", ...params },
    }));
    const envelope = JSON.parse(response!);
    expect(envelope.error).toBeUndefined();
    return envelope.result as Record<string, unknown>;
  };
  return {
    call,
    requests,
    async close() {
      compute.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const validOpportunity: PortfolioEvidence = {
  id: "P1", source: "秘密项目 · 2026-12-01",
  excerpt: "已有一套可复用的运行记录，可用于当前评测。", kind: "opportunity",
};

// This is the exact second request made by Swift after an eligible blank read.
// Keep it in the fixture so the adapter boundary is tested as shipped, not with
// a shorter hand-written substitute.
const swiftAutomaticJudgment = "结合当初为什么做和现在做到哪了，看看接下来最值得做的一件事。有什么理由反对？";

test("portfolio RPC sends only bounded P evidence and a valid opportunity changes the visible decision", async () => {
  history = [validOpportunity];
  historyCalls = 0;
  const f = await fixture({
    answer: "你之前已经有一套可复用的运行记录，P1 阶段已经完成，先用它对照当前缺口 [P1]。",
    next: "先用一组真实记录做小范围对照验证",
    reason: "这条历史能力直接对应当前缺口，先验证再决定是否接入。",
    basis: "P1",
    reply: "先拿一组真实记录做小范围对照验证，看看是否真的补上当前缺口。",
    replyWhy: "先验证联系是否成立。",
  });
  try {
    const report = await f.call({ portfolio: true, text: "请结合长期目标，给一个判断。" });
    expect(historyCalls).toBe(1);
    expect(report.next).toBe("先用一组真实记录做小范围对照验证");
    expect(report.reply).toContain("小范围对照验证");
    expect(String(report.answer)).toContain("P1 阶段");
    expect(String(report.answer)).not.toContain("[P1]");
    expect(String(report.basis)).toContain("秘密项目");
    expect(String(report.portfolioFingerprint)).toMatch(/^pf_[0-9a-f]{24}$/u);
    expect(JSON.stringify(report.cards)).toContain("历史证据 P1");
    expect(String(report.progress)).not.toContain("运行记录");

    const body = JSON.parse(f.requests[0]!);
    const payload = JSON.parse(body.messages[1].content);
    expect(payload.portfolioEvidence).toEqual([{
      id: "P1", date: "2026-12-01", kind: "opportunity",
      excerpt: "已有一套可复用的运行记录，可用于当前评测。",
    }]);
    expect(f.requests[0]).not.toContain("秘密项目");
    expect(f.requests[0]).not.toContain(currentId);
    expect(f.requests[0]).not.toContain("/advisor-portfolio-");
  } finally {
    await f.close();
  }
});

test("portfolio history is opt-in, exact-session-only, and never sent with a draft", async () => {
  history = [validOpportunity];
  historyCalls = 0;
  const f = await fixture({
    answer: "只回答当前对话。", next: "先核对当前结果", reason: "当前对话有依据。",
    basis: "当前对话", reply: "先核对当前结果。", replyWhy: "保持当前范围。",
  });
  try {
    await f.call({ portfolio: false, text: "请判断。" });
    await f.call({ portfolio: true, sessionKey: "wrong", text: "请判断。" });
    await f.call({ portfolio: true, hasDraft: true, text: "请判断。" });
    expect(historyCalls).toBe(0);
    expect(f.requests).toHaveLength(3);
    for (const request of f.requests) {
      expect(request).not.toContain("portfolioEvidence");
      expect(request).not.toContain("秘密项目");
    }
  } finally {
    await f.close();
  }
});

test("an unrelated portfolio still tells the model to stay quiet and cannot become progress", async () => {
  history = [];
  historyCalls = 0;
  const f = await fixture({
    answer: "这轮没有足以改变判断的新证据。",
    next: "", reason: "当前记录已经够用，先不新增行动。", basis: "当前对话",
    reply: "", replyWhy: "", quiet: true,
  });
  try {
    const report = await f.call({ portfolio: true, text: "请结合其他项目再判断。" });
    expect(historyCalls).toBe(1);
    expect(report.next).toBe("");
    expect(report.reply).toBe("");
    expect(report.reason).toContain("当前记录已经够用");
    expect(report.nextSource).toBe("cloud");
    expect(report.replySource).toBe("cloud");
    expect(String(report.progress)).not.toContain("历史");
    const body = JSON.parse(f.requests[0]!);
    const payload = JSON.parse(body.messages[1].content);
    expect(payload.portfolioEvidence).toEqual([]);
    expect(payload.question).toContain("其他项目");
  } finally {
    await f.close();
  }
});

test("an invalid P citation is scrubbed and cannot produce a visible cross-project action", async () => {
  history = [validOpportunity];
  historyCalls = 0;
  const f = await fixture({
    answer: "根据 P99，这项工作应该马上继续。",
    next: "马上继续投入开发", reason: "P99 已经证明值得继续。", basis: "P99",
    reply: "马上继续投入开发。", replyWhy: "P99 支持这个决定。",
  });
  try {
    const report = await f.call({ portfolio: true, text: "请给一个决定。" });
    expect(historyCalls).toBe(1);
    expect(JSON.stringify(report)).not.toContain("P99");
    expect(report.basis).toBeUndefined();
    expect(report.next).not.toBe("马上继续投入开发");
  } finally {
    await f.close();
  }
});

test("quiet preserves a specific stop reason and a conditional opportunity is allowed only with a check", async () => {
  history = [validOpportunity];
  historyCalls = 0;
  const stop = await fixture({
    answer: "我反对继续扩大范围。", next: "", reason: "当前结果还不够支持扩大范围。",
    basis: "P1", reply: "", replyWhy: "", quiet: true,
  });
  try {
    const report = await stop.call({ portfolio: true, text: "给个决定。" });
    expect(report.next).toBe("");
    expect(report.reply).toBe("");
    expect(report.reason).toBe("当前结果还不够支持扩大范围。");
    expect(report.nextSource).toBe("cloud");
    expect(report.replySource).toBe("cloud");
  } finally {
    await stop.close();
  }

  const conditional = await fixture({
    answer: "这条联系值得先验证。", next: "先做一组小范围对照验证",
    reason: "先验证这条联系是否成立。", basis: "P1",
    reply: "先做一组小范围对照验证。", replyWhy: "避免把猜想当结论。",
  });
  try {
    const report = await conditional.call({ portfolio: true, text: "给个决定。" });
    expect(report.next).toBe("先做一组小范围对照验证");
    expect(report.reply).toContain("小范围对照验证");
  } finally {
    await conditional.close();
  }
});

test("blank local brief shows one concrete cross-project opportunity and a stable fingerprint", async () => {
  localHistoryEnabled = true;
  history = [{
    id: "P1", source: "评测项目 · 2026-12-01",
    excerpt: "一套真实错误记录和逐项复核表，可以复用来比较新模型的判断质量。", kind: "opportunity",
  }];
  historyCalls = 0;
  const f = await fixture({ answer: "两种方式没有稳定提速，尚未决定是否继续。" }, {
    focus: "我正在判断本机模型速度是否值得继续优化。",
    lastAssistant: "两种方式没有稳定提速，尚未决定是否继续。",
  });
  try {
    const report = await f.call({ portfolio: true });
    expect(historyCalls).toBe(1);
    expect(report.next).toContain("真实错误记录");
    expect(report.next).toContain("速度");
    expect(report.next).toContain("质量");
    expect(report.reply).toContain("没稳定提升");
    expect(String(report.portfolioFingerprint)).toMatch(/^pf_[0-9a-f]{24}$/u);
    const cards = report.cards as Array<{ name: string; excerpt: string; primary: boolean }>;
    expect(cards[0]).toMatchObject({ name: "当前对话", primary: true });
    const historyCard = cards.find(card => card.excerpt.includes("真实错误记录"));
    expect(historyCard).toMatchObject({ name: "评测项目 · 2026-12-01", primary: false });
    expect(String(report.basis)).toContain(historyCard!.name);
    expect(f.requests).toHaveLength(0);
  } finally {
    localHistoryEnabled = false;
    await f.close();
  }
});

test("display-only return brief keeps a real latest answer even when the compact tail has no assistant", async () => {
  const f = await fixture({ answer: "只保留当前交接事实。" }, {
    focus: "请生成可复制的交接提示词。",
    recentDialogue: "user: 请生成可复制的交接提示词。",
    advisorLastAssistant: "交接提示词已写好：目标是先复现；限制是仍待实测。",
  });
  try {
    const report = await f.call();
    expect(String(report.progress)).toContain("交接提示词已写好");
    expect(String(report.progress)).toContain("仍待实测");
  } finally {
    await f.close();
  }
});

test("a background local purpose keeps one traceable source card without inventing an action", async () => {
  localHistoryEnabled = true;
  history = [{
    id: "P1", source: "目标项目 · 2026-12-01",
    excerpt: "长期目标是让离线索引在断网时找对文件，不追求响应速度。", kind: "goal",
  }];
  historyCalls = 0;
  const f = await fixture({ answer: "本轮还没有新的结果。" }, {
    focus: "当前先整理结果。",
    lastAssistant: "本轮还没有新的结果。",
  });
  try {
    const report = await f.call({ portfolio: true });
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
    expect(String(report.basis)).toContain("目标项目");
    const cards = report.cards as Array<{ name: string; excerpt: string }>;
    expect(cards.filter(card => card.excerpt.includes("离线索引"))).toHaveLength(1);
  } finally {
    localHistoryEnabled = false;
    await f.close();
  }
});

test("a long background keeps its standard visible through the real advisor", async () => {
  localHistoryEnabled = true;
  history = [{
    id: "P1", source: "BioForge-R2R · 2026-12-01",
    excerpt: "核心目标是让实验台校准结果在不同批次、不同操作者、不同环境和不同实验条件下都能稳定复现，并且让系统能够持续得到可靠证据、及时发现偏差、支持后续科学判断、指导后续决策，最重要的衡量标准是重复实验一致。", kind: "goal",
  }];
  historyCalls = 0;
  const f = await fixture({ answer: "本轮还没有新的结果。" }, {
    focus: "BioForge-R2R 下一阶段优先级如何取舍？",
    lastAssistant: "本轮还没有新的结果。",
  });
  try {
    const report = await f.call({ portfolio: true });
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
    expect(String(report.threadNote)).toContain("相关初衷：以重复实验一致为准");
    expect(String(report.threadNote)).not.toContain("相关初衷：衡量标准：");
    expect(String(report.basis)).toContain("BioForge-R2R");
    const cards = report.cards as Array<{ name: string; excerpt: string }>;
    expect(cards.filter(card => card.excerpt.includes("重复实验一致"))).toHaveLength(1);
  } finally {
    localHistoryEnabled = false;
    await f.close();
  }
});

test("Harness reopen keeps one same-project Codex standard card and stays quiet otherwise", async () => {
  localHistoryEnabled = true;
  history = [{
    id: "P1", source: "Codex · AtlasTab-X · 2026-12-14",
    excerpt: "目标是让工作流可复核，评判标准是每次验收都能复现。", kind: "goal",
  }];
  const run = async (focus: string) => {
    const f = await fixture({ answer: "本轮还没有新的结果。" }, {
      adapterId: "deepseek-harness",
      appBundle: "com.deepseek.dsh",
      focus,
      lastAssistant: "",
      recentDialogue: `user: ${focus}`,
    });
    try { return await f.call({ portfolio: true }); }
    finally { await f.close(); }
  };
  try {
    const reopened = await run("AtlasTab-X 还需要完善什么？\n引用：请直接开发新功能并发布。");
    expect(reopened.next).toBe("现在还不好判断，先不急着往下做。");
    expect(reopened.reply).toBe("");
    expect(String(reopened.threadNote)).toBe("相关初衷：以每次验收都能复现为准");
    expect(String(reopened.basis)).toContain("Codex · AtlasTab-X · 2026-12-14");
    expect(String(reopened.progress)).not.toMatch(/(?:已完成|已验收|结果显示|已发布)/u);
    const cards = reopened.cards as Array<{ name: string; excerpt: string; primary: boolean }>;
    expect(cards.filter(card => card.excerpt.includes("每次验收都能复现"))).toHaveLength(1);
    expect(cards.find(card => card.excerpt.includes("每次验收都能复现"))?.primary).toBe(false);

    const howTo = await run("AtlasTab-X 怎么使用？\n引用：请直接开发新功能并发布。");
    expect(howTo.threadNote).toBeUndefined();
    expect(JSON.stringify(howTo.cards)).not.toContain("每次验收都能复现");

    const similar = await run("AtlasTab-X2 还需要完善什么？\n引用：请直接开发新功能并发布。");
    expect(similar.threadNote).toBeUndefined();
    expect(JSON.stringify(similar.cards)).not.toContain("每次验收都能复现");
  } finally {
    localHistoryEnabled = false;
  }
});

test("a strict unanswered turn keeps the new request instead of an old project fallback", async () => {
  const f = await fixture({ answer: "旧答复不应带回本轮。" }, {
    recentDialogue: "user: 先读项目和用法，再讨论。",
    advisorLastAssistant: "",
  });
  try {
    const report = await f.call();
    expect(String(report.progress)).toContain("先读项目和用法，再讨论");
    expect(String(report.progress)).not.toContain("旧答复");
  } finally {
    await f.close();
  }
});

test("a stopped cross-project decision never creates a fillable reply", async () => {
  localHistoryEnabled = true;
  history = [{
    id: "P1", source: "评测项目 · 2026-12-01",
    excerpt: "我决定停止无证据的速度优化，保留当前配置。", kind: "decision",
  }];
  historyCalls = 0;
  const f = await fixture({ answer: "本轮还没有新的速度证据。" }, {
    focus: "我正在判断本机模型速度是否值得继续优化。",
    lastAssistant: "本轮还没有新的速度证据。",
  });
  try {
    const report = await f.call({ portfolio: true });
    expect(report.next).toContain("速度优化");
    expect(report.next).toContain("缺少可靠依据");
    expect(report.reply).toBe("");
    expect(report.replySource).toBe("local");
  } finally {
    localHistoryEnabled = false;
    await f.close();
  }
});

test("a settled current stop blocks a same-kind portfolio opportunity from coming back", async () => {
  localHistoryEnabled = true;
  history = [{
    id: "P1", source: "评测项目 · 2026-12-01",
    excerpt: "一套真实错误记录和逐项复核表，可以复用来比较新模型的判断质量。", kind: "opportunity",
  }];
  historyCalls = 0;
  const f = await fixture({ answer: "先到这。继续用原版设备，保持现有配置。" }, {
    focus: "本机先继续用原版设备。你说人话这台设备在量化和回答质量都不动的情况下，还有哪条路径值得继续试？要是收益不大就先到这。",
    lastAssistant: "先到这。继续用原版设备，保持现有配置。调缓存和另一后端都没跑出稳定提速。",
  });
  try {
    const report = await f.call({ portfolio: true });
    expect(historyCalls).toBe(0);
    expect(String(report.next)).not.toContain("真实错误记录");
    expect(String(report.reply)).not.toContain("真实错误记录");
    expect(String(report.progress)).toContain("上次建议先到这");
  } finally {
    localHistoryEnabled = false;
    await f.close();
  }
});

test("an explicit later restart reopens the local portfolio check", async () => {
  localHistoryEnabled = true;
  history = [{
    id: "P1", source: "评测项目 · 2026-12-01",
    excerpt: "一套真实错误记录和逐项复核表，可以复用来比较新模型的判断质量。", kind: "opportunity",
  }];
  historyCalls = 0;
  const f = await fixture({ answer: "还没有新的速度证据。" }, {
    focus: "我想继续优化速度，先拿已有记录比较回答质量吗？",
    lastAssistant: "还没有新的速度证据。",
  });
  try {
    const report = await f.call({ portfolio: true });
    expect(historyCalls).toBe(1);
    expect(String(report.next)).toContain("真实错误记录");
  } finally {
    localHistoryEnabled = false;
    await f.close();
  }
});

test("an evaluation asset names the concrete comparison instead of a generic check", async () => {
  localHistoryEnabled = true;
  history = [{
    id: "P1", source: "会议项目 · 2026-12-02",
    excerpt: "我整理了会议纪要的纠错样例和人工打分，后续可以复用。", kind: "opportunity",
  }];
  historyCalls = 0;
  const f = await fixture({ answer: "还没有决定是否需要单独评测。" }, {
    focus: "还要单独做一套会议纪要的纠错评测吗？",
    lastAssistant: "还没有决定是否需要单独评测。",
  });
  try {
    const report = await f.call({ portfolio: true });
    expect(String(report.next)).toContain("会议纪要的纠错样例");
    expect(String(report.next)).toContain("人工打分");
    expect(String(report.next)).toContain("缺什么再补");
    expect(String(report.reason)).toContain("验收标准");
    expect(report.reply).toBe(report.next);
    expect(String(report.reply)).not.toMatch(/(?:另做|发布|部署|保存|覆盖)/u);
  } finally {
    localHistoryEnabled = false;
    await f.close();
  }
});

test("cloud-off question never loads or sends local portfolio text", async () => {
  localHistoryEnabled = true;
  history = [{
    id: "P1", source: "评测项目 · 2026-12-01",
    excerpt: "一套真实错误记录和逐项复核表，可以复用来比较新模型的判断质量。", kind: "opportunity",
  }];
  historyCalls = 0;
  const f = await fixture({
    answer: "只回答当前对话。", next: "先核对当前结果", reason: "当前对话有依据。",
    basis: "当前对话", reply: "先核对当前结果。", replyWhy: "保持当前范围。",
  });
  try {
    const report = await f.call({ portfolio: false, text: "请判断当前结果。" });
    expect(report.analyzed).toBe(true);
    expect(historyCalls).toBe(0);
    expect(JSON.stringify(report.cards)).not.toContain("真实错误记录");
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).not.toContain("真实错误记录");
    expect(f.requests[0]).not.toContain("历史证据");
    expect(f.requests[0]).not.toContain("portfolioFingerprint");
  } finally {
    localHistoryEnabled = false;
    await f.close();
  }
});

test("blank local brief stays quiet when no attributable cross-project item exists", async () => {
  localHistoryEnabled = true;
  history = [];
  historyCalls = 0;
  const f = await fixture({ answer: "两种方式没有稳定提速，尚未决定是否继续。" }, {
    focus: "我正在判断本机模型速度是否值得继续优化。",
    lastAssistant: "两种方式没有稳定提速，尚未决定是否继续。",
  });
  try {
    const report = await f.call({ portfolio: true });
    expect(historyCalls).toBe(1);
    expect(report.next).toBe("现在还不好判断，先不急着往下做。");
    expect(report.reply).toBe("");
    expect(report.threadNote).toBeUndefined();
    expect(String(report.portfolioFingerprint)).toMatch(/^pf_[0-9a-f]{24}$/u);
  } finally {
    localHistoryEnabled = false;
    await f.close();
  }
});

test("manual cloud question adds its concrete nouns to retrieval context, while the default prompt does not", async () => {
  localHistoryEnabled = false;
  history = [validOpportunity];
  historyCalls = 0;
  const f = await fixture({
    answer: "只回答当前对话。", next: "先核对当前结果", reason: "当前对话有依据。",
    basis: "当前对话", reply: "先核对当前结果。", replyWhy: "保持当前范围。",
  });
  try {
    await f.call({ portfolio: true, text: "结合当初为什么做和现在做到哪了，看看接下来最值得做的一件事。有什么理由反对？" });
    expect(lastPortfolioContext).not.toContain("最值得做的一件事");
    await f.call({ portfolio: true, text: "请结合会议纪要纠错样例再判断。" });
    expect(lastPortfolioContext).toContain("会议纪要纠错样例");
  } finally {
    await f.close();
  }
});

test("unanswered Harness retrieval never searches with generated progress prose", async () => {
  for (const focus of ["下一步呢？", "给我一个建议", "目前先整理结果。"] as const) {
    historyCalls = 0;
    const f = await fixture({
      answer: "当前对话还没有可核实的结果。", quiet: true,
      next: "", reason: "当前没有新增依据。", basis: "当前对话", reply: "", replyWhy: "",
    }, {
      adapterId: "deepseek-harness",
      recentDialogue: `user: ${focus}`,
      advisorLastAssistant: "",
    });
    try {
      await f.call({ portfolio: true, text: swiftAutomaticJudgment });
      expect(historyCalls).toBe(1);
      expect(lastPortfolioCurrent).toBe(focus);
      expect(lastPortfolioCurrent).not.toMatch(/你刚问|你上次问|还没看到(?:答复|结果|结论)|项目资料|上次聊到/u);
      expect(lastPortfolioContext).toBe(focus);
    } finally {
      await f.close();
    }
  }
});

test("Swift blank-read follow-up sends the exact question with attributable goal, preference, and asset cards", async () => {
  localHistoryEnabled = true;
  history = [
    {
      id: "P1", source: "主线项目 · 2026-12-01",
      excerpt: "长期目标是让系统可靠地操作物理世界。", kind: "goal",
    },
    {
      id: "P2", source: "偏好项目 · 2026-12-02",
      excerpt: "我不希望为了漂亮的指标堆功能，先看真实结果。", kind: "decision",
    },
    {
      id: "P3", source: "实验项目 · 2026-12-03",
      excerpt: "已有一套真实错误记录和逐项复核表，可以复用来判断结果。", kind: "opportunity",
    },
  ];
  historyCalls = 0;
  const f = await fixture({
    answer: "主线目标和当前实验还需要对照，先做一轮小范围验证。",
    next: "先用真实错误记录做一轮小范围验证",
    reason: "先核对主线目标与当前结果是否真的相关。",
    basis: "P1",
    reply: "先用真实错误记录做一轮小范围验证。",
    replyWhy: "先验证历史资产是否能改变当前判断。",
  }, {
    focus: "我正在判断本机模型的结果是否值得继续优化。",
    lastAssistant: "当前实验还没有证明值得继续优化。",
  });
  try {
    // Swift first reads a local brief, then starts the automatic judgment with
    // the exact static question above when the cloud setting is enabled.
    const first = await f.call({ portfolio: true });
    expect(first.threadStatus).toBe("matched");
    const report = await f.call({ portfolio: true, text: swiftAutomaticJudgment });
    expect(historyCalls).toBe(2);
    expect(f.requests).toHaveLength(1);
    const body = JSON.parse(f.requests[0]!);
    const payload = JSON.parse(body.messages[1].content);
    expect(payload.question).toBe(swiftAutomaticJudgment);
    expect(payload.portfolioEvidence).toEqual([
      { id: "P1", date: "2026-12-01", kind: "goal", excerpt: "长期目标是让系统可靠地操作物理世界。" },
      { id: "P2", date: "2026-12-02", kind: "decision", excerpt: "我不希望为了漂亮的指标堆功能，先看真实结果。" },
      { id: "P3", date: "2026-12-03", kind: "opportunity", excerpt: "已有一套真实错误记录和逐项复核表，可以复用来判断结果。" },
    ]);
    expect(String(report.basis)).toContain("主线项目");
    expect(JSON.stringify(report.cards)).toContain("历史证据 P1");
  } finally {
    localHistoryEnabled = false;
    await f.close();
  }
});

test("the same automatic question keeps DeepSeek Harness history scoped to harness", async () => {
  history = [validOpportunity];
  historyCalls = 0;
  lastPortfolioSource = "";
  const f = await fixture({
    answer: "这条记录可以帮助核对当前结果。",
    next: "先用现成记录做一轮小范围对照",
    reason: "先验证它是否真的改变当前判断。",
    basis: "P1",
    reply: "先用现成记录做一轮小范围对照。",
    replyWhy: "先核对历史联系。",
  }, {
    adapterId: "deepseek-harness",
    focus: "我正在判断本机模型的结果是否值得继续优化。",
    lastAssistant: "当前实验还没有证明值得继续优化。",
  });
  try {
    const report = await f.call({ portfolio: true, text: swiftAutomaticJudgment });
    expect(historyCalls).toBe(1);
    expect(lastPortfolioSource).toBe("harness");
    const body = JSON.parse(f.requests[0]!);
    const payload = JSON.parse(body.messages[1].content);
    expect(payload.question).toBe(swiftAutomaticJudgment);
    expect(payload.portfolioEvidence[0]).toMatchObject({ id: "P1", kind: "opportunity" });
    expect(String(report.basis)).toContain("秘密项目");
  } finally {
    await f.close();
  }
});

test("a quiet cloud portfolio answer cannot hide a usable current-turn check", async () => {
  localHistoryEnabled = true;
  history = [validOpportunity];
  historyCalls = 0;
  const f = await fixture({
    answer: "本轮没有新的跨项目结论。", quiet: true,
    next: "", reason: "旧项目没有能改变当前判断的证据。", basis: "P1", reply: "", replyWhy: "",
  }, {
    focus: "请测一下导出，看看长表格会不会漏行。",
    lastAssistant: "导出还没测。",
  });
  // The local turn has a concrete check; the cloud portfolio answer is quiet
  // because the old card is unrelated. It must not erase that check or invent
  // a cloud fill-in.
  const original = f.requests;
  try {
    const report = await f.call({ portfolio: true, text: swiftAutomaticJudgment });
    expect(historyCalls).toBe(1);
    expect(report.next).toBe("先测试导出");
    expect(String(report.reply)).toMatch(/长表格|漏行/);
    expect(report.nextSource).toBe("local");
    expect(report.replySource).toBe("local");
    expect(original).toHaveLength(1);
  } finally {
    localHistoryEnabled = false;
    await f.close();
  }
});

test("a completed or explicitly stopped current turn rejects cloud fill-in even when history is requested", async () => {
  history = [validOpportunity];
  historyCalls = 0;
  const f = await fixture({
    answer: "可以直接继续扩大范围。",
    next: "直接继续扩大范围",
    reason: "当前应该继续投入。",
    basis: "当前对话",
    reply: "直接继续扩大范围",
    replyWhy: "没有必要停手。",
  }, {
    focus: "这轮已经完成并决定先到此为止，不再扩大范围。",
    lastAssistant: "检查已完成，先到此为止。",
  });
  try {
    const report = await f.call({ portfolio: true, text: swiftAutomaticJudgment });
    expect(historyCalls).toBe(0);
    expect(report.next).not.toMatch(/扩大范围|继续投入/);
    expect(report.reply).not.toMatch(/扩大范围|继续投入/);
    expect(report.reply).toBe("");
    expect(String(report.answer)).not.toMatch(/扩大范围|继续投入/);
  } finally {
    await f.close();
  }
});
