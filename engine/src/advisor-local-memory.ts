import { createHash } from "node:crypto";
import type { SecretScrubber } from "./scrubber";
import type { PortfolioEvidence } from "./portfolio";

export type LocalPortfolioHint = {
  next?: string;
  reason: string;
  reply?: string;
  replyWhy?: string;
  basis: string;
  threadNote: string;
};

export function safePortfolioItems(items: PortfolioEvidence[], scrubber: SecretScrubber) {
  return items.slice(0, 4).flatMap(item => {
    const id = /^P\d{1,3}$/u.test(item.id) ? item.id : "";
    const source = scrubber.scrub(item.source).replace(/[\r\n]/gu, " ").trim().slice(0, 120);
    const excerpt = scrubber.scrub(item.excerpt).replace(/[\r\n]{3,}/gu, "\n\n").trim().slice(0, 360);
    if (!id || !source || !excerpt || !["goal", "decision", "opportunity"].includes(item.kind)) return [];
    return [{ ...item, id, source, excerpt }];
  });
}

export function portfolioFingerprint(items: PortfolioEvidence[]) {
  const material = items.map(item => `${item.id}\u0000${item.kind}\u0000${item.source}\u0000${item.excerpt}`).join("\u0001");
  return `pf_${createHash("sha256").update(material).digest("hex").slice(0, 24)}`;
}

const stopDecision = /(?:停止|暂停|先不|不再|叫停|放弃|不值得|作废|撤回|弃用|stop|pause|drop)/iu;
const questionSignal = /(?:判断|价值|继续|投入|优化|改善|改进|提升|调整|打磨|比较|是否|值得|评测|评估|纠错|打分|样例|缺哪些|帮助|能否)/u;
const comparisonMarker = /(?:快|慢|高|低|多|少|长|短|强|弱|稳|不稳|提升|改善|优化|压缩|降低|增加|减少|更好|更差|fast|slow|high|low|better|worse)/iu;
const reusableAssetSignal = /(?:可复用|复用|可用于|可以用于|能用于|用来|拿来|对照|比较|现成|已有|整理(?:了|出)?|记录|样例|清单|表格|文档|材料|数据|截图|结果|资产)/u;

// These are language-level measurement families, not product/domain names. They
// let “样式/颜色” meet an older “外观” constraint, or “首字等待” meet an
// older “响应速度” constraint, without making every adjective a connection.
const comparableFactors: [string, RegExp][] = [
  ["appearance", /(?:外观|视觉|样式|风格|颜色|色彩|配色|界面美观|美观|颜值)/iu],
  ["latency", /(?:速度|快慢|响应|首字|等待|延迟|耗时|吞吐|性能|speed|latency|throughput)/iu],
  ["quality", /(?:质量|准确|正确|错误|可靠|稳定|评分|打分|标注|答案|quality|accuracy|reliab|score)/iu],
  ["coverage", /(?:覆盖|完整|缺口|范围|召回|遗漏|coverage|complete|recall)/iu],
  ["cost", /(?:成本|费用|价格|资源|功耗|cost|price|resource)/iu],
  ["usability", /(?:易用|可用|可读|阅读|操作|体验|清晰|usability|readab|experience)/iu],
  ["safety", /(?:安全|隐私|权限|风险|security|privacy|permission|risk)/iu],
];

function concreteTokens(text: string) {
  const stop = new Set(["当前", "这个", "那个", "项目", "问题", "结果", "是否", "值得", "继续", "帮助", "判断", "真正", "目标", "初衷", "我们", "我的", "进行", "使用", "系统", "方案", "数据", "资料", "材料", "记录", "内容", "东西", "效果", "情况", "方向", "功能", "任务", "工作", "方式", "方法", "过程", "部分", "方面", "因素", "重要", "关键"]);
  const normalized = text.normalize("NFKC").toLowerCase();
  const tokens = new Set((normalized.match(/[a-z][a-z0-9_-]{2,}/gu) ?? []).filter(token => !stop.has(token)));
  for (const run of normalized.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    for (let width = 2; width <= Math.min(6, run.length); width++) {
      for (let index = 0; index + width <= run.length; index++) {
        const token = run.slice(index, index + width);
        if (!stop.has(token)) tokens.add(token);
      }
    }
  }
  return tokens;
}

