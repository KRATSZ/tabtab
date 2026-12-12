import { denoise } from "./adapters";
import { distinctContinuations, promptLimits, type BriefBody } from "./brief";

const hanzi = /^\p{Script=Han}/u;
const terms = /\p{Script=Han}+|\p{Nd}+(?:[.,]\p{Nd}+)+|[\p{Script=Latin}\p{Nd}]+/gu;
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const commonWords = new Set([
  "帮我", "我把", "给我", "能否", "能不能", "可以", "麻烦", "请问", "一下", "这个", "那个",
  "今天", "现在", "然后", "先把", "需要", "改成", "改为", "更改", "修改", "修复", "处理",
  "验证", "核对", "检查", "继续", "更新", "整理", "补上", "补齐", "的", "了", "和", "与", "我", "你",
  "a", "an", "and", "can", "could", "for", "from", "help", "in", "it", "me", "of", "on",
  "please", "that", "the", "this", "to", "with", "without", "would", "you", "change", "fix", "use",
  "add", "check", "make", "review", "set", "update", "verify",
]);

function cleanDraft(draft: string) {
  return denoise(draft).replaceAll("[REDACTED]", "");
}

export function hasDraftContent(draft: string) {
  return /[\p{L}\p{N}]/u.test(cleanDraft(draft));
}

function fold(text: string) {
  return text.normalize("NFKC").toLowerCase();
}

function matchText(text: string) {
  return fold(cleanDraft(text)).trim().replace(/\p{Cf}/gu, "")
    .replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
}

function draftTerms(draft: string) {
  const runs = matchText(draft).match(terms) ?? [];
  const words = runs.flatMap(term => hanzi.test(term)
    ? Array.from(segmenter.segment(term), part => part.segment) : [term]);
  return [...new Set(words.filter(word => !commonWords.has(word)
    && (!hanzi.test(word) || [...word].length > 1 || words.length === 1)))];
}

/** Check the model's own first suggestion and current label before pinning the draft label. */
export function honorsDraft(body: Pick<BriefBody, "next_prompts" | "chain">, draft: string) {
  if (!hasDraftContent(draft)) return true;
  const current = body.chain?.find(step => step.state === "current");
  const evidence = [body.next_prompts[0] ?? "", current?.label ?? ""].map(matchText);
  const exactTerms = new Set(evidence.flatMap(text => text.match(terms) ?? []));
  return draftTerms(draft).some(word => hanzi.test(word)
    ? evidence.some(text => text.includes(word)) : exactTerms.has(word));
}

// Decisions pair explicit inclusion or retention with removal or modification of the same option.
const keepOption = [
  "(?:不要|不|别)(?:修改|改动|调整|替换|重构|改|动)",
  "带|含|包含|使用|加上|保留|启用|开启",
  String.raw`\b(?:with|add|keep|enable)\b`,
].join("|");
const dropOption = [
  "(?:不要|不|别)(?:带|含|包含|用|使用|加上|加|保留|启用|开启)",
  "无|去掉|去除|移除|删除|关闭|禁用|修改|调整|替换|重构",
  String.raw`\b(?:without|omit|remove|disable)\b`,
].join("|");
const optionDirective = new RegExp(`(?<drop>${dropOption})|${keepOption}`, "gu");
const optionTarget = /^(?:\p{Script=Han}+|[\p{Script=Latin}\p{Nd}]+)/u;
const formatDirective = /(?<!不要|不必|不|别)(?:改成|改为|改回|改用|换成|导出[为成]|输出[为成]|保存[为成]|\b(?:export|output|save|convert|switch)\s+(?:as|to)\b)([^，,。；;！？!?\n]*)/u;
const tableFormat = /^(?:csv|tsv|xlsx?|ods|excel|json|pdf)$/u;

function optionChoices(text: string) {
  const choices = new Map<string, boolean>();
  for (const match of text.matchAll(optionDirective)) {
    const target = text.slice(match.index + match[0].length).trimStart().match(optionTarget)?.[0];
    if (!target) continue;
    const option = target.replace(/[的了吧]$/u, "");
    if (option) choices.set(option, !match.groups?.drop);
  }
  return choices;
}

function requestedFormat(text: string) {
  const clause = text.match(formatDirective)?.[1];
  const formats = new Set(clause?.match(terms)?.filter(term => tableFormat.test(term))
    .map(term => term === "excel" ? "xlsx" : term));
  return formats.size === 1 ? formats.values().next().value : undefined;
}

function conflictsWithDraft(text: string, options: Map<string, boolean>, format: string | undefined) {
  const candidateFormat = requestedFormat(text);
  return Boolean(format && candidateFormat && format !== candidateFormat)
    || [...optionChoices(text)].some(([option, included]) => options.get(option) === !included);
}

export function respectDraftConstraints(prompts: string[], draft: string) {
  const text = fold(cleanDraft(draft));
  const options = optionChoices(text);
  const format = requestedFormat(text);
  return prompts.filter(prompt => !conflictsWithDraft(fold(prompt), options, format));
}

/** Fill spare slots on a rejected upgrade. Keep all draft-derived fields and suggestions. */
export function mergeDraftPriority(local: BriefBody, cloud: BriefBody | undefined, draft: string): BriefBody {
  if (!cloud?.next_prompts.length || local.next_prompts.length >= promptLimits.prompts) return local;
  const additions = respectDraftConstraints(cloud.next_prompts, draft)
    .filter(prompt => honorsDraft({ next_prompts: [prompt] }, draft));
  const prompts = distinctContinuations([...local.next_prompts, ...additions]);
  return prompts.length === local.next_prompts.length ? local : { ...local, next_prompts: prompts };
}
