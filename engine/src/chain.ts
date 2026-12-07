import { denoise, type ContextChunk } from "./adapters";
import type { MainlineStore } from "./mainline";

export type ChainNode = { label: string; state: "done" | "current" | "next" };
type Step = { label: string; state?: ChainNode["state"] };
type SavedMainline = ReturnType<MainlineStore["get"]>;
const maxNodes = 7;
const maxHanzi = 10;
const key = (label: string) => label.replace(/\s/gu, "").toLowerCase();
const paths = /[^\s\p{Ps}\p{Pe}，。；：！？、"'“”‘’`]*[/\\／＼][^\s\p{Ps}\p{Pe}，。；：！？、"'“”‘’`]*/gu;
const filenames = /[\p{L}\p{N}_@.-]+\.[A-Za-z][A-Za-z0-9]{0,7}\b|\b(?:Makefile|Dockerfile|README|LICENSE)\b/gu;
const identifiers = /\b(?:[A-Za-z][A-Za-z0-9]*[a-z0-9][A-Z][A-Za-z0-9]*|[A-Z]{2,}[A-Z][a-z][A-Za-z0-9]*|[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+)\b/g;

export function chainLabel(value: string) {
  const words = denoise(value.normalize("NFC")).replaceAll("[REDACTED]", "")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(paths, " ").replace(filenames, " ").replace(identifiers, " ")
    .replace(/[\p{P}\p{S}\p{Cc}\p{Cf}\s]+/gu, " ")
    .replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, "").trim();
  let label = "";
  let hanzi = 0;
  for (const char of [...words].slice(0, 64)) {
    if (/\p{Script=Han}/u.test(char) && ++hanzi > maxHanzi) break;
    label += char;
  }
  return /[\p{L}\p{N}]/u.test(label) ? label.trim() : "";
}

function markCurrent(steps: Step[], current: number): ChainNode[] {
  return steps.map(({ label }, index) => ({
    label, state: index === current ? "current" : index < current ? "done" : "next",
  }));
}

export function parseChain(value: unknown, scrub: (value: string) => string) {
  if (!Array.isArray(value)) return;
  const steps: ChainNode[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || typeof item.label !== "string"
      || (item.state !== "done" && item.state !== "current" && item.state !== "next")) continue;
    const label = chainLabel(scrub(item.label));
    if (label) steps.push({ label, state: item.state });
  }
  if (!steps.length) return;
  const explicit = steps.findLastIndex(step => step.state === "current");
  // Keep the current milestone visible even if a model put it beyond the first seven.
  const offset = explicit < maxNodes ? 0 : Math.min(steps.length - maxNodes, explicit - Math.floor(maxNodes / 2));
  const window = steps.slice(offset, offset + maxNodes);
  const current = explicit < 0 ? Math.floor(window.length / 2) : explicit - offset;
  return { nodes: markCurrent(window, current), hasExplicitCurrent: explicit >= 0 };
}

const statusWords = "已完成|已验收|完成|进行中|当前阶段|当前|待办|待验证|未完成|下一步|待做|done|current|in progress|todo|next";
const startStatus = new RegExp(`^(?:\\[|【)?(${statusWords})(?:\\]|】|[：:])\\s*[：:]?\\s*`, "iu");
const endStatus = new RegExp(`\\s*[（(\\[【](${statusWords})[）)\\]】]\\s*$`, "iu");
const sectionStatus = new RegExp(`^(${statusWords})[：:]?$`, "iu");
const phase = /^(?:(?:第\s*)?[一二三四五六七八九十\d]+\s*(?:阶段|里程碑|步骤)|(?:阶段|里程碑|步骤)(?:\s*[一二三四五六七八九十\d]+)?|(?:phase|milestone|step)(?:\s+\d+)?|P\d+)\s*(?:[：:、.．—-]\s*|\s+|$)/iu;

function stageState(value: string): ChainNode["state"] {
  if (/^(?:已完成|已验收|完成|done)$/iu.test(value)) return "done";
  if (/^(?:进行中|当前阶段|当前|current|in progress)$/iu.test(value)) return "current";
  return "next";
}