function sharesConcreteObject(left: string, right: string) {
  const leftTokens = concreteTokens(left);
  const rightTokens = concreteTokens(right);
  return [...leftTokens].some(token => [...rightTokens].some(other => {
    const shared = token.length <= other.length ? token : other;
    return (/[a-z]/u.test(shared) || shared.length >= 2)
      && (token.includes(other) || other.includes(token));
  }));
}

const genericPhrase = new Set(["重要", "关键", "必要", "优先", "目标", "结果", "东西", "方面", "因素"]);

function sharesExplicitPhrase(left: string, phrase: string) {
  const compactPhrase = phrase.normalize("NFKC").toLowerCase().replace(/[\s，,、；;：:。！？!?]+/gu, "");
  if ([...compactPhrase].length < 2 || genericPhrase.has(compactPhrase)) return false;
  const compactLeft = left.normalize("NFKC").toLowerCase().replace(/[\s，,、；;：:。！？!?]+/gu, "");
  if (compactLeft.includes(compactPhrase)) return true;
  return sharesConcreteObject(left, phrase);
}

function sharesComparableFactor(left: string, right: string) {
  // When two turns use different words for the same measurable factor (for
  // example a positive/negative pair), keep the relation broad. The concrete
  // target match remains mandatory, so this cannot turn a generic old metric
  // into a cross-project action.
  if (!comparisonMarker.test(left) && !questionSignal.test(left)) return false;
  return comparableFactors.some(([, pattern]) => pattern.test(left) && pattern.test(right));
}

function cleanPhrase(value: string) {
  return value.replace(/^[\s，,、；;：:是为让]+/u, "")
    .replace(/[。！？!?，,；;：:]$/u, "").trim();
}

function targetLabel(value: string) {
  const label = cleanPhrase(value)
    .replace(/^(?:相关)?(?:(?:核心|长期|项目)?目标|初衷|愿景|主线)\s*(?:是|为|：|:)\s*/u, "")
    .replace(/^(?:验证|评估|判断|检查|确认|比较|对照|测试|核对)\s*(?:是否|能否|能不能)?\s*/u, "")
    .trim();
  return label || cleanPhrase(value);
}

