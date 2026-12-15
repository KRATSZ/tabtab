import { join } from "node:path";
import { readdir, writeFile } from "node:fs/promises";
import { characterBigramSimilarity } from "../src/brief";
import type { Arm, EvalCase, EvalResult, ScoredRun } from "./run";

const arms = ["baseline", "ablation", "full"] as const;
const names: Record<Arm, string> = { baseline: "旧版 HEAD", ablation: "新版消融", full: "新版完整" };
const mean = (values: number[]) => values.length ? values.reduce((total, value) => total + value, 0) / values.length : 0;
const fmt = (n: number) => n.toFixed(2);
const pct = (n: number) => (n * 100).toFixed(1) + "%";
const show = (text: string) => text.trim().split("\n").map(line => "> " + line).join("\n");

function measures(run: ScoredRun, arm: Arm) {
  const prompts = run.generations[arm].judgedPrompts ?? run.generations[arm].prompts;
  const scores = run.scores.filter(score => score.arm === arm);
  return {
    count: prompts.length,
    length: mean(prompts.map(text => [...text].length)),
    fit: mean(scores.map(score => score.fit)),
    match: mean(scores.map(score => Number(score.fit === 2))),
    sendable: mean(scores.map(score => score.sendable)),
    best: Math.max(0, ...scores.map(score => score.fit)),
  };
}

function averages(cases: EvalCase[], runs: ScoredRun[], arm: Arm) {
  const caseMeans = cases.map(item => {
    const samples = runs.filter(run => run.caseId === item.id).map(run => measures(run, arm));
    const withPrompts = samples.filter(sample => sample.count);
    return {
      count: mean(samples.map(row => row.count)),
      length: withPrompts.length ? mean(withPrompts.map(row => row.length)) : undefined,
      fit: withPrompts.length ? mean(withPrompts.map(row => row.fit)) : undefined,
      match: withPrompts.length ? mean(withPrompts.map(row => row.match)) : undefined,
      sendable: withPrompts.length ? mean(withPrompts.map(row => row.sendable)) : undefined,
      best: mean(samples.map(row => row.best)),
    };
  });
  const averageAvailable = (key: "length" | "fit" | "match" | "sendable") => {
    const available = caseMeans.flatMap(row => row[key] ?? []);
    return available.length ? mean(available) : undefined;
  };
  return {
    count: mean(caseMeans.map(row => row.count)),
    length: averageAvailable("length"),
    fit: averageAvailable("fit"),
    match: averageAvailable("match"),
    sendable: averageAvailable("sendable"),
    best: mean(caseMeans.map(row => row.best)),
  };
}

const headers = [
  "| 组别 | 场景 | 有效条数 | 平均字数 | 意图均分 / 2 | 贴题率（2 分） | 可直接发送率 | 最佳一条 / 2 |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
];
const metric = (value: number | undefined, format = fmt) => value === undefined ? "—" : format(value);

const previousFilename = "2026-12-11T10-08-09.661Z.json";

function row(name: string, count: number, m: ReturnType<typeof averages>) {
  return `| ${name} | ${count} | ${fmt(m.count)} | ${metric(m.length)} | ${metric(m.fit)} | ${metric(m.match, pct)} | ${metric(m.sendable, pct)} | ${fmt(m.best)} |`;
}

function table(subset: EvalCase[], result: EvalResult, previous?: EvalResult) {
  return [
    ...headers,
    ...(previous ? [row("上一轮完整组", previous.cases.length, averages(previous.cases, previous.runs, "full"))] : []),
    ...arms.map(arm => row(names[arm], subset.length, averages(subset, result.runs, arm))),
  ].join("\n");
}

