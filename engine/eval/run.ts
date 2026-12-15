import { randomInt } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { joinDraftContinuation } from "../src/brief";
import { Precompute, withReplyContext, type SuggestionSurface } from "../src/precompute";
import { chatCompletionsURL, modelRequest, type CloudConfig } from "../src/config";
import type { ContextChunk } from "../src/adapters";
import { SecretScrubber } from "../src/scrubber";
import { judgeInstructions, judgeModel, parseScores, type Candidate, type Score } from "./judge";
import { redact } from "./privacy";

const root = join(import.meta.dir, "../..");
const endpoint = chatCompletionsURL("https://api.deepseek.com")!;
const generationModel = process.env.EVAL_MODEL?.trim() || "deepseek-flash";
const repeats = 3;
const workers = 8;
const newBlocks = new Set(["last_turn", "recent_intent", "recent_changes"]);
const exampleCaseId = "19";
export const rewriteCategory = "有半句草稿";
export const arms = ["baseline", "ablation", "full"] as const;
export type Arm = typeof arms[number];
export type EvalCase = {
  id: string; category: string; source: string; gitSource: string; chunks: ContextChunk[]; actualNext: string;
  surface?: SuggestionSurface;
};
type ModelResponse = { model?: string; choices?: { finish_reason?: string; message?: { content?: string } }[] };
type Generation = {
  prompts: string[]; judgedPrompts?: string[]; raw: string; finishReason?: string; model?: string;
  elapsedMs?: number; requestMs?: number[]; askedVerification?: boolean;
};
export type ScoredRun = {
  caseId: string; repeat: number; generations: Record<Arm, Generation>;
  scores: (Candidate & Score & { arm: Arm })[]; judgeResponse?: string;
};
export type EvalResult = {
  timestamp: string; baseline: string; generationModel: string; judgeModel: string; repeats: number;
  cases: EvalCase[]; runs: ScoredRun[];
  round?: number; change?: string; draftMode?: "continue";
  phase?: "P0" | "final" | "continuation-fix" | "long-suggestions" | "composer"; elapsedMs?: number;
  example?: { caseId: string; repeat: number; userMessage: string };
};
type CloudRunner = {
  cloudBrief: (...args: any[]) => Promise<{ body: { next_prompts: string[]; verification_mode?: string } } | undefined>;
  close(): void;
};
type RunnerClass = new (adapters: [], config: CloudConfig, debounce: number, poll: number, fetcher: typeof fetch) => CloudRunner;

function git(args: string[]) {
  const env = { ...process.env };
  delete env.API_KEY;
  const result = Bun.spawnSync(["git", ...args], { cwd: root, env });
  if (result.exitCode) throw new Error("Git: " + redact(result.stderr.toString().trim()));
  return result.stdout;
}

async function exportBaseline(path: string, revision: string) {
  const files = git(["ls-tree", "-r", "--name-only", "-z", revision, "engine/src"]).toString().split("\0").filter(Boolean);
  await Promise.all(files.map(async file => {
    const target = join(path, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, git(["show", `${revision}:${file}`]));
  }));
  const { Precompute: baseline } = await import(join(path, "engine/src/precompute.ts"));
  return baseline as RunnerClass;
}

class RequestFailure extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function checked(response: Response) {
  if (response.ok) return response;
  const data = await response.json().catch(() => undefined);
  throw new RequestFailure(response.status, `DeepSeek HTTP ${response.status}: ${redact(String(data?.error?.message ?? response.statusText))}`);
}

async function retry<T>(run: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try { return await run(); }
    catch (error) {
      const retryable = !(error instanceof RequestFailure) || [408, 429].includes(error.status) || error.status >= 500;
      if (attempt === 5 || !retryable) throw error;
      await Bun.sleep(400 * 2 ** attempt + randomInt(350));
    }
  }
}

