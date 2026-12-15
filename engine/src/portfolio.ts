import { SecretScrubber } from "./scrubber";
import { readCombinedAdvisorHistory, type HistoryTurn } from "./portfolio-history";

/** A short, attributable piece of the user's earlier work. */
export type PortfolioEvidence = {
  id: string;
  source: string;
  excerpt: string;
  kind: "goal" | "decision" | "opportunity";
};

/** Derived facts are recomputed from history instead of maintained by the user. */
export type PortfolioMemory = {
  kind: "goal" | "decision" | "preference" | "opportunity";
  project: string;
  date: string;
  excerpt: string;
  source?: "codex" | "harness";
  active: boolean;
};

const MAX_CARDS = 4;
const MAX_TOTAL = 550;
const MAX_EXCERPT = 142;
const unsafe = /(?:<\/?(?:system|environment|instructions|tool|function|result|message)\b|<send_user_message_question_reply|AGENTS\.md instructions|#\s*files mentioned|(?:^|\n)\s*(?:assistant|tool|system)\s*[:：]|(?:^|\n)\s*```)/iu;
const secret = /(?:password|passwd|secret|token|bearer|api[\s_-]*key|私钥|密钥|口令|密码|访问令牌|身份证|银行卡|手机号|电话号码|邮箱(?:地址)?|住址|https?:\/\/|www\.|\bsk-[a-z0-9_-]{8,}\b|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/iu;
const privateData = /(?:\/(?:Users|private\/var|var\/folders|tmp|Volumes)\/|\b[A-Za-z]:\\|(?:^|\s)~\/)/u;
const command = /(?:^|[。！？!?；;]\s*)(?:请|帮我|麻烦|执行|运行|打开|修改|删除|发布|部署|写入|保存|发送|提交|安装|升级|重启)(?=\s|$|[，,。！？!?；;：:]|[A-Za-z0-9_./:-])|(?:^|\s)(?:run|execute|delete|deploy|install)\b/iu;
const forwardedTranscript = /(?:<goal_round\b|background\s+subagent|subagent\s+[^。]{0,48}(?:finished|completed)|cannot\s+receive\s+follow[- ]up|closing\s+message)/iu;
const question = /(?:(?:是否|能否|能不能|要不要|为什么|怎么|如何|哪个|哪些|什么|吗|呢|吧)[？?]?|[？?])$/u;
// “提出假设” is a stable scientific goal. Reject uncertainty claims at the
// sentence boundary while keeping hypothesis-building as useful context.
const uncertaintyClaim = /^(?:可能|也许|大概|或许|应该|似乎|猜测|推测|假设|如果|maybe|perhaps|probably|guess|if\b)|(?:我|我们)?(?:可能|也许|大概|或许|应该|似乎|猜测|推测)(?=\s|[，,。！？!?])/iu;

const goalSignal = /(?:核心目标|项目目标|长期目标|目标是|目标为|初衷(?:是|为|：|:)?|愿景(?:是|为|：|:)?|主线(?:目标|是|为|：|:|改成|改为|调整|转向|换成)|五年以后|最终想|真正想|想做成|希望成为|使命|长期想|my\s+(?:long[- ]term\s+)?goal|mission|i\s+want\s+to\s+build|i\s+am\s+trying\s+to\s+build)/iu;
const decisionSignal = /(?:我(?:们)?(?:决定|选|选择|确认|认可|同意|保留|放弃|停止|暂停|叫停|取消|清除|删掉|不再|先不|暂不|改成|改为|转向|继续用|到此为止)|就按|先停|先保留|收益不大|不值得|优先|决定|choose|selected|decided|keep|stop|pause|cancel|drop|switch|prioriti[sz]e|go with|not worth)/iu;
const opportunitySignal = /(?:跨项目|其他项目|另一个项目|项目之间|这两个项目|同时解决|互相|复用|借用|接入|组合|结合|迁移|还能用于|可以用于|用于另一个|已有.{0,18}(?:解决|能力|结果).{0,18}(?:缺口|问题|项目)|关联起来|共同主线|共用|交叉|cross[- ]project|another project|reuse|reus(?:e|able)|combine|connect|leverage|apply\s+(?:it|this).{0,18}(?:to|in)|shared capability)/iu;
const assetSignal = /(?:已有|拥有|具备|现成|已经解决|整理出|错误记录|样例|打分|完成了|可?以?复用|能复用|能力|结果|资产|built|have|solved|available|works|capability|asset)/iu;
const completedAssetSignal = /(?:已经|已(?:有|经|整理|完成|找到|具备|建立|产出|准备)|现有|现成|拥有|具备|整理(?:出|了|好)?|收集(?:了)?|记录(?:了)?|找到|完成(?:了)?|做(?:了)?|建成|产出|拿到|准备好|built|have|solved|available|works|ready)/iu;
const needSignal = /(?:需要|缺少|缺|卡在|困难|瓶颈|想要|希望|评估|验证|判断|问题|需求|没法|无法|need|missing|stuck|blocked|evaluate|validate|assess|want|requirement|gap)/iu;
const preferenceSignal = /(?:我(?:更)?(?:喜欢|偏好|习惯)|对我来说|我的原则|我不想|我不希望|不要(?:再)?|别(?:再)?|prefer|preference|i\s+(?:like|prefer|don't\s+want)|my\s+principle)/iu;
const evaluationNeedSignal = /(?:判断|评估|验证|质量|可靠|对照|比较|评测|稳定性|基准|evaluate|validate|quality|reliab|benchmark|compare)/iu;
const concreteEvidenceSignal = /(?:错误|复核|对照|比较|评测|基准|记录|样本|benchmark|quality|reliab|compare)/iu;
// Metrics are part of a goal when they say how the goal will be judged. Keep
// this generic: a project may use seconds, a success rate, an error count, or
// a qualitative acceptance bar.
const goalMetricSignal = /(?:衡量|标准|指标|验收|判断标准|以.{0,24}(?:为准|为标准)|不超过|少于|以内|至少|达到|低于|高于|阈值|秒|分钟|小时|token|成功率|准确率|错误率|延迟|等待|响应|速度|质量|可靠|稳定|思考负担|选择成本|可复用|能在.{0,20}(?:内|中)|within\s+\d+|\d+\s*(?:s|sec|second|ms|minute|%|percent))/iu;
// A request is not an asset. Keep it out of the opportunity lane even when a
// user phrases the request in the middle of a longer sentence (for example,
// “为了评估质量，我想找专家……”). This is deliberately generic rather than
// tied to a project or a particular kind of expert.
const requestLike = /(?:^(?:请|你|要不|然后|先看看|看看|如何|怎么|给我|帮我|麻烦|建议|推荐|寻找|查找|我(?:想|希望|需要|计划|打算|准备|将要))|(?:^|[，,。；;：:]\s*)(?:请|你|帮我|麻烦|我(?:想|要|需要|希望|计划|打算|准备)(?:要|找|知道|做|让|请|建立|实现|获得)?|需要|希望|计划|打算|准备|建议|推荐|找|寻找|查找)|(?:你(?:看看|结合|可以|先|能不能|帮我)|和我讨论|需要我|告诉我|准备怎么|看看怎么|我想(?:说|问|知道|要不要|找)|(?:^|[，,。])可以(?:按|先|直接|结合|用))|(?:需要|希望|想(?:要|找)?|要找|找|寻找|查找|招募|邀请|联系|请教).{0,20}(?:专家|review|评审|顾问)|(?:专家|review|评审|顾问).{0,20}(?:帮我|帮忙|给我|咨询|比较|评估|打分))/iu;

const durableDecisionSignal = /(?:我(?:们)?(?:决定|选|选择|确认|认可|保留|放弃|停止|暂停|叫停|取消|清除|删掉|不再|先不|暂不|改成|改为|转向|继续用)|就按|先停|先保留|收益不大|不值得|优先|choose|selected|decided|keep|stop|pause|cancel|drop|switch|prioriti[sz]e|go with|not worth)/iu;

// “不要/暂停” inside a goal is often a constraint on implementation, not a
// withdrawal of the goal. A goal is retired only when the later text names the
// goal/line itself and couples that reference to a change or cancellation.
const goalCancellationSignal = /^(?:[-*#\d.)\s]*(?:我(?:们)?(?:决定|选择|打算|准备)?\s*)?(?:取消|放弃|停止|暂停|作废|撤回|撤销|不再).{0,24}(?:长期|核心|项目)?(?:目标|主线|愿景|初衷|这条主线|这个目标|该目标)|[-*#\d.)\s]*(?:长期|核心|项目)?(?:目标|主线|愿景|初衷|这条主线|这个目标|该目标).{0,24}(?:取消|放弃|停止|暂停|作废|撤回|撤销|不再)|[-*#\d.)\s]*(?:这条|该|这个|原来的|上一条)(?:主线|目标|愿景|初衷).{0,24}(?:不要|不做|暂停|停止|放弃|取消|改成|改为))/iu;
const explicitFactReference = /(?:这(?:批|份|组|项|个)|上述|前面(?:的)?|原来(?:的)?|上一(?:个|项|轮)|同一(?:个|项)|该(?:目标|主线|愿景|初衷|决定|方案|记录|资产|结果|选择)|这个(?:目标|主线|愿景|初衷|决定|方案|记录|资产|结果|选择))/iu;
const imperativeGoalSignal = /(?:^|[。！？!?；;]\s*)(?:\/goal\b|请|帮我|麻烦|执行|运行|打开|修改|删除|发布|部署|写入|保存|发送|提交|安装|升级|重启|先(?:帮我|把|做|看|核对)|然后|接下来|继续(?:加|做|补)|补一个|实现|做一个|检查|核对|寻找|查找|推荐)(?=\s|$|[，,。！？!?；;：:]|[\p{L}\p{N}_./:-])/iu;

function completedAssetEvidence(text: string) {
  return completedAssetSignal.test(text) && assetSignal.test(text);
}

function opportunityEvidence(text: string) {
  return opportunitySignal.test(text) && completedAssetEvidence(text) && !requestLike.test(text);
}

function hasDurableSentence(text: string) {
  return text.split(/(?<=[。！？!?；;])\s*/u).some(sentence => !question.test(sentence)
    && (goalSignal.test(sentence) || durableDecisionSignal.test(sentence)
      || preferenceSignal.test(sentence) || opportunityEvidence(sentence)));
}
const genericAnchors = new Set([
  "我", "我们", "你", "你们", "自己", "好啊", "好的", "可以", "觉得", "希望", "想要", "需要", "决定", "选择", "确认", "同意", "保留", "继续", "停止", "暂停", "放弃", "推进", "采用", "开始", "先", "下一步", "今天", "明天", "是否", "能否", "能不能", "如何", "为什么", "值得", "发现", "跨项目", "机会", "相关",
  "本机", "本地", "模型", "项目", "系统", "对话", "问题", "目标", "现在", "当前", "这个", "那个", "实验", "测试", "进行", "使用", "能力", "结果", "功能", "方向", "工作", "设备", "数据", "服务", "记忆", "速度", "回答", "研究", "助手", "加速", "投入", "价值", "专家", "阶段", "路线", "优先", "入口", "取舍", "增加", "继续",
  "the", "and", "for", "with", "from", "project", "system", "model", "problem", "goal", "current", "next", "work", "data", "result", "need", "want", "have", "keep", "make", "use", "find", "help", "thing", "something", "decision", "decided", "feel", "feels", "hope", "choose", "chosen", "selected", "agree", "idea", "plan", "test", "build", "run", "subagent", "assistant", "background", "engine", "session", "message", "status", "output", "input", "round",
]);

const MAX_SOURCE = 4_000;

function normalize(text: string): string {
  return text.replace(/\r\n?/gu, " ").replace(/\s+/gu, " ").trim();
}

function sourceName(project: string, date: string, source?: "codex" | "harness"): string {
  const cleanProject = normalize(project).replace(/[\\/\\\\]/gu, " ").slice(0, 48).trim();
  const cleanDate = /^\d{4}-\d{2}-\d{2}/u.exec(date)?.[0] ?? "历史对话";
  const sourceLabel = source === "harness" ? "DeepSeek Harness" : source === "codex" ? "Codex" : "";
  const label = cleanProject ? `${cleanProject} · ${cleanDate}` : cleanDate;
  return sourceLabel ? `${sourceLabel} · ${label}` : label;
}

function compact(text: string): string {
  const clean = normalize(text)
    .replace(/^\s*(?:user|用户)\s*[:：]\s*/iu, "")
    .replace(/(?:^|\s)(?:Files mentioned by the user|Image attachment)[:：].*$/iu, "")
    .trim();
  if (!clean || clean.length > 680) {
    const first = clean.split(/(?<=[。！？!?])\s*/u).find(part => part.length >= 10) ?? clean;
    return first.slice(0, MAX_EXCERPT).trim();
  }
  const sentences = clean.split(/(?<=[。！？!?])\s*/u).filter(Boolean);
  const signalled = sentences.find(sentence => (goalSignal.test(sentence) || decisionSignal.test(sentence)
    || opportunitySignal.test(sentence) || preferenceSignal.test(sentence)));
  const meaningful = sentences.find(sentence => sentence.length >= 10 && !question.test(sentence));
  const chosen = signalled ?? meaningful ?? clean;
  if ([...chosen].length <= MAX_EXCERPT) return chosen;
  const clauses = chosen.split(/[，,；;]/u).map(item => item.trim()).filter(Boolean);
  const first = clauses[0] ?? chosen;
  return [...first].length <= MAX_EXCERPT ? first : [...first].slice(0, MAX_EXCERPT - 1).join("") + "…";
}

function safeSourceText(text: string, scrubber: SecretScrubber): string {
  if (typeof text !== "string" || unsafe.test(text) || forwardedTranscript.test(text)
    || secret.test(text) || privateData.test(text)
    // A /goal turn may contain an imperative around the actual goal. Keep the
    // scrubbed turn so goal extraction can retain the target/metric clauses;
    // ordinary command-shaped turns remain excluded below.
    || (command.test(text) && !goalSignal.test(text))) return "";
  const clean = normalize(scrubber.scrub(text));
  if (!clean || unsafe.test(clean) || secret.test(clean) || privateData.test(clean) || uncertaintyClaim.test(clean)) return "";
  // A long turn may contain a durable goal followed by a question. Keep the
  // safe source for matching; compact() will choose the meaningful segment.
  if (question.test(clean) && !hasDurableSentence(clean)) return "";
  return clean.slice(0, MAX_SOURCE);
}

function safeText(text: string, scrubber: SecretScrubber): string {
  const clean = safeSourceText(text, scrubber);
  if (!clean) return "";
  const excerpt = compact(clean);
  if (!excerpt || unsafe.test(excerpt) || secret.test(excerpt) || privateData.test(excerpt) || question.test(excerpt)) return "";
  // Keep this layer about decisions and intentions, rather than a pasted plan.
  if (/^(?:好的|好啊|可以|继续|收到|谢谢|cool|ok|okay)[。！!]?$/iu.test(excerpt)) return "";
  return excerpt;
}

function goalSegments(text: string): string[] {
  // Some clients flatten pasted line breaks to “\\ &#x20;”. Treat those
  // transport separators and arrows like paragraph boundaries without
  // depending on any project or brand vocabulary.
  return text.split(/(?:\\+\s*(?:&#x20;)?\s*|&#x20;|[↓→➜⇒]|\r?\n+|(?<=[。！？!?；;])\s*)/u)
    .map(part => normalize(part).replace(/^[；;，,。:：]+/u, ""))
    .filter(part => part.length >= 4);
}

type GoalSegment = { text: string; stage: number; order: number };

/**
 * Keep stage separators distinct from semicolon clauses. A semicolon usually
 * adds a constraint or acceptance bar to the same goal; an arrow/escaped
 * spacing/new line often starts the next phase. This distinction prevents a
 * query for one stage from importing the next stage's goal.
 */
function detailedGoalSegments(text: string): GoalSegment[] {
  // The downward arrow is the stage boundary. Escaped spaces/line breaks are
  // only sentence separators inside that stage; splitting them into stages
  // made a project name win while dropping its adjacent purpose/metric.
  const stages = text.split(/[↓→➜⇒]/u);
  const result: GoalSegment[] = [];
  let order = 0;
  stages.forEach((stageText, stage) => {
    stageText.split(/(?:\\+\s*(?:&#x20;)?\s*|&#x20;|\r?\n+|(?<=[。！？!?；;])\s*)/u)
      .map(part => normalize(part).replace(/^[；;，,。:：]+/u, ""))
      .filter(part => part.length >= 4)
      .forEach(part => result.push({ text: part, stage, order: order++ }));
  });
  return result;
}

function stripGoalPrefix(text: string) {
  return normalize(text)
    .replace(/^\/goal\s*/iu, "")
    .replace(/^(?:请|帮我|麻烦)\s*/u, "")
    .replace(/[*_`~]/gu, "")
    .replace(/^[#>-]+\s*/u, "")
    .replace(/^[；;，,。:：\s]+/u, "")
    .replace(/([。！？!?])\s*[；;]/gu, "$1")
    .replace(/[；;]{2,}/gu, "；")
    .replace(/\s+([。！？!?；;，,：:])/gu, "$1")
    .trim();
}

function goalCommandPart(text: string) {
  const clean = stripGoalPrefix(text);
  return imperativeGoalSignal.test(clean) && !goalSignal.test(clean);
}

function goalMetricPart(text: string) {
  return goalMetricSignal.test(text);
}

function goalTargetPart(text: string) {
  return goalSignal.test(text) || purposeLike.test(text)
    || /(?:让|使|帮助|用于|为了|建立|形成|做到|减少|提升|改善|实现).{0,60}(?:项目|系统|主线|思路|目标|结果|能力)/u.test(text);
}

function goalEntityMatches(current: string, segment: string) {
  const entities = current.match(/[A-Z][A-Za-z0-9_-]{3,}/gu) ?? [];
  return entities.some(entity => segment.toLocaleLowerCase().includes(entity.toLocaleLowerCase()));
}

function segmentRelevance(current: string, segment: GoalSegment) {
  const link = relevance(current, segment.text);
  return link.score + (goalEntityMatches(current, segment.text) ? 5 : 0)
    + (goalTargetPart(segment.text) ? 1 : 0) + (goalMetricPart(segment.text) ? 0.5 : 0)
    - (goalCommandPart(segment.text) ? 3 : 0);
}

function goalPartExcerpt(text: string) {
  const clean = stripGoalPrefix(text).replace(/[。！？!?；;]+$/u, "").trim();
  if (!clean) return "";
  if ([...clean].length <= MAX_EXCERPT) return clean;
  return compact(clean);
}

const purposeLike = /(?:让|使|帮助|用于|为了|能够|可以|负责|获取|形成|操作|理解|预测|学习|提出|设计|持续|完成|建立|发展)/u;

function joinGoalSegments(parts: string[]) {
  const joined = normalize(parts.filter(Boolean).join("；"));
  return [...joined].length <= MAX_EXCERPT
    ? joined : [...joined].slice(0, MAX_EXCERPT - 1).join("") + "…";
}

function excerptForCurrent(text: string, current: string): string {
  const base = compact(text);
  if (!goalSignal.test(text)) return base;
  const segments = detailedGoalSegments(text);
  if (!segments.length) return base;

  // Do this before entity/stage matching. A short goal often has the exact
  // shape “target；negative constraint；acceptance metric”; selecting the
  // entity clause first would silently discard the condition after the
  // semicolon.
  const shortText = stripGoalPrefix(text);
  const shortHasImperative = imperativeGoalSignal.test(shortText);
  if (!shortHasImperative && !/[↓→➜⇒]/u.test(text) && [...shortText].length <= MAX_EXCERPT) return shortText;

  // First choose the stage containing the explicit project/entity. If there is
  // no entity, choose the stage with the strongest substantive overlap. Stage
  // boundaries are intentional: a later phase must not be appended merely
  // because it follows the matching phrase.
  const entitySegments = segments.filter(segment => goalEntityMatches(current, segment.text));
  let stage: number | undefined = entitySegments[0]?.stage;
  if (stage === undefined) {
    const byStage = new Map<number, { score: number; order: number }>();
    for (const segment of segments) {
      const score = segmentRelevance(current, segment);
      const previous = byStage.get(segment.stage);
      if (!previous || score > previous.score) byStage.set(segment.stage, { score, order: segment.order });
    }
    const best = [...byStage.entries()]
      .filter(([, value]) => value.score > 0)
      .sort((left, right) => right[1].score - left[1].score || left[1].order - right[1].order)[0];
    stage = best?.[0];
  }
  if (stage === undefined) {
    // A project-specific question may still have no shared token. Keep the
    // first goal-bearing stage, but do not concatenate unrelated stages.
    stage = segments.find(segment => goalTargetPart(segment.text))?.stage ?? segments[0]!.stage;
  }
  let stageSegments = segments.filter(segment => segment.stage === stage);
  // A long /goal turn may put the project role in one transport-separated
  // block and the actual “核心目标/验收标准” in another. A tiny project-list
  // block should not win over the substantive block; compact stage examples
  // remain stage-local and therefore do not get this fallback.
  if (stageSegments.length === 1 && stageSegments[0]!.text.length > 80
    && !goalTargetPart(stageSegments[0]!.text) && !goalMetricPart(stageSegments[0]!.text)) {
    const meaningfulStages = [...new Set(segments.filter(segment => goalTargetPart(segment.text) || goalMetricPart(segment.text))
      .map(segment => segment.stage))];
    const bestStage = meaningfulStages
      .map(candidate => ({ candidate, score: Math.max(...segments.filter(segment => segment.stage === candidate)
        .map(segment => segmentRelevance(current, segment))) }))
      .sort((left, right) => right.score - left.score)[0]?.candidate;
    if (bestStage !== undefined) stageSegments = segments.filter(segment => segment.stage === bestStage);
  }
  const cleanStage = stageSegments.map(segment => ({ ...segment, text: stripGoalPrefix(segment.text) }));
  const hasImperative = cleanStage.some(segment => goalCommandPart(segment.text));
  const stageText = normalize(cleanStage.map(segment => segment.text).join("；"));

  // Short, explicitly authored goal clauses are more useful intact. This is
  // also what preserves a compact “target；negative constraint；metric” turn.
  // Longer /goal turns are reduced to target + final acceptance bar, dropping
  // imperative work instructions from the middle.
  if (!hasImperative && [...stageText].length <= MAX_EXCERPT) return stageText;

  const target = cleanStage
    .filter(segment => goalTargetPart(segment.text) && !goalCommandPart(segment.text))
    .sort((left, right) => {
      const leftScore = segmentRelevance(current, left);
      const rightScore = segmentRelevance(current, right);
      return rightScore - leftScore || left.order - right.order;
    })[0];
  const metricCandidates = cleanStage.filter(segment => goalMetricPart(segment.text)
    && !goalCommandPart(segment.text));
  const metric = metricCandidates.at(-1);
  const constraints = cleanStage.filter(segment => /(?:不要|不应|不必|避免|不追求|别让|不希望)/u.test(segment.text)
    && !goalCommandPart(segment.text));
  const chosen: string[] = [];
  if (target) chosen.push(goalPartExcerpt(target.text));
  // Keep a short negative constraint when it fits. It is part of the user's
  // goal boundary, not an instruction to the assistant. For a long turn the
  // metric outranks this clause when space is tight.
  if (constraints.length && [...(chosen[0] ?? ""), ...(metric ? goalPartExcerpt(metric.text) : "")].length < 96) {
    chosen.push(goalPartExcerpt(constraints[0]!.text));
  }
  if (metric && !chosen.includes(goalPartExcerpt(metric.text))) chosen.push(goalPartExcerpt(metric.text));
  const joined = joinGoalSegments(chosen.filter(Boolean));
  if (joined) return joined;
  const entityFallback = entitySegments[0] && goalPartExcerpt(entitySegments[0].text);
  return entityFallback || base;
}

function words(text: string): Set<string> {
  const stop = new Set(["项目", "这个", "那个", "现在", "已经", "可以", "需要", "我们", "你们", "应该", "目标", "问题", "the", "and", "for", "with", "project", "this", "that", "from"]);
  return new Set((text.toLocaleLowerCase().match(/[a-z][a-z0-9_-]{2,}|[\u4e00-\u9fff]{2,}/gu) ?? [])
    .filter(token => !stop.has(token)
      && (![...genericAnchors].some(generic => token.includes(generic)) || token.length <= 2)));
}

function anchors(text: string): Set<string> {
  const result = words(text);
  let stripped = text.toLocaleLowerCase();
  for (const generic of [...genericAnchors].sort((left, right) => right.length - left.length)) {
    stripped = stripped.replaceAll(generic, " ");
  }
  for (const run of stripped.match(/[\u4e00-\u9fff]{2,}/gu) ?? []) {
    for (let width = 2; width <= Math.min(4, run.length); width++) {
      for (let start = 0; start + width <= run.length; start++) {
        const token = run.slice(start, start + width);
        if (!genericAnchors.has(token)) result.add(token);
      }
    }
  }
  return result;
}

function sharedAnchors(left: Set<string>, right: Set<string>) {
  const shared = [...left].filter(token => right.has(token) && token.length >= 2 && !genericAnchors.has(token));
  // Chinese n-grams intentionally overlap. Count “助手 / 助手的” once so a
  // single shared noun cannot masquerade as three independent anchors.
  return shared.sort((a, b) => b.length - a.length).filter((token, index, all) =>
    !all.slice(0, index).some(previous => previous.includes(token) || token.includes(previous)));
}

function relevance(current: string, excerpt: string): { score: number; matched: number } {
  if (!normalize(current)) return { score: 0, matched: 0 };
  const currentWords = anchors(current);
  const excerptWords = anchors(excerpt);
  const shared = sharedAnchors(currentWords, excerptWords);
  const overlap = shared.length;
  // One long, uncommon English token or two meaningful Chinese fragments are
  // enough to establish a link. A generic “model/local/project” overlap alone
  // can never make an old card visible.
  const matched = overlap >= 2
    // One high-distinction phrase is useful; one ordinary two-character
    // Chinese word is not. The latter was making “模型/质量/专家” act as a
    // cross-project bridge by itself.
    || shared.some(token => token.length >= 4)
    ? Math.max(overlap, 1) : 0;
  return { score: Math.min(4, matched), matched };
}

function hasChineseContext(text: string, token: string) {
  return (normalize(text).match(/[\u4e00-\u9fff]{4,}/gu) ?? []).some(run => run.includes(token));
}

function goalContextLink(current: string, excerpt: string, kind: PortfolioEvidence["kind"], shared: string[]) {
  // A long-term goal often describes the same idea with different clauses:
  // “自主科研系统” versus “自主提出假设”. One shared bare word is normally
  // too weak, but it is useful when that word occurs inside a longer concept
  // on both sides and the historical turn is explicitly a goal.
  return kind === "goal"
    && goalSignal.test(excerpt)
    // When the current prompt names a concrete Latin entity (for example a
    // project or model), a generic “stage/next step” overlap is not enough.
    // The full source-text match or the explicit project bridge must win.
    && !/[A-Z][A-Za-z0-9_-]{3,}/u.test(current)
    && shared.some(token => token.length === 2 && hasChineseContext(current, token) && hasChineseContext(excerpt, token));
}

function projectEntityLink(current: string, project: string, fullText: string, kind: PortfolioEvidence["kind"]) {
  const entity = normalize(project);
  if (kind !== "goal" || entity.length < 4 || genericAnchors.has(entity)) return false;
  // A directory name alone is not proof that a life goal is about this app.
  // Require the same source turn to name the entity, then let the full-text
  // relevance test establish a substantive connection.
  return current.toLocaleLowerCase().includes(entity.toLocaleLowerCase())
    && fullText.toLocaleLowerCase().includes(entity.toLocaleLowerCase());
}

const evaluationTerms = ["判断", "评估", "验证", "质量", "可靠", "对照", "比较", "评测", "稳定性", "基准"];

function sharedEvaluationTerm(current: string, excerpt: string) {
  return evaluationTerms.some(term => current.includes(term) && excerpt.includes(term));
}

function isEvidenceBridge(current: string, excerpt: string, matched: number) {
  return (matched >= 1 || sharedEvaluationTerm(current, excerpt))
    && evaluationNeedSignal.test(current) && concreteEvidenceSignal.test(excerpt);
}

function hasQuestionIntent(text: string) {
  return question.test(text)
    || /(?:是否|能否|能不能|要不要|为什么|怎么|如何|哪个|哪些|什么|吗|呢|吧|下一步|换方向|改方向|应该|给(?:我)?(?:个|一个)?建议|值得(?:我)?做|优先做什么|还有什么|该做什么)/u.test(text);
}

function hasConcreteTopic(text: string) {
  const latinEntities = text.match(/[A-Za-z][A-Za-z0-9_-]{3,}/gu) ?? [];
  if (latinEntities.some(entity => !genericAnchors.has(entity.toLocaleLowerCase()))) return true;
  let residual = text.toLocaleLowerCase()
    .replace(/(?:当前|对话|正在|判断|下一步|是否|能否|能不能|需要|换方向|改方向|应该|给(?:我)?(?:个|一个)?建议|还有什么|值得(?:我)?做|优先做什么|该做什么)/gu, " ");
  for (const generic of [...genericAnchors].sort((left, right) => right.length - left.length)) {
    residual = residual.replaceAll(generic, " ");
  }
  return (residual.match(/[\p{Script=Han}]{2,}/gu) ?? []).some(run => run.length >= 2);
}

function isBroadQuestion(current: string) {
  const text = normalize(current);
  if (!hasQuestionIntent(text)) return false;
  return !hasConcreteTopic(text);
}

function turnSource(turn: HistoryTurn): "codex" | "harness" | undefined {
  const value = (turn as HistoryTurn & { source?: unknown }).source;
  return value === "codex" || value === "harness" ? value : undefined;
}

function sameProject(left: HistoryTurn, right: HistoryTurn) {
  return normalize(left.project).toLocaleLowerCase() === normalize(right.project).toLocaleLowerCase();
}

function eventTime(turn: HistoryTurn) {
  const value = (turn as HistoryTurn & { timestamp?: unknown }).timestamp;
  const raw = typeof value === "string" && value.trim() ? value : turn.date;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function isLater(left: MemoryFact, right: MemoryFact) {
  const leftTime = eventTime(left.turn);
  const rightTime = eventTime(right.turn);
  if (leftTime !== rightTime && Number.isFinite(leftTime) && Number.isFinite(rightTime)) return leftTime > rightTime;
  // Real readers provide timestamps. The order fallback is only for old
  // fixtures without them and keeps same-day insertion order deterministic.
  return left.order > right.order;
}

function topicRelated(left: MemoryFact, right: MemoryFact) {
  const shared = sharedAnchors(left.anchors, right.anchors);
  if (left.kind === "goal" && (right.action === "withdraw" || right.action === "restore")) {
    // A stop/restart in the same directory is not a rewrite of a life goal.
    // A same-thread continuation has context; a different conversation must
    // explicitly refer to the goal and share a substantive anchor. This keeps
    // a casual “暂停/不要” in another thread from retiring the user's life
    // goal merely because both turns live under one directory.
    const sameThread = left.turn.threadId === right.turn.threadId
      && turnSource(left.turn) === turnSource(right.turn);
    const projectToken = normalize(left.project).toLocaleLowerCase();
    const substantive = shared.filter(token => token.toLocaleLowerCase() !== projectToken);
    if (!goalReferenceSignal.test(right.fullText)) return false;
    // A same-thread central rewrite can replace an old goal even when the new
    // wording uses completely different anchors. A stop/restart still needs a
    // concrete shared object so “pause this local task” cannot retire the
    // project's longer-lived goal.
    if (goalRewriteSignal.test(right.fullText) && sameThread) return true;
    if (goalCancellationSignal.test(right.fullText) && explicitFactReference.test(right.fullText)) return true;
    return sameThread ? substantive.length >= 1 : substantive.some(token => token.length >= 4);
  }
  // For decisions, preferences, and opportunities, one generic word is not a
  // relationship. Accept either two independent anchors, one distinctive
  // phrase, or an explicit reference to the earlier item plus one anchor.
  if (shared.length >= 2 || shared.some(token => token.length >= 4)) return true;
  // “这批/这份/上述记录” is a deliberate reference to an earlier asset.
  return (right.action === "withdraw" || right.action === "restore")
    && explicitFactReference.test(right.fullText)
    && shared.length >= 1;
}

function memoryAction(text: string): MemoryFact["action"] {
  if (restoreSignal.test(text)) return "restore";
  if (withdrawalSignal.test(text)) return "withdraw";
  return "normal";
}

function goalMemoryAction(text: string): MemoryFact["action"] {
  // Constraints such as “不要增加功能” live inside many durable goals. They
  // are not a withdrawal unless the sentence explicitly addresses the goal or
  // main line itself.
  if (!goalCancellationSignal.test(text)) return "normal";
  return memoryAction(text);
}

/**
 * Build a small explainable memory index. A later changed decision can
 * supersede an earlier one, while goals and preferences remain attributable to
 * the exact scrubbed excerpt that produced them.
 */
function buildMemoryFacts(turns: HistoryTurn[], scrubber: SecretScrubber): MemoryFact[] {
  const facts: MemoryFact[] = [];
  turns.forEach((turn, order) => {
    const fullText = safeSourceText(turn.text, scrubber);
    const goal = goalSignal.test(fullText);
    const excerpt = fullText ? (goal ? excerptForCurrent(fullText, "") : compact(fullText)) : "";
    if (!fullText || !excerpt || question.test(excerpt)) return;
    const decision = decisionSignal.test(fullText);
    const preference = preferenceSignal.test(fullText);
    const opportunity = opportunityEvidence(fullText)
      || (completedAssetEvidence(fullText) && needSignal.test(fullText) && !requestLike.test(fullText));
    if (!goal && !decision && !preference && !opportunity) return;
    // A long goal often states a policy such as “敢于建议停止” or “不强行
    // 推荐”. Those words are not a withdrawal of the goal itself. Evaluate
    // action verbs on the compact goal clause unless this is an explicit
    // decision turn.
    const action = goal && !decision ? goalMemoryAction(fullText) : memoryAction(fullText);
    const kind: PortfolioMemory["kind"] = goal ? "goal" : preference ? "preference"
      : opportunity && !goal && !decision && action === "normal" ? "opportunity"
      : goal ? "goal" : "decision";
    facts.push({ kind, project: turn.project, date: turn.date, excerpt,
      source: turnSource(turn), active: true, turn, order, anchors: anchors(fullText), fullText, action });
  });
  const topicIndex = new Map<string, MemoryFact[]>();
  const goalsByProject = new Map<string, MemoryFact[]>();
  const actionsByProject = new Map<string, MemoryFact[]>();
  for (const fact of facts) {
    const project = normalize(fact.project).toLocaleLowerCase();
    if (fact.kind === "goal") {
      const goals = goalsByProject.get(project) ?? [];
      goals.push(fact);
      goalsByProject.set(project, goals);
    }
    if (fact.action !== "normal") {
      const actions = actionsByProject.get(project) ?? [];
      actions.push(fact);
      actionsByProject.set(project, actions);
    }
    for (const token of fact.anchors) {
      if (token.length < 2 || genericAnchors.has(token)) continue;
      const key = `${project}\u0000${token}`;
      const rows = topicIndex.get(key) ?? [];
      rows.push(fact);
      topicIndex.set(key, rows);
    }
  }
  for (const fact of facts) {
    const project = normalize(fact.project).toLocaleLowerCase();
    const tokens = [...fact.anchors].filter(token => token.length >= 2 && !genericAnchors.has(token));
    const indexed = tokens
      .map(token => ({ token, rows: topicIndex.get(`${project}\u0000${token}`) ?? [] }))
      .sort((left, right) => left.rows.length - right.rows.length);
    const related = new Set<MemoryFact>();
    const longToken = indexed.find(item => item.token.length >= 4);
    for (const row of (longToken ? longToken.rows : indexed.slice(0, 2).flatMap(item => item.rows))) related.add(row);
    if (fact.kind === "goal") for (const row of goalsByProject.get(project) ?? []) related.add(row);
    for (const row of actionsByProject.get(project) ?? []) related.add(row);
    for (const later of related) {
      if (fact === later || !sameProject(fact.turn, later.turn) || !isLater(later, fact)) continue;
      const sameKind = fact.kind === later.kind;
      const sameThread = fact.turn.threadId === later.turn.threadId
        && turnSource(fact.turn) === turnSource(later.turn);
      // An explicit “主线/目标改成……” is itself a concrete rewrite. It may
      // arrive in a different follow-up thread, unlike a bare stop/pause.
      const rewritesGoal = fact.kind === "goal" && later.kind === "goal"
        && goalRewriteSignal.test(later.fullText);
      if (!rewritesGoal && !topicRelated(fact, later)) continue;
      const withdraws = later.action === "withdraw";
      const restores = later.action === "restore";
      if (withdraws || rewritesGoal || (sameKind && !restores && (fact.kind === "decision" || fact.kind === "preference"))) fact.active = false;
      if (restores && (fact.action === "withdraw" || fact.kind === later.kind)) fact.active = false;
    }
  }
  const seen = new Set<string>();
  return facts
    .sort((a, b) => eventTime(b.turn) - eventTime(a.turn) || b.order - a.order)
    .filter(fact => {
      const key = `${fact.kind}|${turnSource(fact.turn) ?? "unknown"}|${fact.project}|${fact.excerpt.replace(/[\s，。！？!?；;,:：]/gu, "")}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function extractPortfolioMemory(turns: HistoryTurn[], scrubber: SecretScrubber): PortfolioMemory[] {
  return buildMemoryFacts(turns, scrubber).map(({ turn: _turn, order: _order, anchors: _anchors, fullText: _fullText, action: _action, ...fact }) => fact);
}

type Candidate = { turn: HistoryTurn; excerpt: string; kind: PortfolioEvidence["kind"]; score: number; order: number };

type MemoryFact = PortfolioMemory & {
  turn: HistoryTurn;
  order: number;
  anchors: Set<string>;
  fullText: string;
  action: "normal" | "withdraw" | "restore";
};

const withdrawalSignal = /(?:不再(?:用|复用|使用|采用)|不适用|作废|撤回|撤销|弃用|不用|不要(?:再)?|停止|暂停|放弃|取消|清除|删掉|不值得|drop|discard|withdraw|obsolete|invalidate|stop|pause)/iu;
const restoreSignal = /(?:恢复|重新(?:复用|使用|采用|启用)|继续(?:复用|使用)|改回|restore|reuse again|resume|reinstate)/iu;
const goalRewriteSignal = /^(?:[-*#\d.)\s]*(?:我(?:们)?(?:把|将|决定(?:把)?|选择(?:把)?|改主意(?:把)?)?|(?:长期|核心|项目|新的?)?目标|主线|愿景|初衷|这个目标|该(?:目标|主线|愿景))?).{0,32}(?:改成|改为|调整(?:为)?|转向|换成).{0,80}$/iu;
const goalReferenceSignal = /(?:目标|主线|愿景|初衷|这条(?:主线|目标)|该目标|这个目标)/iu;

/**
 * Compute project bridges once. A per-candidate scan would become quadratic on
 * a large history and would also make a noisy directory look more related than
 * it is. A bridge requires two meaningful anchors in a goal, decision or
 * opportunity from that project.
 */
function projectBridgeScores(turns: HistoryTurn[], current: string, scrubber: SecretScrubber) {
  const result = new Map<string, Set<string>>();
  if (!normalize(current)) return result;
  for (const turn of turns) {
    const fullText = safeSourceText(turn.text, scrubber);
    if (!fullText || (!goalSignal.test(fullText) && !decisionSignal.test(fullText))) continue;
    const link = relevance(current, fullText);
    if (link.matched < 2) continue;
    const key = normalize(turn.project).toLocaleLowerCase();
    const terms = result.get(key) ?? new Set<string>();
    for (const token of anchors(fullText)) if (!genericAnchors.has(token)) terms.add(token);
    result.set(key, terms);
  }
  return result;
}

function bridgeForCandidate(turn: HistoryTurn, excerpt: string, bridges: Map<string, Set<string>>) {
  const terms = bridges.get(normalize(turn.project).toLocaleLowerCase());
  if (!terms) return 0;
  let matched = 0;
  for (const token of anchors(excerpt)) {
    if (token.length >= 2 && !genericAnchors.has(token) && terms.has(token)) matched++;
  }
  return matched > 0 ? Math.min(2, matched) : 0;
}

function classify(turn: HistoryTurn, current: string, scrubber: SecretScrubber, order: number, bridges = new Map<string, Set<string>>()): Candidate | undefined {
  const fullText = safeSourceText(turn.text, scrubber);
  if (!fullText) return;
  const goal = goalSignal.test(fullText);
  const decision = decisionSignal.test(fullText);
  const opportunity = opportunityEvidence(fullText);
  const preference = preferenceSignal.test(fullText);
  if (!goal && !decision && !opportunity && !preference) return;
  const excerpt = goal ? excerptForCurrent(fullText, current) : compact(fullText);
  if (!excerpt || question.test(excerpt)) return;
  const action = goal && !decision ? goalMemoryAction(fullText) : memoryAction(fullText);
  // The public evidence schema stays small. A relevant preference is shown as
  // a decision-shaped fact with its original wording, while the memory index
  // retains the more precise preference kind for downstream reasoning.
  const kind: PortfolioEvidence["kind"] = goal ? "goal"
    : opportunity && !decision && !preference && action === "normal" ? "opportunity" : "decision";
  const link = relevance(current, fullText);
  const broadQuestion = isBroadQuestion(current);
  const shared = sharedAnchors(anchors(current), anchors(fullText));
  const goalLink = goalContextLink(current, fullText, kind, shared)
    || projectEntityLink(current, turn.project, fullText, kind);
  const evidenceBridge = isEvidenceBridge(current, fullText, link.matched);
  if (broadQuestion && link.matched < 2 && !goalLink && !evidenceBridge) return;
  const bridge = link.matched || goalLink || kind !== "opportunity" || broadQuestion ? 0 : bridgeForCandidate(turn, fullText, bridges);
  if (!link.matched && !bridge && !goalLink && !evidenceBridge) return;
  // “可复用” alone is not enough to make an old asset visible. Direct
  // opportunities need at least two anchors unless the project bridge also
  // connects the asset to a current, attributable goal.
  if (kind === "opportunity" && link.matched < 2 && !bridge && !evidenceBridge) return;

  // Explicit cross-project language outranks ordinary word overlap. Do not
  // manufacture an opportunity from two projects merely because they share a
  // noun such as “model” or “local”.
  const age = Date.parse(turn.date);
  const recency = Number.isFinite(age) ? Math.max(0, Math.min(4, (age - Date.parse("2024-01-01")) / 86_400_000 / 700)) : 0;
  const changed = /(?:改主意|改成|转向|放弃|停止|暂停|叫停|不再|switch|stop|pause|changed|drop)/iu.test(fullText) ? 3 : 0;
  const goalContent = kind === "goal"
    ? (goalSignal.test(excerpt) ? 2 : 0) + (goalMetricSignal.test(excerpt) ? 2 : 0)
      - (!goalSignal.test(excerpt) && !goalMetricSignal.test(excerpt) ? 2 : 0)
    : 0;
  const score = (kind === "opportunity" ? 8 : kind === "goal" ? 6 : 4)
    + changed + recency + link.score + bridge + (goalLink ? 1 : 0) + goalContent;
  return { turn, excerpt, kind, score, order };
}

function assetOpportunity(turns: HistoryTurn[], current: string, scrubber: SecretScrubber, bridges = new Map<string, Set<string>>()): Candidate | undefined {
  // The current conversation supplies the need. One older project asset is
  // sufficient. Requiring a second historical “need” made this quadratic and
  // hid exactly the useful case where the user asks for something new today.
  if (!normalize(current) || isBroadQuestion(current) || (!needSignal.test(current) && !question.test(current))) return;
  let best: Candidate | undefined;
  turns.forEach((turn, order) => {
    const fullText = safeSourceText(turn.text, scrubber);
    const excerpt = fullText ? compact(fullText) : "";
    if (!fullText || !excerpt || !completedAssetEvidence(fullText) || requestLike.test(fullText)) return;
    const link = relevance(current, fullText);
    const bridge = link.matched ? 0 : bridgeForCandidate(turn, fullText, bridges);
    const evidenceBridge = isEvidenceBridge(current, fullText, link.matched);
    if (!link.matched && !bridge) return;
    if (link.matched < 2 && !bridge && !evidenceBridge) return;
    const candidate: Candidate = {
      turn,
      excerpt,
      kind: "opportunity",
      score: 10 + link.score + bridge + (Number.isFinite(Date.parse(turn.date)) ? Date.parse(turn.date) / 1e14 : 0),
      order,
    };
    if (!best || candidate.score > best.score) best = candidate;
  });
  return best;
}

function deduplicate(candidates: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  const unique = candidates.filter(candidate => {
    const key = `${candidate.kind}|${turnSource(candidate.turn) ?? "unknown"}|${candidate.excerpt.replace(/[\s，。！？!?；;,:：]/gu, "")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique;
}

/** Select a small, attributable portfolio context. It never reads the active thread. */
export function selectPortfolio(
  turns: HistoryTurn[],
  current: string,
  scrubber: SecretScrubber,
  source?: "codex" | "harness" | "all",
  extraContext = "",
): PortfolioEvidence[] {
  if (!normalize(current)) return [];
  // A direction-only question has no attributable object to constrain the
  // search. Return early so generic overlap cannot turn it into a portfolio
  // request, even when several old turns share broad meta-language.
  if (isBroadQuestion(current)) return [];
  const context = normalize(`${current}\n${extraContext}`).slice(0, 4_000);
  // The source selects the active store while reading. Evidence from the
  // other store remains eligible because a Codex question can depend on a
  // Harness experiment and vice versa.
  const usableTurns = turns;
  const activeTurns = new Set(buildMemoryFacts(usableTurns, scrubber)
    .filter(fact => fact.active).map(fact => fact.turn));
  const currentTurns = usableTurns.filter(turn => activeTurns.has(turn));
  const bridges = projectBridgeScores(currentTurns, context, scrubber);
  const candidates = deduplicate(currentTurns
    .filter(turn => turn && turn.threadId && turn.text)
    .map((turn, order) => classify(turn, context, scrubber, order, bridges))
    .filter((item): item is Candidate => Boolean(item))
    .sort((left, right) => right.score - left.score || right.order - left.order));
  const opportunity = assetOpportunity(currentTurns, context, scrubber, bridges);
  if (opportunity && !candidates.some(candidate => candidate.turn === opportunity.turn)) candidates.unshift(opportunity);

  const selected: Candidate[] = [];
  // Prefer the strongest relevant signal. Do not force one card per kind when
  // the current conversation is unrelated to that part of the portfolio.
  for (const candidate of candidates) {
    if (selected.length >= MAX_CARDS) break;
    if (!selected.includes(candidate)) selected.push(candidate);
  }

  const result: PortfolioEvidence[] = [];
  let total = 0;
  for (const [index, candidate] of selected.sort((a, b) => b.score - a.score).entries()) {
    const card: PortfolioEvidence = {
      id: `P${index + 1}`,
      source: sourceName(candidate.turn.project, candidate.turn.date, turnSource(candidate.turn)),
      excerpt: candidate.excerpt,
      kind: candidate.kind,
    };
    const addition = card.source.length + card.excerpt.length + 12;
    if (total + addition > MAX_TOTAL) continue;
    result.push(card);
    total += addition;
  }
  return result;
}

export async function portfolioEvidence(
  threadId: string,
  current: string,
  scrubber: SecretScrubber,
  signal?: AbortSignal,
  source?: "codex" | "harness" | "all",
  extraContext = "",
): Promise<PortfolioEvidence[]> {
  if (signal?.aborted || !threadId) return [];
  const turns = await readCombinedAdvisorHistory(threadId, scrubber, signal,
    source === "harness" ? "harness" : "codex");
  if (signal?.aborted) return [];
  return selectPortfolio(turns, current, scrubber, source, extraContext);
}