function example(item: EvalCase, runs: ScoredRun[], descending: boolean) {
  const samples = runs.filter(run => run.caseId === item.id);
  const gap = (run: ScoredRun) => measures(run, "full").best - measures(run, "baseline").best;
  const gapFit = (run: ScoredRun) => measures(run, "full").fit - measures(run, "baseline").fit;
  const [selected] = samples.sort((a, b) => (descending ? -1 : 1) * (gap(a) - gap(b) || gapFit(a) - gapFit(b)));
  const groups = (["baseline", "full"] as const).map(arm => {
    const scores = selected.scores.filter(score => score.arm === arm);
    const suggestions = selected.generations[arm].prompts.map(text => {
      const score = scores.find(score => score.text === text)!;
      return `- ${text} （意图 ${score.fit}/2，可发送 ${score.sendable}/1）`;
    });
    return [`**${names[arm]}**`, suggestions.join("\n") || "本次清洗后保留 0 条。"].join("\n\n");
  });
  const full = averages([item], samples, "full");
  const baseline = averages([item], samples, "baseline");
  const signed = (value: number) => (value > 0 ? "+" : "") + fmt(value);
  return [
    `### ${item.id} · ${item.category}`,
    `三次最佳建议均分差 ${signed(full.best - baseline.best)}，意图均分差 ${signed((full.fit ?? 0) - (baseline.fit ?? 0))}。下列为第 ${selected.repeat} 次的原文。`,
    "**用户实际下一句**", show(item.actualNext), ...groups,
  ].join("\n\n");
}

const original = (cases: EvalCase[]) => cases.filter(item => Number(item.id) <= 18);
const withoutDraft = (cases: EvalCase[]) => cases.filter(item => item.category === "无草稿");
const newCases = (cases: EvalCase[]) => cases.filter(item => Number(item.id) > 18);

function roundTables(result: EvalResult, previous: EvalResult, round: number) {
  const { cases } = result;
  return [
    `## 第 ${round} 轮`,
    `${result.change}。[原始数据](results/${result.timestamp}.json)`,
    "### 原 18 条",
    table(original(cases), result, previous),
    "### 无草稿 11 条",
    table(withoutDraft(cases), result),
    "### 新增无草稿 8 条",
    table(newCases(cases), result),
  ];
}

function conclusions(results: EvalResult[], previous: EvalResult) {
  const latest = results.at(-1)!;
  const originalFull = averages(original(latest.cases), latest.runs, "full");
  const originalPrevious = averages(previous.cases, previous.runs, "full");
  const noDraft = withoutDraft(latest.cases);
  const originalNoDraft = withoutDraft(original(latest.cases));
  const current = averages(noDraft, latest.runs, "full");
  const currentOriginal = averages(originalNoDraft, latest.runs, "full");
  const previousOriginal = averages(withoutDraft(previous.cases), previous.runs, "full");
  const base = averages(noDraft, latest.runs, "baseline");
  const ablation = averages(noDraft, latest.runs, "ablation");
  const reached = current.match !== undefined && current.match >= 0.15;
  const perRound = results.map((result, index) => `第 ${index + 1} 轮 ${metric(averages(withoutDraft(result.cases), result.runs, "full").match, pct)}`);
  return [
    `最新一轮原 18 条的完整组贴题率为 ${metric(originalFull.match, pct)}，上一轮为 ${metric(originalPrevious.match, pct)}。原 3 条无草稿的完整组贴题率为 ${metric(currentOriginal.match, pct)}，上一轮为 ${metric(previousOriginal.match, pct)}。`,
    `11 条无草稿的完整组贴题率为${perRound.join("、")}。最新一轮${reached ? "达到" : "未达到"} 15%，同轮 HEAD 为 ${metric(base.match, pct)}，消融组为 ${metric(ablation.match, pct)}。完整组最佳一条的平均分为 ${fmt(current.best)} / 2。`,
    ...(results.length >= 3 ? ["本批交付采用第 1 轮提示词。它在 11 条无草稿上的贴题率最高，为 11.6%，原 3 条无草稿为 7.4%。原 18 条整体为 11.7%，低于历史完整组的 12.3%。两轮调整均未达到 15%。"] : []),
    "这些数据来自 26 个会话回放，由单一模型裁判。8 条新增场景侧重问句、选项或失败，也保留两条平淡收尾。回放用历史对话重建可见区，原 18 条只使用上次保存的文本，部分回复结尾在上次采样时已经截断。新增 8 条收集了回复末尾和更长的近几轮对话，未重建当时的 Git 状态。",
  ];
}

const continuationHeading = "## 续写模式评估";
const replaceFilename = "2026-12-11T11-19-25.941Z.json";
const models = ["deepseek-flash", "deepseek-v4-pro"];