export function fileChainSteps(chunks: ContextChunk[]) {
  const steps = new Map<string, Step>();
  function add(value: string, state?: Step["state"]) {
    const label = chainLabel(value);
    if (!label || /^(?:项目)?(?:路线图|进度|计划|目标|待办)$/u.test(label)) return;
    const previous = steps.get(key(label));
    if (!previous || state !== undefined) steps.set(key(label), { label, state });
  }
  for (const id of ["roadmap", "progress"]) {
    const chunk = chunks.find(chunk => chunk.id === id);
    if (!chunk) continue;
    let section: Step["state"];
    let fenced = false;
    for (const raw of chunk.text.split("\n")) {
      const line = raw.trim();
      if (/^(?:```|~~~)/u.test(line)) { fenced = !fenced; continue; }
      if (!line || fenced) continue;
      const heading = /^#{1,6}\s+/u.test(line);
      const list = /^(?:[-+*]|\d+[.)、]|[一二三四五六七八九十]+[、．])\s*/u.test(line);
      const body = denoise(line.replace(/^(?:#{1,6}\s+|[-+*]\s+|\d+[.)、]\s*|[一二三四五六七八九十]+[、．]\s*)/u, ""));
      if (heading) {
        const sectionName = body.match(sectionStatus)?.[1];
        section = sectionName ? stageState(sectionName) : undefined;
        if (section) continue;
      }
      const check = body.match(/^\[([ xX~>])\]\s*/u);
      const status = body.match(startStatus)?.[1] ?? body.match(endStatus)?.[1];
      const step = body.replace(/^\[([ xX~>])\]\s*/u, "").replace(startStatus, "").replace(endStatus, "");
      const stage = phase.test(step);
      if (!check && !status && !stage && !list) continue;
      const state = check ? (check[1].toLowerCase() === "x" ? "done" : check[1] === " " ? "next" : "current")
        : status ? stageState(status) : section;
      add(step.replace(phase, ""), state);
    }
    for (const task of chunk.tasks ?? []) {
      const label = chainLabel(task);
      if (!steps.has(key(label))) add(task, "next");
    }
  }
  return [...steps.values()];
}

const overview = "摸清项目现状";
const chooseNext = "确认下一步要做什么";
const startWork = "动手做第一件事";

export function offlineChain(chunks: ContextChunk[], session: { current?: string; previous: string[]; followup?: string },
                             saved?: SavedMainline) {
  const files = fileChainSteps(chunks);
  const stored = (saved?.steps ?? []).map(chainLabel).filter(Boolean);
  const manual = saved?.source === "manual";
  const plan: Step[] = [...files];
  if (manual && plan.length < 5) {
    for (const label of stored) {
      if (!plan.some(step => key(step.label) === key(label))) plan.push({ label });
    }
  }
  const git = chunks.find(chunk => chunk.id === "git")?.text ?? "";
  const commits = (git.split("recent commits:\n")[1] ?? "").split("\n")
    .map(line => line.match(/^[a-f0-9]{4,}\s+(.*)$/iu)?.[1] ?? "")
    .map(chainLabel).filter(Boolean);
  const branch = git.match(/^branch: ([^\n]+)/mu)?.[1];
  const branchLabel = branch && branch !== "(detached or unavailable)" ? chainLabel(branch.replace(/[/\\]/gu, " ")) : "";
  const stage = plan.findLastIndex(step => step.state === "current");
  const firstPending = stage >= 0 ? stage : plan.findIndex(step => step.state !== "done");
  const currentLabel = session.current || plan[firstPending]?.label
    || (branchLabel ? chainLabel(`推进 ${branchLabel} 分支`) : chooseNext);
  const matching = plan.findIndex(step => key(step.label) === key(currentLabel));
  const position = matching >= 0 ? matching : firstPending;
  const before: string[] = [];
  const after: string[] = [];
  const seen = new Set([key(currentLabel)]);
  function add(side: string[], label = "") {
    if (!label || seen.has(key(label))) return;
    seen.add(key(label));
    side.push(label);
  }
  plan.forEach(({ label, state }, index) => {
    const done = state === "done" || (state === undefined && position >= 0 && index < position);
    add(done ? before : after, label);
  });
  while (before.length + after.length >= maxNodes) {
    if (before.length > after.length) before.shift();
    else after.pop();
  }
  // A file or manual plan supplies the order. Use history and Git only to fill a sparse chain.
  const hasRoom = () => before.length + after.length < 4;
  function latest(newestFirst: string[]) {
    const labels: string[] = [];
    for (const label of newestFirst) {
      if (before.length + after.length + labels.length >= 4) break;
      add(labels, label);
    }
    return labels.reverse();
  }
  if (!manual) before.push(...latest(stored.toReversed()));
  if (hasRoom()) add(after, session.followup);
  before.push(...latest(session.previous.toReversed()));
  before.unshift(...latest(commits));
  if (!before.length && !after.length && currentLabel === chooseNext) add(before, overview);
  if (before.length + after.length < 2) add(after, currentLabel === chooseNext ? startWork : "核对这一步的结果");
  if (before.length + after.length < 2) add(after, "确认后续安排");
  if (before.length + after.length < 2) add(after, "记录处理结果");
  return markCurrent([...before, currentLabel, ...after].map(label => ({ label })), before.length);
}