function goalParts(excerpt: string) {
  const body = excerpt
    .replace(/^.*?(?:核心目标|长期目标|项目目标|目标|初衷|愿景|主线)\s*(?:是|为|：|:)\s*/u, "")
    .trim();
  if (!body) return;
  const priority = body.match(/(?:我(?:们)?更看重|优先(?:看|保证)?|真正(?:要|想|是)|主要(?:看|是))\s*([^，,；;。]+)/u)?.[1];
  // A Chinese comma usually continues the same goal sentence. Prefer the
  // semicolon/sentence boundary, then remove a trailing negative constraint
  // from that sentence so the remembered target remains complete.
  const boundary = body.search(/[；;。！？!?]/u);
  const firstSegment = boundary >= 0 ? body.slice(0, boundary) : body;
  const standardMarker = firstSegment.search(/(?:最重要的?衡量标准|核心衡量标准|验收标准|衡量指标|评判标准|判断标准)/u);
  const negativeMarker = firstSegment.search(/(?:不追求|不在意|不是为了|不以|而不是|不重要|不关键|无所谓|不必|不在(?:验收|考核|评价)?标准)/u);
  const cutMarker = [standardMarker, negativeMarker].filter(index => index >= 0).sort((left, right) => left - right)[0] ?? -1;
  const cutComma = cutMarker >= 0
    ? Math.max(firstSegment.lastIndexOf("，", cutMarker), firstSegment.lastIndexOf(",", cutMarker)) : -1;
  const first = cutComma >= 0 ? firstSegment.slice(0, cutComma) : firstSegment;
  const secondaryMatch = body.match(/(?:不追求|不在意|不是为了|不以[^，,；;。]{0,12}为目标|而不是)\s*([^，,；;。]+)/u);
  const secondaryTail = cleanPhrase(secondaryMatch?.[1] ?? "");
  // Also understand “X 不重要/不关键” without assuming what domain X is.
  const secondaryBefore = body.match(/(?:^|[，,；;。])\s*([^，,；;。]{2,32}?)\s*(?:不重要|不关键|无所谓|不必(?:关注|考虑)|不在(?:验收|考核|评价)?标准|不是(?:验收|主要|核心)?目标|不属于(?:验收|评价)?标准|不作为(?:验收)?目标)/u)?.[1] ?? "";
  const secondaryAfter = body.match(/(?:不重要|不关键|无所谓|不必(?:关注|考虑)|不在(?:验收|考核|评价)?标准|不是(?:验收|主要|核心)?目标|不属于(?:验收|评价)?标准|不作为(?:验收)?目标)(?:的是|的)?\s*([^，,；;。]+)/u)?.[1] ?? "";
  const secondary = cleanPhrase(secondaryTail || secondaryBefore || secondaryAfter)
    .replace(/等(?:次要)?(?:因素|指标)$/u, "").trim();
  const standard = cleanPhrase(body.match(/(?:最重要的?衡量标准|核心衡量标准|验收标准|衡量指标|评判标准|判断标准)\s*(?:是|为|：|:)\s*([^；;。！？!?]+)/u)?.[1] ?? "");
  const nextRaw = (body.slice(boundary >= 0 ? boundary + 1 : body.length).split(/[；;]/u)[0] ?? "").trim();
  const nextClause = nextRaw.replace(/^[\s，,、；;：:]+/u, "")
    .replace(/[。！？!?，,；;：:]$/u, "").trim();
  const stagedPurpose = nextRaw && /^(?:让|使|帮助|用于|为了|能够|可以|负责|获取|形成|操作|理解|预测|学习|提出|设计|持续|完成|建立|发展)/u.test(nextRaw)
    ? `${cleanPhrase(first)}；${nextClause}` : cleanPhrase(first);
  const candidates = [cleanPhrase(priority ?? ""), stagedPurpose].filter(Boolean);
  const target = candidates[0] || candidates[1];
  if (!target) return;
  return { target, secondary, standard, body };
}

function itemLabel(item: PortfolioEvidence) {
  return item.excerpt
    .replace(/^我(?:们)?\s*(?:已经|已)?\s*(?:决定|确认|选择|同意|保留|停止|暂停)?\s*/u, "")
    .replace(/^(?:(?:已经|已)\s*)?(?:整理出|整理了|有|具备|形成了|准备好)\s*/u, "")
    .split(/[，。；;：:]/u)[0].trim() || "这条记录";
}

function shortAssetLabel(value: string) {
  const label = value
    .replace(/^(?:(?:已经|已)\s*)?(?:整理出|整理了|有|具备|形成了|准备好)\s*/u, "")
    .replace(/^(?:已有|现成|一套|一份|一组|一批|可复用的?)\s*/u, "")
    .replace(/(?:\s*(?:和|及|、)\s*)?(?:人工)?(?:打分|评分|标注|标签|评分规则|打分规则|验收标准|验收条件)$/u, "")
    .replace(/[，,、；;：:]$/u, "")
    .trim();
  if (!label || /^(?:记录|材料|资料|数据|样例|结果|内容|东西)$/u.test(label)) return "已有样例";
  if ([...label].length <= 24) return label;
  const clause = label.split(/(?:和|及|、|，|,)/u).map(part => part.trim())
    .find(part => [...part].length >= 4 && [...part].length <= 24);
  if (clause) return clause;
  const end = label.slice(0, 28).match(/^(.+?(?:记录|样例|标签|规则|表格|数据|结果|材料))/u)?.[1];
  return end?.slice(0, 24) || [...label].slice(0, 24).join("");
}

function reviewStandard(excerpt: string) {
  if (/(?:验收标准|验收条件)/u.test(excerpt)) return "原来的验收标准";
  if (/(?:打分规则|评分标准)/u.test(excerpt)) return "原来的评分标准";
  if (/(?:人工打分|人工评分|人评)/u.test(excerpt)) return "人工打分";
  if (/(?:人工标注|标签)/u.test(excerpt)) return "原来的标注标准";
  return "原来的验收标准";
}