async function generate(Runner: RunnerClass, arm: Arm, example: EvalCase, cloud: CloudConfig, requestMs: number[], capture?: (text: string) => void) {
  const rewriteCase = example.category === rewriteCategory;
  const chunks = arm === "full" || (rewriteCase && arm === "ablation") ? withReplyContext(example.chunks, new SecretScrubber(cloud.API_KEY))
    : example.chunks.filter(chunk => !newBlocks.has(chunk.id));
  const draft = arm === "full" ? example.chunks.find(chunk => chunk.id === "draft")?.text : undefined;
  let reply: ModelResponse | undefined;
  const fetcher = (async (url: URL, request: RequestInit) => {
    if (capture && !requestMs.length) {
      const sent = JSON.parse(String(request.body));
      capture(sent.messages.find((message: { role: string }) => message.role === "user").content);
    }
    const started = performance.now();
    try {
      const response = await checked(await fetch(url, request));
      reply = await response.clone().json() as ModelResponse;
      return response;
    } finally { requestMs.push(performance.now() - started); }
  }) as typeof fetch;
  const compute = new Runner([], cloud, 0, 0, fetcher);
  try {
    // Invoke the production request builder and parser directly to measure the cleaned cloud
    // suggestions before the application adds its offline fallback or merges draft suggestions.
    const parsed = arm === "baseline"
      ? await compute.cloudBrief(chunks, new AbortController().signal)
      : await compute.cloudBrief(root, chunks, new AbortController().signal, undefined,
        { continuation: arm === "full", intentTriad: arm === "full", verify: arm === "full", surface: example.surface });
    const choice = reply?.choices?.[0];
    const prompts = (parsed?.body.next_prompts ?? []).map(redact);
    return {
      prompts,
      ...(parsed?.body.verification_mode === "unsure" && { askedVerification: true }),
      ...(draft?.trim() && { judgedPrompts: prompts.map(text => redact(joinDraftContinuation(draft, text))) }),
      raw: redact(choice?.message?.content ?? ""),
      ...(choice?.finish_reason && { finishReason: redact(choice.finish_reason) }),
      ...(reply?.model && { model: redact(reply.model) }),
    };
  } finally { compute.close(); }
}

function shuffled<T>(items: T[]) {
  const output = [...items];
  for (let i = output.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [output[i], output[j]] = [output[j], output[i]];
  }
  return output;
}

async function judge(example: EvalCase, generations: Record<Arm, Generation>, key: string) {
  const candidates = shuffled(arms.flatMap(arm => (generations[arm].judgedPrompts ?? generations[arm].prompts).map(text => ({ arm, text }))))
    .map((item, index) => ({ ...item, id: String(index + 1) }));
  if (!candidates.length) return { scores: [] };
  const blind = candidates.map(({ text, id }) => ({ text, id }));
  const response = await checked(await fetch(endpoint, modelRequest(endpoint, key, {
    model: judgeModel, temperature: 0, max_tokens: 600, response_format: { type: "json_object" },
    messages: [
      { role: "system", content: judgeInstructions },
      { role: "user", content: JSON.stringify({
        actualNext: example.actualNext, candidates: blind,
        context: example.chunks.filter(chunk => !newBlocks.has(chunk.id)).map(({ id, text }) => ({ id, text })),
      }) },
    ],
  }, AbortSignal.timeout(35_000))));
  const raw = (await response.json() as ModelResponse).choices?.[0]?.message?.content ?? "";
  const scores = parseScores(raw, blind);
  return { scores: candidates.map(candidate => ({ ...candidate, ...scores.get(candidate.id)! })), judgeResponse: redact(raw) };
}

async function pooled<T>(jobs: T[], run: (job: T) => Promise<void>) {
  let next = 0;
  let failure: { error: unknown } | undefined;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (!failure && next < jobs.length) {
      const job = jobs[next++];
      try { await run(job); }
      catch (error) { failure ??= { error }; }
    }
  }));
  if (failure) throw failure.error;
}