function similarity(cases: EvalCase[], result: EvalResult, judged = false) {
  const groups = result.runs.filter(run => cases.some(item => item.id === run.caseId))
    .map(({ generations: { full } }) => judged ? full.judgedPrompts ?? full.prompts : full.prompts);
  const pairs = groups.flatMap(prompts => prompts.flatMap((text, index) =>
    prompts.slice(index + 1).map(other => characterBigramSimilarity(text, other))));
  return pairs.length ? `${fmt(mean(pairs))}（${pairs.length} 对）` : "无候选对";
}

function modelRow(model: string, result: EvalResult | undefined) {
  if (!result) return `| ${model} | 待测 | — | — | — | — | — |`;
  const score = averages(result.cases, result.runs, "full");
  const full = result.runs.map(run => run.generations.full);
  const elapsed = full.flatMap(generation => generation.elapsedMs ?? []);
  const requests = full.flatMap(generation => generation.requestMs ?? []);
  const seconds = (values: number[]) => values.length ? fmt(mean(values) / 1000) + " 秒" : "—";
  return `| ${model} | ${result.cases.length} | ${metric(score.match, pct)} | ${metric(score.fit)} | ${fmt(score.best)} | ${seconds(elapsed)} | ${seconds(requests)} |`;
}

async function writeContinuationReport(result: EvalResult) {
  const directory = join(import.meta.dir, "results");
  const previous = await Bun.file(join(directory, replaceFilename)).json() as EvalResult;
  const files = (await readdir(directory)).filter(file => file.endsWith(".json") && !file.endsWith(".partial.json"));
  const latest = new Map<string, EvalResult>();
  for (const file of files.sort()) {
    const run = await Bun.file(join(directory, file)).json() as EvalResult;
    if (run.draftMode === "continue") latest.set(run.generationModel, run);
  }
  latest.set(result.generationModel, result);
  const flash = latest.get(models[0]);
  const pro = latest.get(models[1]);
  const before = previous.cases.filter(item => item.category === "有半句草稿");
  const oldFit = averages(before, previous.runs, "full").fit;
  const newFit = flash && averages(before, flash.runs, "full").fit;
  const comparison = newFit === undefined || oldFit === undefined ? ""
    : `同用 flash 的 6 条 full 意图均分从 ${fmt(oldFit)} 变为 ${fmt(newFit)}。`;
  const flashAll = flash && averages(flash.cases, flash.runs, "full");
  const proAll = pro && averages(pro.cases, pro.runs, "full");
  const overall = flashAll && proAll
    ? `32 条场景中，flash 和 v4-pro 的意图均分分别为 ${metric(flashAll.fit)} 和 ${metric(proAll.fit)}，最佳一条分别为 ${fmt(flashAll.best)} 和 ${fmt(proAll.best)}。` : "";
  const compare = [[previous, "上一轮 replace · flash"], [flash, "本轮续写 · flash"], [pro, "本轮续写 · v4-pro"]] as const;
  const long = before.filter(item => item.id === "32");
  const section = [
    continuationHeading,
    "场景 27–32 的草稿是金标准原句的前 30%–50%。本轮 full 用桌面端拼接规则还原「原草稿 + 补充」再盲评，其他含草稿的 full 场景采用同一口径。上一轮 replace 的 full 用模型生成的整句评分。裁判量表不变。生成温度均为 0.25，每组每场景生成 3 次。这里只统计清洗后的云端建议。",
    "### 6 条半句草稿 · full",
    [...headers, ...compare.flatMap(([run, label]) => run ? [row(label, before.length, averages(before, run.runs, "full"))] : [])].join("\n"),
    [
      "| 场景 | replace · flash 意图均分 | 续写 · flash 意图均分 | 续写 · v4-pro 意图均分 |",
      "| --- | ---: | ---: | ---: |",
      ...before.map(item => `| ${item.id} | ${compare.map(([run]) => metric(run && averages([item], run.runs, "full").fit)).join(" | ")} |`),
    ].join("\n"),
    "### 建议相似度",
    "去标点和空白，逐次计算同组有效候选两两之间的字符 bigram Jaccard 相似度，再汇总均值。场景 32 是本数据集中最长的草稿（63 字）。显示文本按 HUD 里的建议计算，同时给出场景 32 按实际送裁判的整句算出的数值。",
    [
      "| full 组 | 场景 32 显示文本 | 场景 32 评分整句 | 6 条半句草稿显示文本 |",
      "| --- | ---: | ---: | ---: |",
      ...compare.flatMap(([run, label]) => run ? [
        `| ${label} | ${similarity(long, run)} | ${similarity(long, run, true)} | ${similarity(before, run)} |`,
      ] : []),
    ].join("\n"),
    "### 全部 32 条 · full",
    "平均生成耗时包括请求准备、清洗和重试等待。平均 API 延迟从发出生成请求计到读完响应，按每次 HTTP 尝试计，均不包括裁判调用和并发排队。",
    [
      "| 生成模型 | 场景 | 贴题率（2 分） | 意图均分 / 2 | 最佳一条 / 2 | 平均生成耗时 | 平均 API 延迟 |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...models.map(model => modelRow(model, latest.get(model))),
    ].join("\n"),
    `结论。${comparison}${overall} 场景 32 的显示文本相似度下降，拼回共同的草稿后差距缩小。草稿断在词中间时，保留原样并插入标点仍可能读不顺。同一模型当裁判可能偏向自己，本轮裁判也是 deepseek-v4-pro。`,
    "原始数据。"
      + compare.flatMap(([run, label]) => run ? [`[${label}](results/${run.timestamp}.json)`] : []).join("、") + "。",
  ].join("\n\n") + "\n";
  const path = join(import.meta.dir, "REPORT.md");
  const report = await Bun.file(path).text();
  const start = report.indexOf("\n" + continuationHeading + "\n");
  const end = start < 0 ? -1 : report.indexOf("\n## ", start + 1);
  await writeFile(path, start < 0 ? report + "\n" + section
    : report.slice(0, start + 1) + section + (end < 0 ? "" : report.slice(end)));
}