function reusableAsset(item: PortfolioEvidence, context: string) {
  // “可复用/资产/结果” is a claim, not proof that a usable evaluation
  // material exists. Require a concrete carrier such as samples, labels,
  // records, scores or an acceptance rule before proposing another check.
  if (!/(?:真实|人工|样本|样例|记录|数据|标签|标注|打分|评分|规则|清单|表格|报告|基准|测量|错误|复核|验收)/u.test(item.excerpt)) return;
  if (!reusableAssetSignal.test(item.excerpt)) return;
  const label = itemLabel(item);
  if (!label || /^(?:一些|已有|现成|相关|这条|一份|一套)?(?:记录|资料|材料|东西|内容|资产|结果|数据)$/u.test(label)
    || /(?:一些|某些|若干)(?:记录|资料|材料|东西|内容|结果|数据)$/u.test(label)) return;
  const purpose = item.excerpt.match(/(?:可用于|可以用于|能用于|用来|复用来|拿来|对照|比较)\s*([^，。；;]+)/u)?.[1]
    ?.replace(/^(?:当前|本轮|这次|后续)\s*/u, "").trim() ?? "";
  const related = sharesConcreteObject(context, label)
    || Boolean(purpose && sharesConcreteObject(context, purpose));
  if (!related) return;
  return { label: shortAssetLabel(label), purpose, standard: reviewStandard(item.excerpt) };
}

function riskParts(excerpt: string) {
  const decision = excerpt.match(/(?:我(?:们)?\s*)?(?:决定|确认|选择)\s*(?:停止|暂停|不再|作废|撤回|弃用|不用)/u);
  const beforeDecision = (decision ? excerpt.slice(0, decision.index) : excerpt)
    .split(/[，。；;]/u)[0].trim();
  const afterDecision = decision ? excerpt.slice((decision.index ?? 0) + decision[0].length)
    .split(/[。]/u)[0].trim() : "";
  const segments = [beforeDecision, afterDecision].filter(Boolean)
    .map(value => value.replace(/^(?:我(?:发现|确认|判断|认为)|这次|目前|当前)\s*/u, "").trim());
  const invalidPattern = /(?:无证据|证据不足|标注(?:错了|有误|错误|不准|不一致)|标签(?:错了|有误|错误|不准|不一致)|不可用|不能用|不可靠|不准确|不一致|不完整|不合格|不可比|失效|失败|报错|错误|过期|污染|有问题|不适合|不应作为|不能作为|缺少(?:依据|数据|记录)|无法(?:复现|核对|比较|判断))/u;
  for (const segment of segments) {
    // Preserve a stated reason such as “因版本变化失效” instead of turning
    // it into the generic “缺少可靠依据”.
    const reason = segment.match(/^(?:使用|用|采用|拿|复用)?\s*(?<object>[^，。；;：:]{2,40}?)(?:\s*[:：]\s*|因(?:为|于)|原因是)\s*(?<cause>[^，。；;]{2,64})/u);
    if (reason?.groups?.object && reason.groups.cause) {
      const object = reason.groups.object.trim().replace(/的$/u, "");
      const cause = reason.groups.cause.trim();
      if (object.length >= 2 && !/^(?:这|该|这个|那个|一条|一份|一批)$/u.test(object)) return { object, cause };
    }
    const invalid = segment.match(/^(?<object>.+?)(?:的)?(?<cause>标注(?:错了|有误|错误|不准|不一致)|标签(?:错了|有误|错误|不准|不一致)|不可用|不能用|不可靠|不准确|不一致|不完整|不合格|不可比|失效|失败|报错|错误|过期|污染|有问题|不适合|不应作为|不能作为|缺少(?:依据|数据|记录)|无法(?:复现|核对|比较|判断))(?<tail>.*)$/u);
    if (invalid?.groups?.object && invalid.groups.cause) {
      const object = invalid.groups.object.trim().replace(/的$/u, "");
      const cause = `${invalid.groups.cause}${invalid.groups.tail ?? ""}`.trim();
      if (object.length >= 2 && !/^(?:这|该|这个|那个|一条|一份|一批)$/u.test(object)) return { object, cause };
    }
  }
  const fallback = segments.find(segment => invalidPattern.test(segment));
  if (fallback) {
    const evidence = fallback.match(/^(?:无证据|证据不足|失败|报错|错误|失效|不可靠|不准确|不可用)(?:的)?(.+)$/u);
    if (evidence?.[1]) return { object: evidence[1].trim(), cause: "缺少可靠依据" };
  }
  return;
}

