import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContextChunk } from "../src/adapters";
import { localBrief, parseBrief } from "../src/brief";
import type { ChainNode } from "../src/chain";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";

const chunk = (id: string, text: string): ContextChunk => ({ id, text });
const node = (label: string, state: ChainNode["state"]): ChainNode => ({ label, state });
const unchanged = {
  status_line: "当前会话正在检查导出",
  next_prompts: ["验证表格导出结果"],
  compact_brief: "检查 CSV 导出。",
  recap_note: "已接通导出流程。",
};
const identity = (value: string) => value;

function expectChain(chain: ChainNode[] | undefined, expectedCurrent: string) {
  expect(chain).toBeDefined();
  const nodes = chain!;
  expect(nodes.length).toBeGreaterThanOrEqual(3);
  expect(nodes.length).toBeLessThanOrEqual(7);
  const current = nodes.findIndex(step => step.state === "current");
  expect(nodes[current]?.label).toBe(expectedCurrent);
  expect(nodes.map(step => step.state)).toEqual(nodes.map((_, index) =>
    index < current ? "done" : index > current ? "next" : "current"));
  for (const { label } of nodes) {
    expect((label.match(/\p{Script=Han}/gu) ?? []).length).toBeLessThanOrEqual(10);
    expect(label).not.toMatch(/[\p{P}/\\]|[a-z][A-Z]/u);
  }
}

test("cloud chain filters invalid labels, keeps seven steps, and uses the last surviving current", () => {
  const input = [
    null, "文字", { label: 42, state: "current" }, { label: "错误状态", state: "finished" },
    node("，… ！", "next"), node("src/rpc.ts", "done"), node("exportData", "current"),
    node("　搭 建 ／、导出。", "next"), node("评估输入", "current"),
    node("核对 RPC /tmp/export.csv 中的 saveReport 【格式】", "done"),
    node("决定输出字段", "next"), node("甲乙丙丁戊己庚辛壬癸𠀀", "current"),
    node("核对不同系统", "done"), node("完善说明", "done"), node("范围外节点", "next"),
  ];
  const parsed = parseBrief({ ...unchanged, chain: input }, identity);
  expect(parsed).toEqual({ ...unchanged, chain: [
    node("搭建导出", "done"), node("评估输入", "done"), node("核对 RPC 中的格式", "done"),
    node("决定输出字段", "done"), node("甲乙丙丁戊己庚辛壬癸", "current"),
    node("核对不同系统", "next"), node("完善说明", "next"),
  ] });
});

test("cloud chain still marks the latest current when it falls beyond the first seven items", () => {
  const steps = Array.from({ length: 10 }, (_, index) => node(`阶段 ${index + 1}`, index === 0 || index === 8 ? "current" : "next"));
  const chain = parseBrief({ ...unchanged, chain: steps }, identity)?.chain;
  expectChain(chain, "阶段 9");
  expect(chain).toHaveLength(7);
  expect(chain?.at(-1)).toEqual(node("阶段 10", "next"));
});

test("cloud chain repairs missing current, gives the draft its label, and allows short chains", () => {
  const chain = [node("接通流程", "done"), node("先验收数据", "done"), node("记录结果", "done"), node("更新说明", "next")];
  expect(parseBrief({ ...unchanged, chain }, identity)?.chain).toEqual([
    node("接通流程", "done"), node("先验收数据", "done"), node("记录结果", "current"), node("更新说明", "next"),
  ]);
  expect(parseBrief({ ...unchanged, chain: [node("确认问题", "next")] }, identity, "请修复 CSV 导出乱码")?.chain)
    .toEqual([node("修复 CSV 导出乱码", "current")]);
});

test("an unusable or scrubbed cloud chain leaves the other brief fields intact", () => {
  for (const chain of [undefined, {}, [], [null, node("！", "done")], [node("fixture-secret", "current")]]) {
    const parsed = parseBrief({ ...unchanged, chain }, value => value.replaceAll("fixture-secret", "[REDACTED]"));
    expect(parsed).toEqual(unchanged);
  }
});

const roadmap = chunk("roadmap", [
  "docs/ROADMAP.md", "# 路线图", "## 阶段一：确定字段（已完成）",
  "## 里程碑二：接通导出", "## 阶段三：修复编码（进行中）",
  "## 步骤四：验证跨平台", "- [ ] 更新帮助文档",
].join("\n"));

test("offline chain follows file stages and uses progress to update their state", () => {
  const progress = chunk("progress", "# 已完成\n- 接通导出\n\n# 待办\n- 发布给试用用户");
  const brief = localBrief([roadmap, progress]);
  expectChain(brief.chain, "修复编码");
  expect(brief.chain).toEqual([
    node("确定字段", "done"), node("接通导出", "done"), node("修复编码", "current"),
    node("验证跨平台", "next"), node("更新帮助文档", "next"), node("发布给试用用户", "next"),
  ]);
});

const session: ContextChunk = {
  ...chunk("codex", "opening_goal: 确定导出格式\nuser: 接通表格导出\nassistant: 导出已接通。\nuser: 修复编码显示"),
  activeThreadId: "export", threadMatch: "key",
};

test("offline chain follows session goals and then the draft without changing suggestion priority", () => {
  const brief = localBrief([session], session);
  expectChain(brief.chain, "修复编码显示");
  expect(brief.chain?.slice(0, 2)).toEqual([node("确定导出格式", "done"), node("接通表格导出", "done")]);
  const draft = chunk("draft", "修复 CSV 导出乱码");
  const drafted = localBrief([draft, session, roadmap], session);
  expectChain(drafted.chain, draft.text);
  expect(drafted.status_line).toBe("正在聊「CSV 导出乱码」");
  expect(drafted.next_prompts[0]).toBe("，先核对现状，再给出可以验证的处理结果");
});