async function writeContinuationFixReport(result: EvalResult) {
  const path = join(import.meta.dir, "REPORT.md");
  const directory = join(import.meta.dir, "results");
  const files = (await readdir(directory)).filter(file => file.endsWith(".json") && !file.endsWith(".partial.json"));
  const rounds = (await Promise.all(files.map(async file => Bun.file(join(directory, file)).json() as Promise<EvalResult>)))
    .filter(item => item.phase === "continuation-fix").sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const history = [
    ["第 7 批", "2026-12-11T16-26-07.571Z", "19.1%"],
    ["P0", "2026-12-11T17-34-07.497Z", "21.7%"],
    ["P1/P2 第一次", "2026-12-11T17-49-42.024Z", "11.1%"],
    ["P1/P2 最终", "2026-12-11T17-52-31.284Z", "11.8%"],
  ] as const;
  function row(label: string, item: EvalResult, historical = "—") {
    const metrics = item.runs.map(run => measures(run, "full"));
    const draftCases = new Set(item.cases.filter(sample => sample.chunks.some(chunk => chunk.id === "draft" && chunk.text.trim()))
      .map(sample => sample.id));
    const lengths = (runs: ScoredRun[]) => runs.flatMap(run => run.generations.full.prompts.map(text => [...text].length));
    const suffixes = lengths(item.runs.filter(run => draftCases.has(run.caseId)));
    const empty = metrics.filter(metric => metric.count === 0).length;
    const match = mean(metrics.map(metric => metric.match));
    return [
      `[${label}](results/${item.timestamp}.json)`, pct(match), historical, `${empty}/${metrics.length}`,
      fmt(mean(lengths(item.runs))), suffixes.length ? fmt(mean(suffixes)) : "—",
      fmt(mean(metrics.map(metric => metric.best))),
      String(item.runs.filter(run => run.generations.full.askedVerification).length),
    ];
  }
  const historicalRows = await Promise.all(history.map(async ([label, stamp, match]) =>
    row(label, await Bun.file(join(directory, stamp + ".json")).json() as EvalResult, match)));
  const rows = [...historicalRows, ...rounds.map(item => row(`本次第 ${item.round} 轮`, item))];
  const heading = "## 建议优先与续写长度评估";
  const section = [
    heading,
    `生成模型 \`${result.generationModel}\`，裁判 \`${result.judgeModel}\`，沿用 32 条场景及 judge.ts 量表。每组每场景三次，表中均为 full 组。`,
    "贴题率先算每次生成中意图得 2 分的比例，再对 96 次生成等权平均。空结果在贴题率和最佳一条均分中记 0。历史公布列保留原报告口径。平均显示字数逐条计数，只算模拟 HUD 中的建议正文。有草稿计补充，无草稿计整句，空结果和浅色草稿尾巴不计长度。同草稿回放，因此未触发草稿变动时才执行的 DesktopDraft.adjust。",
    "达标线为贴题率至少 21.7%，空结果最多 6 次，平均补充至少 25 字。",
    [
      "| 版本 | 贴题率（空结果计 0） | 历史公布 | 空结果 | 平均显示字数 | 平均补充字数 | 最佳一条 / 2 | 确认问题 |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...rows.map(cells => "| " + cells.join(" | ") + " |"),
    ].join("\n"),
    ...rounds.map(item => `第 ${item.round} 轮。 ${item.change}。耗时 ${fmt((item.elapsedMs ?? 0) / 1000)} 秒。完整组每次生成的 HTTP 尝试数为 ${fmt(mean(item.runs.map(run => run.generations.full.requestMs?.length ?? 0)))}。`),
  ].join("\n\n") + "\n";
  const report = await Bun.file(path).text();
  const start = report.indexOf("\n" + heading + "\n");
  const end = start < 0 ? -1 : report.indexOf("\n## ", start + 1);
  await writeFile(path, start < 0 ? report + "\n" + section
    : report.slice(0, start + 1) + section + (end < 0 ? "" : report.slice(end)));
}