function noteFor(item: PortfolioEvidence, label: string) {
  let excerpt = item.excerpt;
  if (label === "相关初衷") {
    // The card already supplies the label. Strip one or more copied
    // “初衷是/目标是” wrappers so the small window does not say
    // “相关初衷：初衷是……”.
    for (let attempt = 0; attempt < 2; attempt++) {
      const cleaned = excerpt.replace(/^(?:相关)?(?:(?:核心|长期|项目)?目标|初衷|愿景|主线)\s*(?:是|为|：|:)\s*/u, "").trim();
      if (cleaned === excerpt) break;
      excerpt = cleaned;
    }
  }
  return `${label}：${excerpt}`;
}

const decisionFocusSignal = /(?:是否|要不要|值不值得|该不该|怎么选|取舍|继续|投入|优化|改善|改进|提升|调整|打磨|评测|评估|纠错|比较|对照|核对|判断|决定|缺哪些)/u;
const nonDecisionWorkSignal = /(?:生成|写(?:个|一份|成)?|整理(?:路线|提示|文档|资料|计划)?|查(?:资料|找)|查询|调研|研究|学习|参考|交接|已(?:经)?(?:交付|完成)|发布|部署|实现|开发)/u;

function isDecisionFocus(focus: string) {
  return Boolean(focus.trim() && decisionFocusSignal.test(focus) && !nonDecisionWorkSignal.test(focus));
}

function explicitEntityMatches(item: PortfolioEvidence, focus: string) {
  const sourceLabels = item.source.split(/\s*[·|/]\s*/u).map(value => value.trim()).filter(Boolean);
  const candidates = [...sourceLabels, ...(item.excerpt.match(/[A-Z][A-Za-z0-9_-]{2,}|[\p{Script=Han}]{4,}/gu) ?? [])]
    .map(value => value.trim())
    .filter(value => value.length >= 4 && !/^DeepSeek(?: Harness)?$/iu.test(value)
      && !/^Codex$/iu.test(value) && !/^20\d\d(?:-\d\d){2}$/u.test(value)
      && !/(?:项目|系统|平台|方案|资料|记录|对话)$/.test(value));
  const current = focus.normalize("NFKC").toLocaleLowerCase();
  return candidates.some(value => current.includes(value.normalize("NFKC").toLocaleLowerCase()));
}

function settledContext(focus: string, progress: string) {
  return /(?:先到(?:此|这)|先停|暂停|停止|保留(?:当前|原版)|继续用(?:原版|当前)|收益不大|已(?:经)?(?:交付|完成))/u.test(`${focus} ${progress}`);
}

function isPlainStatusBrief(focus: string) {
  return /^(?:当前|现在|本轮)(?:先)?(?:整理|查看|汇总|记录|核对)结果[^。！？!?]{0,12}[。！？!?]?$/u.test(focus)
    && !/(?:生成|交接|提示词|路线|文档)/u.test(focus);
}

function sourceProjectMatches(item: PortfolioEvidence, focus: string) {
  // Only the first question sentence establishes the named project. A later
  // quoted/reference sentence must not retroactively make an unrelated turn
  // eligible for background recall.
  const current = focus.split(/[。！？!?]/u, 1)[0]!.normalize("NFKC").toLocaleLowerCase();
  const hasExactEntity = (entity: string) => {
    const normalized = entity.normalize("NFKC").toLocaleLowerCase();
    if (!/[a-z0-9_-]/iu.test(normalized)) return current.includes(normalized);
    const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, "iu").test(current);
  };
  return item.source.split(/\s*[·|/]\s*/u)
    .map(value => value.trim())
    .filter(value => value.length >= 4 && !/^DeepSeek(?: Harness)?$/iu.test(value)
      && !/^Codex$/iu.test(value) && !/^20\d\d(?:-\d\d){2}$/u.test(value))
    .some(hasExactEntity);
}