async function main() {
  const started = performance.now();
  const key = process.env.API_KEY?.trim();
  if (!key) throw new Error("缺少 API_KEY 环境变量");
  const cases = await Bun.file(join(import.meta.dir, "cases.json")).json() as EvalCase[];
  const requestedPhase = process.env.EVAL_PHASE;
  if (requestedPhase === "long-suggestions" || requestedPhase === "composer") {
    // Same source conversations and gold replies. Replay non-implementation tasks in the chat composer.
    const chatTasks = new Set(["03", "18", "21", "23", "24", "25", "26"]);
    for (const item of cases) item.surface = chatTasks.has(item.id) ? "chat" : "coding";
  }
  const rewrites = cases.filter(item => item.category === rewriteCategory);
  if (cases.length !== 32 || new Set(cases.map(item => item.id)).size !== cases.length
    || rewrites.length !== 6 || rewrites.some(item => {
      const draft = item.chunks.find(chunk => chunk.id === "draft")?.text ?? "";
      const fraction = [...draft].length / [...item.actualNext].length;
      return fraction < 0.3 || fraction > 0.5 || !item.actualNext.startsWith(draft);
    })
    || cases.filter(item => item.category === "无草稿").length !== 11
    || cases.some(item => !item.actualNext.trim() || item.actualNext.length > 2000 ||
      item.chunks.some(chunk => chunk.text.length > 2000 || (chunk.recentDialogue?.length ?? 0) > 6000
        || (chunk.lastAssistant?.length ?? 0) > 600))) throw new Error("评估集须包含 32 条唯一场景，其中 11 条无草稿、6 条真实下一句的 30%–50% 前缀，并满足字段长度上限");
  // Keep the same old engine as the historical 32-case run after the feature is committed.
  const baseline = git(["rev-parse", "8501b71"]).toString().trim();
  const timestamp = new Date().toISOString().replace(/:/gu, "-");
  const round = Number(process.env.EVAL_ROUND ?? 1);
  if (![1, 2, 3].includes(round)) throw new Error("EVAL_ROUND 必须为 1、2 或 3");
  const change = process.env.EVAL_CHANGE ?? "按当前引擎及提示词评估";
  const phase = requestedPhase === "P0" || requestedPhase === "final" || requestedPhase === "long-suggestions" || requestedPhase === "composer"
    ? requestedPhase : "continuation-fix";
  const result: EvalResult = { timestamp, baseline, generationModel, judgeModel, repeats, cases, runs: [], round, change: redact(change), draftMode: "continue", phase };
  const base = "/tmp/prompttab-baseline";
  const results = join(import.meta.dir, "results");
  await mkdir(base, { recursive: true });
  await mkdir(results, { recursive: true });
  const snapshot = await mkdtemp(join(base, "run-"));
  const jobs = cases.flatMap(item => Array.from({ length: repeats }, (_, index) => ({ item, repeat: index + 1 })));
  const generated = jobs.map(job => ({ ...job, generations: {} as Record<Arm, Generation> }));
  let complete = 0;
  try {
    const Base = await exportBaseline(snapshot, baseline);
    const Current = Precompute as unknown as RunnerClass;
    const cloud = { API_KEY: key, BASE_URL: endpoint.origin, MODEL: generationModel };
    await pooled(shuffled(generated.flatMap(job => arms.map(arm => ({ job, arm })))), async ({ job, arm }) => {
      try {
        const capture = arm === "full" && job.item.id === exampleCaseId && job.repeat === 1
          ? (text: string) => { result.example = { caseId: job.item.id, repeat: job.repeat, userMessage: redact(text) }; }
          : undefined;
        const requestMs: number[] = [];
        const started = performance.now();
        const generation = await retry(() => generate(arm === "baseline" ? Base : Current, arm, job.item, cloud, requestMs, capture));
        job.generations[arm] = { ...generation, elapsedMs: performance.now() - started, requestMs };
      } catch (error) { throw new Error(`${job.item.id} 第 ${job.repeat} 次 ${arm} 生成失败：${String(error)}`); }
      if (++complete % 27 === 0) console.log(`已生成 ${complete}/${jobs.length * arms.length} 次`);
    });
    await pooled(shuffled(generated), async ({ item, repeat, generations }) => {
      try {
        result.runs.push({ caseId: item.id, repeat, generations, ...await retry(() => judge(item, generations, key)) });
      } catch (error) { throw new Error(`${item.id} 第 ${repeat} 次盲评失败：${String(error)}`); }
      if (result.runs.length % 9 === 0) console.log(`已盲评 ${result.runs.length}/${jobs.length} 组`);
    });
    result.runs.sort((a, b) => a.caseId.localeCompare(b.caseId) || a.repeat - b.repeat);
    result.elapsedMs = performance.now() - started;
    await writeFile(join(results, `${timestamp}.json`), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
    const { writeReport } = await import("./report");
    const passed = await writeReport(result);
    console.log(`完成 ${cases.length} 个场景、${complete} 次生成、${result.runs.length} 组盲评`);
    console.log(`总耗时 ${(result.elapsedMs / 1000).toFixed(2)} 秒`);
    console.log(`原始数据 results/${timestamp}.json`);
    console.log("报告 REPORT.md");
    if (passed === false) process.exitCode = 1;
  } catch (error) {
    if (complete) {
      const file = `${timestamp}.partial.json`;
      const generations = generated.map(({ item, repeat, generations }) => ({ caseId: item.id, repeat, generations }));
      await writeFile(join(results, file), JSON.stringify({ ...result, generations, error: redact(String(error)) }, null, 2) + "\n", { flag: "wx" });
      console.error(`未跑完的数据已保存到 results/${file}`);
    }
    throw error;
  } finally { await rm(snapshot, { recursive: true, force: true }); }
}

if (import.meta.main) await main().catch(error => { console.error(redact(String(error))); process.exitCode = 1; });