async function writeLongSuggestionsReport(result: EvalResult) {
  const path = join(import.meta.dir, "REPORT.md");
  const reference = "2026-12-12T04-55-35.153Z";
  const previous = await Bun.file(join(import.meta.dir, "results", reference + ".json")).json() as EvalResult;
  function metrics(runs: ScoredRun[]) {
    const rows = runs.map(run => measures(run, "full"));
    return {
      match: mean(rows.map(row => row.match)),
      empty: rows.filter(row => !row.count).length,
      length: mean(runs.flatMap(run => run.generations.full.prompts.map(text => [...text].length))),
      total: rows.length,
    };
  }
  const group = (source: EvalResult, surface?: EvalCase["surface"]) => {
    const ids = new Set(result.cases.filter(item => !surface || item.surface === surface).map(item => item.id));
    return metrics(source.runs.filter(run => ids.has(run.caseId)));
  };
  const { match, empty, length, total } = group(result);
  const passes = [match >= 0.16, empty <= 2, length >= 60 && length <= 85];
  const passed = passes.every(Boolean);
  const row = (label: string, surface?: EvalCase["surface"]) => {
    const cells = [group(previous, surface), group(result, surface)];
    return `| ${label} | ${cells.map(item => `${pct(item.match)} | ${item.empty}/${item.total} | ${fmt(item.length)}`).join(" | ")} |`;
  };
  const report = await Bun.file(path).text();
  const heading = "## 第三轮";
  const section = [
    ...(!report.includes(`\n${heading}\n`) ? [
      heading,
      `32 个场景，每场景生成 3 次。生成 \`${result.generationModel}\`，盲评 \`${result.judgeModel}\`。对比上一轮推荐交付的第 2 轮完整组。相同场景、真实下一句和评分口径。生成前按任务指定目标应用，聊天类 ${result.cases.filter(item => item.surface === "chat").map(item => item.id).join("、")} 是原 Codex 或 Claude 记录中的解释、调研、判断及文案任务，在本轮模拟聊天输入框。其余按 Codex 类运行。未加载本机个人习惯数据。`,
      "贴题率按 96 次生成等权，空结果计 0。平均显示字数按逐条 Unicode 字符计，有草稿只算建议补充，无草稿算整句。",
    ] : []),
    result.round === 1 ? "### 初测" : `### 第 ${Number(result.round) - 1} 次提示词调整`,
    result.change ?? "使用当前提示词。",
    [
      "| 场景 | 上轮切题率 | 上轮空结果 | 上轮平均字数 | 第三轮切题率 | 第三轮空结果 | 第三轮平均字数 |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
      row("全部"), row("Codex 类", "coding"), row("聊天类", "chat"),
    ].join("\n"),
    `验收${passed ? "通过" : "未通过"}。切题率 ≥ 16% ${passes[0] ? "通过" : "未通过"}，空结果 ≤ 2/96 ${passes[1] ? "通过" : "未通过"}，平均显示 60–85 字 ${passes[2] ? "通过" : "未通过"}。`,
    `[上一轮原始结果](results/${reference}.json) · [本次原始结果](results/${result.timestamp}.json)`,
  ].join("\n\n") + "\n";
  await writeFile(path, report + "\n" + section);
  console.log(`第三轮验收${passed ? "通过" : "失败"}  切题率 ${pct(match)}  空结果 ${empty}/${total}  平均显示 ${fmt(length)} 字`);
  return passed;
}