function backgroundImprovementQuestion(focus: string) {
  // “完善什么” is a decision-shaped recall request, but not an instruction
  // to execute an old opportunity. Keep it separate from the action lane so a
  // same-name standard can be shown without opening unrelated recommendations.
  const first = focus.split(/[。！？!?]/u, 1)[0]!.trim();
  const questionLike = /[？?]|(?:什么|哪些|是否|要不要|值得|怎么|还能|需要)/u.test(first);
  const executionCommand = /^(?:请|帮我|麻烦|执行|修改|新增|删除|实现|开发|直接|马上|发布|部署|写入|保存|发送|提交)(?:\s|$)/u.test(first)
    || /(?:请|帮我|麻烦)\s*(?:直接|马上)?(?:修改|新增|删除|实现|开发|发布|部署|写入|保存|发送|提交)/u.test(first);
  return Boolean(first && questionLike && /(?:完善|改进|优化|打磨|加功能|加特性)/u.test(first)
    && !nonDecisionWorkSignal.test(first) && !executionCommand);
}

function currentHasResult(focus: string, progress: string) {
  const text = `${focus} ${progress}`;
  if (/(?:还(?:没有|没)|尚未|未(?:完成|验证|通过)|没看出|仍在|只是(?:讨论|计划)|待(?:验证|完成)|没有(?:明确)?结果)/u.test(text)) return false;
  return /(?:已(?:经)?(?:完成|验证|交付|发布|上线|通过|解决)|实测(?:结果)?|结果(?:显示|证明)|确认(?:可用|通过|完成)|跑通|稳定运行|得到(?:结果|数据)|拿到(?:结果|数据)|验收(?:通过|完成))/u.test(text);
}

/**
 * Turn only attributable portfolio evidence into one local hint. This layer
 * deliberately knows no project names: goals and risks are extracted from
 * the evidence itself, while a weak first card cannot hide a later strong one.
 */