test("offline chain falls back to saved steps before Git and uses Git in chronological order", () => {
  const git = chunk("git", "branch: main\nrecent commits:\nabc123 新增导出功能\n123abc 初始化项目");
  const saved = { repoPath: "/repo", steps: ["整理现有表格", "确定字段映射", "评估导出方案", "核对编码"], source: "manual" as const };
  const withSaved = localBrief([git, session], session, { saved });
  expectChain(withSaved.chain, "修复编码显示");
  expect(withSaved.chain?.slice(1).map(step => step.label)).toEqual(saved.steps);
  const withoutSaved = localBrief([git]);
  expectChain(withoutSaved.chain, "推进 main 分支");
  expect(withoutSaved.chain?.slice(0, 2)).toEqual([node("初始化项目", "done"), node("新增导出功能", "done")]);
});

test("offline chain with no evidence always contains three generic steps", () => {
  const brief = localBrief([]);
  expectChain(brief.chain, "确认下一步要做什么");
  expect(brief.chain).toEqual([
    node("摸清项目现状", "done"), node("确认下一步要做什么", "current"), node("动手做第一件事", "next"),
  ]);
});

test("Precompute publishes and remembers chains through cloud success, invalid chain and cloud failure", async () => {
  const repo = await mkdtemp(join(tmpdir(), "pt-chain-"));
  const mainlines = new MainlineStore(join(repo, "mainlines.json"));
  let response = { ...unchanged, chain: [node("确认导出方向", "done"), node("云端默认节点", "current"), node("核对导出效果", "next")] };
  let fail = false;
  const fetcher = (async () => fail ? new Response(null, { status: 503 })
    : Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] })) as typeof fetch;
  const adapters = [session, roadmap].map(entry => ({ id: entry.id, collect: async () => entry, watchPaths: () => [] }));
  const compute = new Precompute(adapters, { BASE_URL: "https://example.test/v1/", API_KEY: "key" },
    5, 0, fetcher, undefined, mainlines);
  const ctx = { draftText: "修复 CSV 导出乱码" };
  async function ready() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = compute.get(repo, ctx);
      if (result.state === "ready") return result.brief;
      await Bun.sleep(5);
    }
    throw new Error("Brief did not publish");
  }
  try {
    const cloud = await ready();
    expectChain(cloud.chain, ctx.draftText);
    expect(mainlines.get(repo)).toMatchObject({ steps: ["确认导出方向"], source: "history" });
    response = { ...response, chain: [node("更新使用说明", "current")] };
    await Bun.sleep(2);
    compute.refresh(repo, ctx);
    const chainOnly = await ready();
    expect(chainOnly.updated_at).toBeGreaterThan(cloud.updated_at);
    expect(chainOnly.status_line).toBe(cloud.status_line);
    expect(chainOnly.next_prompts).toEqual(cloud.next_prompts);

    response = { ...response, chain: [node("/tmp/bad", "current")] };
    compute.refresh(repo, ctx);
    const repaired = await ready();
    expectChain(repaired.chain, ctx.draftText);
    expect(repaired.chain).toContainEqual(node("确定字段", "done"));
    expect(repaired.status_line).toBe(unchanged.status_line);
    expect(repaired.next_prompts).toEqual(unchanged.next_prompts);
    expect(mainlines.get(repo)).toMatchObject({ steps: ["确认导出方向", "确定字段", "接通导出"], source: "files" });

    fail = true;
    compute.refresh(repo, ctx);
    const offline = await ready();
    expectChain(offline.chain, ctx.draftText);
    expect(offline.status_line).toBe("正在聊「CSV 导出乱码」");
  } finally {
    compute.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("fixed stages use a valid AI selection without uploading the diagram or moving a pinned stage", async () => {
  const repo = await mkdtemp(join(tmpdir(), "pt-map-"));
  const store = new MainlineStore(join(repo, "mainlines.json"));
  const steps = ["规划", "接入数据", "验证"];
  const original = "  仅在本机保存的原图\n └─ 对照";
  store.set(repo, steps, { original });
  let sent = "";
  let position = 2;
  const fetcher = (async (_url, init) => {
    sent = String(init?.body);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ ...unchanged, stage_index: position }) } }] });
  }) as typeof fetch;
  const compute = new Precompute([{ id: session.id, collect: async () => session, watchPaths: () => [] }],
    { BASE_URL: "https://example.test/v1/", API_KEY: "key" }, 5, 0, fetcher, undefined, store);
  async function refresh() {
    compute.refresh(repo);
    for (let i = 0; i < 100; i++) {
      const result = compute.get(repo);
      if (result.state === "ready") return result.brief;
      await Bun.sleep(5);
    }
    throw new Error("No result");
  }
  try {
    expect((await refresh()).chain).toEqual([node(steps[1], "current")]);
    expect(sent).toContain("[fixed_stages]");
    expect(sent).not.toContain("仅在本机保存的原图");
    position = 42;
    expect((await refresh()).chain).not.toEqual([node(steps[1], "current")]);
    store.set(repo, steps, { original, pinned: steps[0] });
    await refresh();
    expect(sent).not.toContain("[fixed_stages]");
    expect(store.get(repo).map).toEqual({ original, pinned: steps[0] });
    expect(store.get(repo).steps).toEqual(steps);
  } finally {
    compute.close();
    await rm(repo, { recursive: true, force: true });
  }
});