/** Score the original order, not the randomized order seen by the judge. */
export function composerGoals(result: EvalResult) {
  const draftIds = new Set(result.cases.filter(item =>
    item.chunks.some(chunk => chunk.id === "draft" && chunk.text.trim())).map(item => item.id));
  const group = (draft: boolean) => {
    const runs = result.runs.filter(run => draftIds.has(run.caseId) === draft);
    let first = 0, any = 0, empty = 0;
    for (const run of runs) {
      const generation = run.generations.full;
      const prompts = generation.judgedPrompts ?? generation.prompts;
      const scores = run.scores.filter(score => score.arm === "full");
      if (!prompts.length) empty++;
      if (scores.find(score => score.text === prompts[0])?.fit === 2) first++;
      if (scores.some(score => score.fit === 2)) any++;
    }
    return { count: runs.length, first, any, empty };
  };
  const blank = group(false), draft = group(true);
  const complete = result.cases.length === 32 && blank.count === 69 && draft.count === 27 &&
    result.cases.every(item => new Set(result.runs.filter(r => r.caseId === item.id).map(r => r.repeat)).size === 3);
  const passed = complete && blank.first >= 18 && blank.any >= 20 &&
    draft.first >= 11 && draft.any >= 18 && blank.empty + draft.empty <= 2;
  return { blank, draft, complete, passed };
}