export function localPortfolioHint(items: PortfolioEvidence[], focus: string, progress: string): LocalPortfolioHint | undefined {
  const context = `${focus} ${progress}`;
  const basisFor = (item: PortfolioEvidence) => `历史证据 ${item.id} · ${item.source}`;
  // Try every explicit goal. A first goal can be valid but unrelated; a later
  // one may contain the concrete noun and negative constraint that matter now.
  const goalCandidates = items.flatMap(item => {
    if (item.kind !== "goal") return [];
    const parts = goalParts(item.excerpt);
    return parts ? [{ item, parts }] : [];
  });
  for (const { item: goalCandidate, parts } of goalCandidates) {
    const targetMatches = sharesConcreteObject(context, parts.target);
    const secondaryMatches = Boolean(parts.secondary && (sharesExplicitPhrase(focus, parts.secondary)
      || sharesComparableFactor(focus, parts.secondary)));
    const consideringSecondary = isDecisionFocus(focus)
      && secondaryMatches
      && targetMatches;
    if (consideringSecondary) {
      const next = `先验证「${targetLabel(parts.target)}」，再决定是否继续。`;
      return { next,
        reason: `原记录把「${parts.secondary}」放在次要位置，先按主要结果判断。`,
        reply: next, replyWhy: "先按主要结果判断价值。",
        basis: basisFor(goalCandidate), threadNote: noteFor(goalCandidate, "相关初衷") };
    }
  }

  const withdrawn = items.find(item => item.kind === "decision" && stopDecision.test(item.excerpt));
  if (withdrawn) {
    const risk = riskParts(withdrawn.excerpt);
    const basis = basisFor(withdrawn);
    const threadNote = noteFor(withdrawn, "历史风险");
    if (risk) {
      const useForScore = /(?:评分|打分|评测|样例|标注)/u.test(`${withdrawn.excerpt} ${context}`);
      const suffix = useForScore ? "先别拿它当评分标准。" : "先别把它当当前判断依据。";
      const next = `「${risk.object}」${risk.cause}，${suffix}`;
      return { next, reason: "这条风险只针对这份材料，不等于整个方向失效。",
        basis, threadNote };
    }
  }

  const questionTarget = isDecisionFocus(focus);
  for (const item of items) {
    if (item.kind !== "opportunity" || !questionTarget) continue;
    const asset = reusableAsset(item, focus);
    if (!asset) continue;
    const label = asset.label;
    const basis = basisFor(item);
    const threadNote = noteFor(item, "可复用材料");
    const questionMetric = /(?:速度|质量|可靠性|准确率|效果|收益|稳定性)/u.exec(focus)?.[0];
    const metric = /(?:人工打分|判断质量|回答质量|纠错样例|错误记录|复核表|评测结果|对照结果)/u.test(item.excerpt)
      ? "回答质量" : asset.purpose || "当前结果";
    const evaluationQuestion = /(?:另(?:做|起|建)|单独|评测|评估|纠错|样例|打分|标签|验收|对照|比较)/u.test(focus);
    const qualityReview = /(?:人工打分|判断质量|回答质量|纠错样例|错误记录|复核表|评测|对照|标签|标注|验收)/u.test(item.excerpt)
      && /(?:评测|评估|纠错|打分|样例|质量|可靠|判断|验收|对照|比较)/u.test(context);
    if (qualityReview && evaluationQuestion) {
      const hasHumanScore = /(?:人工打分|人工评分|人工标注|人评)/u.test(item.excerpt);
      const sampleLabel = shortAssetLabel(label);
      const next = hasHumanScore
        ? `先用${sampleLabel}对照人工打分跑一轮，缺什么再补。`
        : `先用${sampleLabel}按${asset.standard}跑一轮，缺什么再补。`;
      return { next, reason: "先按原来的验收标准看缺口，不另起一套。", reply: next,
        replyWhy: "先对照现有标准。", basis, threadNote };
    }
    const criterion = questionMetric && questionMetric !== metric
      ? `；${questionMetric}没稳定提升时，再决定是否继续`
      : "，看看结果有没有改善，再决定是否继续";
    const next = asset.purpose && !questionMetric
      ? `先用「${label}」核对${asset.purpose}，再决定是否继续。`
      : `先拿「${label}」比较${metric}${criterion}。`;
    return { next, reason: `这组旧材料能测到${metric}，可补上当前取舍的依据。`,
      reply: next, replyWhy: "先用证据决定是否继续。", basis, threadNote };
  }

  // “还需要完善什么” asks for a named project's decision context, not a
  // new task. Only a same-name source with an explicit standard may enter this
  // display-only lane; a current result or a stop boundary keeps it quiet.
  if (!settledContext(focus, progress) && !currentHasResult(focus, progress)
    && backgroundImprovementQuestion(focus)) {
    const background = goalCandidates.find(({ item, parts }) =>
      sourceProjectMatches(item, focus) && Boolean(parts.standard));
    if (background) {
      return {
        reason: "保留同名项目的验收标准作背景，不新增行动。",
        basis: basisFor(background.item),
        threadNote: `相关初衷：以${background.parts.standard}为准`,
      };
    }
  }

  // A named project can benefit from one concise purpose reminder even when
  // there is no better action. Keep it as threadNote only; a closed/settled
  // conversation must remain quiet.
  if (!settledContext(focus, progress) && (isDecisionFocus(focus) || isPlainStatusBrief(focus))) {
    const background = goalCandidates.find(({ item, parts }) =>
      explicitEntityMatches(item, focus) || isPlainStatusBrief(focus));
    if (background) {
      const target = targetLabel(background.parts.target);
      const standard = background.parts.standard ? `；衡量标准：${background.parts.standard}` : "";
      const combined = `相关初衷：${target}${standard}`;
      return {
        reason: "只作取舍背景，不新增任务。",
        basis: basisFor(background.item),
        threadNote: combined.length <= 86 || !background.parts.standard
          ? combined : `相关初衷：以${background.parts.standard}为准`,
      };
    }
  }
  return;
}
