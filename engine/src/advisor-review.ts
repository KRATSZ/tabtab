export type ReviewDecision = {
  next: string;
  reason: string;
  reply: string;
  replyWhy: string;
};

type ChoiceKind = "deliver" | "adopt" | "replace" | "use";

type Choice = {
  kind: ChoiceKind;
  verb: string;
  object: string;
};

type EvidenceGap = {
  object: string;
  verb: string;
  gate: boolean;
};

const wrapper = /(?:Files mentioned by the user:|Image attachment:|```|<\/?(?:tool|function|environment|system|message|result)\b)/iu;
const sensitive = /(?:授权|权限|密码|口令|凭据|令牌|密钥|token|secret|credential)/iu;
const userLimit = /(?:只讨论|仅讨论|不执行|不需要|无需|不用|不必|(?<!要)不要|先别|暂停|停止|等待|等候|反对|不建议)/u;
const oldOrHypothetical = /(?:示例|例如|假设|如果|若|一旦|上次|之前|此前|历史|过去|曾经|引用|引述|计划|准备|打算|资料|来源)/u;
const useVerb = /(?:(?:可(?:否|以)?|能(?:否|不能)?|可以|能不能|是否(?:可以)?)(?:\s*直接)?\s*用|直接用|(?<![\p{Script=Han}])用(?!户))(?=[\p{Script=Han}A-Za-z0-9])/gu;
const evidenceGap = /^(?<object>.+?)(?<marker>仍待|尚待|还待|待|仍需|尚需|还需|需要|需|应当|应该|仍未|尚未|还没有|还没|没有|未|缺少|缺乏)\s*(?:(?:完成|进行|做)\s*)?(?<verb>核对|验证|确认|检查|复核|对比|核实|验收|测试|实测|试用|完成|通过|明确)(?:\s*(?:现有|已有|当前)?\s*(?:记录|结果|证据))?$/u;
const unknownGap = /^(?<object>.+?)(?<marker>还不知道|不知道|未知)$/u;
const completedCheck = /^(?<object>.+?)(?:已|已经|完成|通过|成功)\s*(?:完成)?\s*(?:核对|验证|确认|检查|复核|对比)/u;
const gateStart = /^(?<object>[^。！？!?；;，,\n]{1,28}?)(?:要|需要|需|必须|应当|应该)?\s*先\s*(?:用\s*)?(?:现有|已有|当前)\s*(?:的\s*)?(?:记录|结果|证据)[^。！？!?；;\n]{0,28}?(?:核对|验证|确认|检查|复核)[^。！？!?；;\n]{0,28}?(?:才算|才能|再算|之后才|后才)/u;
const gateAfterCheck = /先\s*(?:用\s*)?(?:现有|已有|当前)\s*(?:的\s*)?(?:记录|结果|证据)[^。！？!?；;\n]{0,28}?(?:核对|验证|确认|检查|复核)\s*(?<object>[^。！？!?；;，,\n]{1,28}?)\s*(?:才算|才能|再算|之后才|后才)/u;

const genericObject = new Set(["什么", "哪个", "哪款", "哪一个", "这", "那", "它", "事情", "问题", "情况", "状态", "报告"]);

function clean(value: string) {
  return value.replace(/\r\n?/gu, "\n").replace(/[ \t]+/gu, " ").trim();
}

function normalizeObject(value: string) {
  return value
    .replace(/^\s*(?:但|而且|不过|然而|同时|当前|这次|相关)\s*/u, "")
    .replace(/^\s*(?:正在|当前|已在|一直在)使用的\s*/u, "")
    .replace(/^\s*(?:这份|这个|这项|该|本|当前|相关)\s*/u, "")
    .replace(/\s*(?:到|进|用于|用作|放入|放进|纳入)\s*[^，。！？!?；;]*$/u, "")
    .replace(/\s*(?:现在|目前|直接|就|也|能否|是否|可以|能不能|要不要|要|想|希望|准备|吗|呢|吧)\s*$/u, "")
    .replace(/[|「」『』“”"'：:]/gu, "")
    .trim();
}

function objectWords(value: string) {
  return new Set(normalizeObject(value).normalize("NFKC").toLowerCase()
    .match(/[\p{Script=Han}]+|[a-z][a-z0-9_.-]{1,}|\d[\w.-]*/giu) ?? []);
}

function relatedObject(left: string, right: string) {
  const first = normalizeObject(left);
  const second = normalizeObject(right);
  if (!first || !second || genericObject.has(first) || genericObject.has(second)) return false;
  if (first === second || (first.length >= 2 && second.includes(first)) || (second.length >= 2 && first.includes(second))) return true;
  const leftWords = objectWords(first);
  const rightWords = objectWords(second);
  return [...leftWords].some(word => rightWords.has(word));
}

function choiceMentions(text: string) {
  const mentions: { kind: ChoiceKind; verb: string; index: number; length: number }[] = [];
  const add = (kind: ChoiceKind, expression: RegExp, normalize?: (verb: string) => string) => {
    expression.lastIndex = 0;
    for (const match of text.matchAll(expression)) {
      const verb = normalize?.(match[0]) ?? match[0];
      mentions.push({ kind, verb, index: match.index ?? 0, length: match[0].length });
    }
  };
  add("deliver", /(?:交付|发布|上线|提交|发出|发送)/gu);
  add("adopt", /(?:采纳|采用|选用|启用|保留|复用|继续使用|使用)/gu);
  add("replace", /(?:换掉|替换|换成)/gu);
  add("use", useVerb, verb => verb.includes("用") ? "用" : verb);
  return mentions
    .filter(mention => !(mention.verb === "使用"
      && /(?:正在|已在|在)\s*$/u.test(text.slice(0, mention.index))
      && /^(?:的|之)/u.test(text.slice(mention.index + mention.length))))
    .sort((left, right) => left.index - right.index);
}

function choiceFromFocus(focus: string): Choice | undefined {
  const text = clean(focus);
  if (!text || text.length > 160 || wrapper.test(text) || sensitive.test(text)
    || userLimit.test(text) || oldOrHypothetical.test(text)) return undefined;
  const mentions = choiceMentions(text);
  if (mentions.length !== 1) return undefined;
  const mention = mentions[0];
  if (/(?:是什么|怎么|为什么|何时|什么时候)/u.test(text)
    || blockedChoicePrefix(text.slice(0, mention.index))) return undefined;
  if (mention.kind === "use" && !/(?:可|能|可以|是否|要不要|直接|想|希望|用)/u.test(text)) return undefined;
  const after = text.slice(mention.index + mention.length)
    .split(/[？?。！!，,；;\n]/u)[0]
    .trim();
  const before = text.slice(0, mention.index)
    .replace(/^(?:我(?:想|要|希望)?|现在|目前|请问|是否|能否|可否|可以|能不能|要不要|要|想|希望|直接)\s*/gu, "")
    .replace(/(?:现在|目前|能否|是否|可否|可以|能不能|要不要|要|想|希望|直接|能)\s*$/u, "")
    .trim();
  const objectAfter = normalizeObject(after);
  const object = objectAfter.length >= 2 ? objectAfter : normalizeObject(before);
  if (!object || object.length > 32 || object.length < 2 || genericObject.has(object)
    || /(?:以及|并且|同时|另外|还有|和|与|还是|或)/u.test(object)
    || objectWords(object).size === 0) return undefined;
  if (mention.kind === "use" && !after && !/(?:能|可|可以|是否|要不要|直接|想|希望)/u.test(text)) return undefined;
  return { kind: mention.kind, verb: mention.verb, object };
}

function blockedChoicePrefix(value: string) {
  const prefix = value.trim();
  if (!/(?:不能|不可以|不可|不|别)\s*$/.test(prefix)) return false;
  return !/(?:要不要|能不能|能否|可否|是否)\s*$/.test(prefix);
}

function clauses(text: string) {
  return clean(text).split(/[。！？!?；;\n]/u).map(part => part.trim()).filter(Boolean);
}

function fragments(text: string) {
  return clean(text).split(/[。！？!?；;，,\n]/u).map(part => part.trim()).filter(Boolean);
}

function parseGap(clause: string): EvidenceGap | undefined {
  const normalized = clause.replace(/^\|+|\|+$/gu, "").trim();
  const match = normalized.match(evidenceGap);
  const unknown = normalized.match(unknownGap);
  if ((!match?.groups?.object || !match.groups.verb) && !unknown?.groups?.object) return undefined;
  const object = normalizeObject(match?.groups?.object ?? unknown?.groups?.object ?? "");
  if (!object || object.length > 32 || genericObject.has(object) || wrapper.test(object)
    || sensitive.test(object) || oldOrHypothetical.test(clause) || userLimit.test(clause)
    || /(?:运行|执行|打开|发送|授权|删除|修改|发布|部署)/u.test(clause)
    || /(?:未|还没|没有)\s*(?:测试|实测|试用|验收)$/u.test(clause)) return undefined;
  return { object, verb: match?.groups?.verb ?? "核实", gate: false };
}

function parseGate(sentence: string): EvidenceGap | undefined {
  const normalized = sentence.replace(/^\|+|\|+$/gu, "").trim();
  const match = normalized.match(gateStart) ?? normalized.match(gateAfterCheck);
  if (!match?.groups?.object) return undefined;
  const object = normalizeObject(match.groups.object);
  if (!object || object.length > 32 || genericObject.has(object) || wrapper.test(object)
    || sensitive.test(object) || oldOrHypothetical.test(sentence) || userLimit.test(sentence)) return undefined;
  return { object, verb: "核对", gate: true };
}

function completedFor(object: string, progress: string) {
  return fragments(progress).some(clause => {
    const match = clause.match(completedCheck);
    return Boolean(match?.groups?.object && relatedObject(object, match.groups.object));
  });
}

function currentStageMatches(choice: Choice, evidence: EvidenceGap, progress: string) {
  if (relatedObject(choice.object, evidence.object)) return true;
  if (!/(?:窗口|操作|范围|条件|回退|恢复)/u.test(evidence.object)) return false;
  const contrast = progress.match(/^(.*?)\s*(?:但|不过|然而)\s*(.*)$/u);
  if (!contrast || (progress.match(/(?:但|不过|然而)/gu) ?? []).length !== 1) return false;
  const completed = fragments(contrast[1]).filter(fragment => !parseGap(fragment)
    && /(?:已|已经|完成|生成|整理|跑通|打包|产出|通过)/u.test(fragment));
  if (completed.length !== 1) return false;
  const front = completed[0];
  const currentArtifact = /^(?:这版|这份|这个交付物)$/u.test(choice.object);
  const versionChoice = /(?:版本|新版|旧版|这版)/u.test(choice.object);
  return relatedObject(choice.object, front)
    || (currentArtifact && /(?:这版|这份|这个交付物)/u.test(front))
    || (versionChoice && /(?:版本|新版|旧版|这版)/u.test(front));
}

function evidenceFor(progress: string, choice: Choice) {
  const current = clean(progress);
  if (!current || current.length > 4000 || wrapper.test(current) || sensitive.test(current)) return undefined;
  const sentences = clauses(current);
  const rawFragments = fragments(current);
  const parsed = rawFragments.map(raw => ({ raw, gap: parseGap(raw) }))
    .filter((item): item is { raw: string; gap: EvidenceGap } => Boolean(item.gap));
  const parsedGaps = parsed.map(item => item.gap);
  const explicitGaps = parsed.filter(item => !unknownGap.test(item.raw)).map(item => item.gap);
  const gaps = explicitGaps.length ? explicitGaps : parsedGaps;
  const gates = sentences.map(parseGate).filter((gap): gap is EvidenceGap => Boolean(gap));
  const candidates = [...gaps, ...gates];
  if (candidates.length !== 1) return undefined;
  const evidence = candidates[0];
  if (!currentStageMatches(choice, evidence, current) || completedFor(evidence.object, current)) return undefined;
  return evidence;
}

function actionText(choice: Choice) {
  if (choice.kind === "use") return "直接用";
  return choice.verb;
}

/**
 * Offer one local, read-only decision only when a current choice is blocked by
 * one concrete same-object evidence gap. Focus contributes the choice and
 * scope; all factual claims come from the current assistant progress.
 */
export function reviewDecision(progress: string, focus: string): ReviewDecision | undefined {
  const choice = choiceFromFocus(focus);
  if (!choice) return undefined;
  const evidence = evidenceFor(progress, choice);
  if (!evidence) return undefined;
  const decision = `先别${actionText(choice)}`;
  const verb = /^(?:核对|验证|确认|检查|复核|对比|核实)$/u.test(evidence.verb) ? evidence.verb : "核实";
  const reason = evidence.gate
    ? `「${choice.object}」还要先核实现有记录，暂时不能算通过。`
    : `「${evidence.object}」还没${verb}，先别${actionText(choice)}。`;
  const reply = /(?:验收|测试|检查|复测)/u.test(evidence.object)
    ? `${decision}。查一下有没有${evidence.object}的结果，没看到结果就先不算通过。`
    : `${decision}。请核对${evidence.object}，查不到依据就先放一放。`;
  return { next: reply, reason, reply, replyWhy: reason };
}