export async function writeReport(result: EvalResult) {
  if (result.phase === "composer") {
    const { blank, draft, passed } = composerGoals(result);
    const note = [
      "## 输入框建议验收",
      "32 个场景各 3 次。按实际有无草稿分组，盲评 2 分计为贴题。未测桌面采纳。",
      `空框首条 ${blank.first}/69（目标 ≥18），任一条 ${blank.any}/69（目标 ≥20）。`,
      `有草稿首条 ${draft.first}/27（目标 ≥11），任一条 ${draft.any}/27（目标 ≥18）。`,
      `空结果 ${blank.empty + draft.empty}/96（目标 ≤2）。${passed ? "达标" : "未达标"}。[原始数据](results/${result.timestamp}.json)`,
    ].join("\n\n");
    const path = join(import.meta.dir, "REPORT.md");
    await writeFile(path, (await Bun.file(path).text()) + "\n" + note + "\n");
    console.log(note);
    return passed;
  }
  if (result.phase === "long-suggestions") return writeLongSuggestionsReport(result);
  if (result.phase === "continuation-fix") return writeContinuationFixReport(result);
  if (result.phase) {
    const path = join(import.meta.dir, "REPORT.md");
    const reference = "2026-12-11T16-26-07.571Z.json";
    const previous = await Bun.file(join(import.meta.dir, "results", reference)).json() as EvalResult;
    const before = averages(previous.cases, previous.runs, "full").match;
    const after = averages(result.cases, result.runs, "full").match;
    const verificationCount = result.runs.filter(run => run.generations.full.askedVerification).length;
    const suggestionCount = result.runs.filter(run => run.generations.full.prompts.length).length;
    const heading = result.phase === "P0" ? "## P0 评估" : "## 最终验收评估";
    const section = [
      heading,
      `生成模型 \`${result.generationModel}\`，裁判 \`${result.judgeModel}\`。每组每场景 ${result.repeats} 次，共 ${result.runs.length * arms.length} 次生成、${result.runs.length} 组盲评。总耗时 ${fmt((result.elapsedMs ?? 0) / 1000)} 秒。`,
      "猜中率是意图得 2 分的比例，沿用历史报告的场景等权口径。空候选会降低有效条数和最佳一条分，猜中率按有候选的生成统计。消融组沿用已有上下文和续写消融，并关闭三段式提取。",
      table(result.cases, result, previous),
      ...(result.phase === "final" ? [
        `完整组 ${suggestionCount}/${result.runs.length} 次有可评分建议。${verificationCount} 次触发确认问题。回放未模拟用户点选，因此这些问题计入覆盖率，猜中率沿用有候选的口径。`,
        `把所有无候选的生成按 0 分计入，完整组猜中率为 ${pct(mean(result.runs.map(run => measures(run, "full").match)))}。`,
      ] : []),
      ...(before !== undefined && after !== undefined ? [
        `完整组较历史 ${pct(before)} ${after >= before ? "上升" : "下降"} ${Math.abs((after - before) * 100).toFixed(1)} 个百分点。${after >= 0.25 ? "达到" : "未达到"} 25% 目标。`,
      ] : []),
      `[本轮原始结果](results/${result.timestamp}.json) · [历史 19.1% 原始结果](results/${reference})`,
    ].join("\n\n") + "\n";
    const report = await Bun.file(path).text();
    const start = report.indexOf("\n" + heading + "\n");
    const end = start < 0 ? -1 : report.indexOf("\n## ", start + 1);
    await writeFile(path, start < 0 ? report + "\n" + section
      : report.slice(0, start + 1) + section + (end < 0 ? "" : report.slice(end)));
    return;
  }
  if (result.draftMode === "continue") return writeContinuationReport(result);
  const directory = join(import.meta.dir, "results");
  const previous = await Bun.file(join(directory, previousFilename)).json() as EvalResult;
  const files = (await readdir(directory)).filter(file => file.endsWith(".json")
    && !file.endsWith(".partial.json") && file !== previousFilename && file < `${result.timestamp}.json`);
  const earlier = await Promise.all(files.map(file => Bun.file(join(directory, file)).json() as Promise<EvalResult>));
  const results = [...earlier.filter(item => item.round), result].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const delivered = results.length >= 3 ? results[0] : result;
  const { cases, runs } = delivered;
  const ranking = cases.map(item => {
    const full = averages([item], runs, "full");
    const base = averages([item], runs, "baseline");
    return { item, gap: full.best - base.best, secondary: (full.fit ?? 0) - (base.fit ?? 0) };
  }).sort((a, b) => b.gap - a.gap || b.secondary - a.secondary);
  const better = ranking.filter(row => row.gap > 0 || row.gap === 0 && row.secondary > 0).slice(0, 3);
  const worse = ranking.filter(row => row.gap < 0 || row.gap === 0 && row.secondary < 0).reverse().slice(0, 3);
  const text = [
    "# PromptTab 下一句建议盲评",
    `生成模型 \`${result.generationModel}\`，裁判 \`${result.judgeModel}\`（temperature 0）。旧版来自 HEAD \`${result.baseline}\`，每组每场景调用模型 ${result.repeats} 次。上一轮报告原文保存在 [REPORT-prev.md](REPORT-prev.md)。`,
    "完整组使用生产提示词、上下文和输出解析。消融组使用同一提示词和渲染顺序，去掉最后回复、较长的近期对话、最近用户意图及改动片段。HEAD 使用同一份共有上下文和旧版请求逻辑。裁判只看到实际下一句、共有上下文和打乱顺序的候选。",
    "有效条数和最佳一条把空建议计为 0。字数按 Unicode 字符计。贴题率是意图 2 分的比例。先对每次生成内的建议取均值，再对同场景的三次取均值，最后对场景等权平均。字数、意图均分、贴题率和可直接发送率跳过无有效建议的生成。这里只统计生产解析器清洗后的云建议。",
    ...results.flatMap((item, index) => roundTables(item, previous, index + 1)),
    "## 表现更好的例子",
    `例子来自[交付提示词对应的原始数据](results/${delivered.timestamp}.json)。与同轮 HEAD 比较，优先按三次最佳建议均分排序，持平时按意图均分排序。`,
    ...(better.length < 3 ? [`实际有 ${better.length} 个场景提高。`] : []),
    ...better.map(({ item }) => example(item, runs, true)),
    "## 表现更差的例子",
    ...(worse.length < 3 ? [`实际有 ${worse.length} 个场景下降。`] : []),
    ...worse.map(({ item }) => example(item, runs, false)),
    "## 结论",
    ...conclusions(results, previous),
  ].join("\n\n") + "\n";
  await writeFile(join(import.meta.dir, "REPORT.md"), text);
}
