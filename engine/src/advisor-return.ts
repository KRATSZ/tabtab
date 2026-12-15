/**
 * Recover one useful, attributable detail when the visible progress line is
 * only a generic placeholder. This is a display hint. It never authorizes an
 * action and never turns a plan into a completed result.
 */

const maxLength = 70;
const genericProgress = /(?:我还没找到进度记录|没有找到进度|还看不出(?:做成了什么|进展)|没有可核实的进度|上次有回复|进度(?:不清楚|不明确|未知)|先不沿用旧记录)/u;
const sensitive = /(?:password|passwd|secret|token|bearer|api[\s_-]*key|私钥|密钥|口令|密码|访问令牌|身份证(?:号|号码)?|银行卡(?:号|号码)?|手机号|电话号码|邮箱(?:地址)?|电子邮件|住址|https?:\/\/|www\.|\bsk-[a-z0-9_-]{8,}\b)/iu;
const wrapper = /(?:^|\n)\s*(?:user|assistant|system|tool|function)(?:\s|[:：]|$)|<\/?(?:system|user|assistant|tool|function|message|result)\b|AGENTS\.md instructions|<INSTRUCTIONS>/iu;
const futureLead = /^(?:我|我们|助手)?\s*(?:会|将|准备|打算|计划|接下来会|下一步会|先去|随后会|需要先|应该先)/u;
const instructionLead = /^(?:请|每一步(?:都)?|按(?:顺序|照))/u;
const questionLead = /^(?:是否|能否|能不能|要不要|为什么|怎么|如何|哪(?:个|些)|什么|谁|几)/u;
const handoffFocus = /(?:(?:交接|上下文|handoff|prompt|提示词).{0,36}(?:生成|写|整理|输出|复制|填入|直接给)|(?:生成|写|整理|输出|复制|填入).{0,36}(?:交接|上下文|handoff|prompt|提示词))/iu;
const handoffWord = /(?:交接提示词|交接文本|handoff|system\s*prompt|上下文提示词|可直接(?:填入|复制)|提示词)/iu;
const handoffDone = /(?:已经?|已|完成|写好|整理好|生成好|生成了|给出|如下|可直接(?:填入|复制))/u;
const handoffFact = /(?:目标|初衷|愿景|路线|阶段|当前进度|下一步|限制|约束|必须|不要|不应|禁止|验收|优先|先做|先核对|交接)/u;
const marketFocus = /(?:报价|价格|费用|候选|排名|首选|哪款|哪一款|清单|方案|推荐|选哪个|怎么选|多少钱)/u;
const marketFact = /(?:报价|价格|费用|首选|最推荐|第[一二三四五六七八九十\d]+|排名|候选|推荐|优先|元|美元|人民币|¥|\$|%|token\/s|每月|每单)/iu;
const marketObjectRequired = /(?:这个|该|此)[^。！？!?；;]{0,12}(?:链接|对象|产品|方案|型号|版本|设备|候选)|(?:链接|对象|产品|型号|版本|设备)的(?:价格|报价|费用)/u;
const marketObjectNoise = /(?:报价|价格|费用|候选|方案|首选|推荐|排名|清单|多少钱|每月|每单|元|美元|人民币|哪一个|哪一款|哪款|哪个|什么|怎么选|给我|看看|这个|该|此|这|那|的|和|与|是|吗|呢|请)/u;
const marketObjectNoiseGlobal = new RegExp(marketObjectNoise.source, "gu");
const limitation = /(?:但|不过|然而|限制|前提|条件|尚未|还没|仍待|待(?:验证|确认|核对|实测)|未知|不确定|没有验证|不能|无法|先不|暂不|停止|暂停|不建议|不推荐|未部署|未实测)/u;
const processFocus = /(?:流程|办理|申请|手续|怎么开通|怎么申请|下一步|找谁|需要什么|准备什么|材料|提交|联系谁|动作|步骤|怎么处理|如何处理|开通|报销|核实条件|所需条件)/u;
const processFact = /(?:下一步|联系|找(?:到|谁)?|准备|需要|材料|提交|办理|申请|对接|负责人|窗口|部门)/u;
const completedFact = /(?:已经?|已|查到|找到|确认|核对过|整理好|写好|生成了|完成|结论|建议|推荐|首选|报价|价格|候选|排名|可直接)/u;
const goalFocus = /(?:goal|目标|愿景|初衷|主线|使命|三句话|一句话)/iu;
const routeFocus = /(?:路线|交接|上下文|handoff|提示词|prompt|goal|目标|阶段|下一步)/iu;
const routeFact = /(?:路线|阶段|第一步|第二步|下一步|顺序|先(?:做|验|核|看|测)|交接|上下文)/u;
const evidenceFocus = /(?:门槛|阈值|证据|依据|标准|条件|验收|如何判断|判断|风险|是否值得|值不值得|继续投入|收益|付费|满意|客户数|用户数)/u;
const evidenceFact = /(?:门槛|阈值|证据|依据|标准|条件|验收|达到|低于|高于|超过|至少|不超过|实测|验证|停止|暂停|先不|收益|风险|客户数|用户数|如果.{0,24}(?:就|则))/u;
const conclusionFact = /(?:结论|终点|完成条件)/u;
const futureCondition = /(?:如果|若|只要|一旦|达到|满足|通过|完成).{0,24}(?:后|就|则|即可|才能|再|发布|交付|上线)/u;
const availabilityFocus = /(?:模型|服务|版本|接口|可用|更新|兼容|能不能用)/u;
const availabilityFact = /(?:无法|不能|不可用|不支持|未(?:更新|找到|提供)|没有(?:更新|权限)|失败|尚未|还没|未知)/u;
const availabilityCheck = /(?:检查|核对|确认|查看|验证|重试|刷新|切换|设置|读取|测试|比较)/u;
// Navigation/capability boilerplate is not a project result. It can mention
// a useful noun (for example a report or a model) while still saying nothing
// that should be recalled as progress.
const navigationOnly = /(?:点击|点此|大字版|链接|复制链接|下载|切换(?:到|为)?(?:页面|视图|数量|模式))/u;
const capabilityClaim = /^(?:我|助手)(?:无法|不能|没法|不具备|没有权限)(?:替你|为你|帮你)?(?:去|直接)?(?:操作|执行|更新|切换|安装|修改|发送|删除|打开|访问|代办)/u;
const labelOnly = /^(?:结论|怎么分|验收标准|依据|判断依据|流程(?:下一步)?|下一步|路线|当前状态|交接提示词|Goal)(?:\s*[：:]\s*)?$/iu;
const tableRow = /^\s*\|[^\n]*\|\s*$|^\s*(?:\|?\s*:?-{2,}:?\s*){2,}\|?\s*$/u;
const secondaryProgress = /^(?:承接当前答复|项目资料|当前对话|相关资料|上次(?:聊到|回答|答复)|上次有(?:了结果|回复))(?:[：:，,。…]|$)/u;
const protectedProgress = /^(?:上次建议先到这|建议先到这|先到此为止|已经完成|已完成|实测结果|结果是)/u;

function clean(value: string) {
  return value
    .replace(/\r\n?/gu, "\n")
    .replace(/\[([^\]\n]{1,160})\]\([^\n)]*\)/gu, "$1")
    .replace(/(?:\*\*|__|`)/gu, "")
    .replace(/^\s{0,3}(?:#{1,6}|[-*+] )\s*/gmu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function repairUnbalancedDelimiters(value: string) {
  let chars = [...value];
  for (const [open, close] of [["(", ")"], ["（", "）"], ["[", "]"], ["【", "】"], ["{", "}"]] as const) {
    let opens = chars.filter(char => char === open).length;
    let closes = chars.filter(char => char === close).length;
    while (opens > closes) {
      const index = chars.lastIndexOf(open);
      if (index < 0) break;
      chars.splice(index, 1);
      opens--;
    }
    while (closes > opens) {
      const index = chars.indexOf(close);
      if (index < 0) break;
      chars.splice(index, 1);
      closes--;
    }
  }
  return chars.join("");
}

function displayClean(value: string) {
  let text = clean(value);
  for (let index = 0; index < 3; index++) {
    const next = text.replace(/^(?:流程(?:下一步)?|下一步|结论|怎么分|路线|判断依据|当前状态|交接提示词已写好|Goal(?:\s*已整理好)?)(?:\s*[：:]\s*)/iu, "").trim();
    if (next === text) break;
    text = next;
  }
  // Do not turn an empty heading into a visible “：，/：。” when facts are
  // joined into one short recall sentence.
  return text.replace(/(?:^|[，,；;])\s*[\u4e00-\u9fffA-Za-z0-9 _-]{1,16}\s*[：:]\s*(?=[，,；;。！？!?]|$)/gu, "");
}

function units(answer: string) {
  return answer
    // Keep ordinary fenced prompt text available as evidence, while the
    // per-unit wrapper/sensitive checks below still reject packaged system
    // material and discard unsafe lines.
    .replace(/```(?:[a-z0-9_-]+)?\s*/giu, "\n")
    .replace(/```/gu, "\n")
    .split(/\n+|(?<=[。！？!?；;])/u)
    .map(clean)
    .filter(value => value.length >= 4 && !/^[-|]+$/u.test(value));
}

function safeUnit(value: string) {
  const text = repairUnbalancedDelimiters(clean(value));
  if (!text || sensitive.test(text) || wrapper.test(text) || questionLead.test(text)
    || navigationOnly.test(text) || capabilityClaim.test(text) || labelOnly.test(text)
    || tableRow.test(text)
    || /(?:^|\s)(?:rm\s+-rf|sudo|curl|wget)\b/iu.test(text)) return "";
  return text;
}

function completed(value: string) {
  const text = safeUnit(value);
  return Boolean(text && completedFact.test(text) && !futureLead.test(text));
}

function delivered(value: string, signal: RegExp) {
  const text = safeUnit(value);
  return Boolean(text && !futureLead.test(text) && (completedFact.test(text) || signal.test(text)));
}

function bounded(value: string, prefix = "") {
  const text = displayClean(value);
  if (!text) return undefined;
  const pieces = text.split(/[，；;]|(?<!\d),(?!\d)/u).map(item => item.replace(/[。！？!?]+$/u, "").trim()).filter(Boolean);
  const important = pieces.filter(item => limitation.test(item));
  const chosen = [...new Set([...pieces.slice(0, 2), ...important])].filter(Boolean);
  let body = chosen.join("，");
  if (!body) body = text;
  const output = `${prefix}${body}`.replace(/[。！？!?]+$/u, "") + "。";
  if ([...output].length <= maxLength) return output;
  // Keep complete clauses. A clipped negative sentence can reverse the
  // meaning, so prefer the first complete fact and one short limitation.
  const first = pieces[0] ?? "";
  const limit = important.find(item => item !== first) ?? "";
  const compact = [first, limit].filter(Boolean).join("，");
  const candidate = `${prefix}${compact}`.replace(/[。！？!?]+$/u, "") + "。";
  return [...candidate].length <= maxLength ? candidate : undefined;
}

function handoffBrief(focus: string, answer: string) {
  const wantsHandoff = handoffFocus.test(focus)
    || (goalFocus.test(focus) && /(?:给我|设为|设置|写|整理|生成|输出|直接)/iu.test(focus))
    || (!processFocus.test(focus) && routeFocus.test(focus)
      && (/(?:怎么|如何|给(?:我|个|一个)|帮我|想要|要一个|需要|生成|写|整理|输出|复制|填入|直接给|给出|先|下一步|交接|路线)/u.test(focus)
        || /(?:提示词|prompt|handoff)/iu.test(focus)));
  if (!wantsHandoff) return undefined;
  const candidates = units(answer).map(safeUnit).filter(Boolean);
  const handoffSignal = new RegExp(`${handoffFact.source}|${routeFact.source}|${goalFocus.source}`, handoffFact.flags);
  if (!candidates.some(item => delivered(item, handoffSignal))) return undefined;
  const facts = candidates.filter(item => handoffSignal.test(item) && !futureLead.test(item)
    && !instructionLead.test(item)
    && !(handoffDone.test(item) && handoffWord.test(item)
      && !/(?:目标|初衷|愿景|路线|阶段|进度|限制|约束|必须|不要|不应|禁止|验收|优先|先做|先核对)/u.test(item)));
  if (!facts.length) return undefined;
  // If the delivered answer contains an explicit route, keep it ahead of the
  // surrounding handoff prose even when the user's focus only says “交接” or
  // “下一步”. The brief is a recall aid, so the concrete route is the useful
  // part to recover; this does not alter the action/reply fields.
  const routeFacts = facts.filter(item => routeFact.test(item));
  const prioritized = routeFacts.length ? [...routeFacts, ...facts] : facts;
  const detail = [...new Set(prioritized)].slice(0, 3).join("，")
    .replace(/^(?:已经?|已)\s*(?:整理|写|生成)(?:好|完成)?(?:了)?(?:可直接(?:填入|复制)[^，。！？!?]*的)?(?:交接(?:提示词|文本)|提示词|prompt)\s*[：:，,]?/iu, "")
    .trim();
  const prefix = handoffFocus.test(focus)
    ? "交接提示词已写好，"
    : goalFocus.test(focus)
    ? "Goal 已整理好，"
    : /路线/u.test(focus) && routeFacts.length
    ? handoffWord.test(answer) ? "交接提示词已写好，路线：" : "路线已写好，"
    : handoffWord.test(answer) || /(?:提示词|prompt|handoff)/iu.test(focus) ? "交接提示词已写好，"
    : "路线已写好，";
  return bounded(detail, prefix);
}

function marketBrief(focus: string, answer: string) {
  if (!marketFocus.test(focus)) return undefined;
  const candidates = units(answer).map(safeUnit).filter(Boolean);
  const rawFacts = candidates.filter(item => (marketFact.test(item) || limitation.test(item)) && !futureLead.test(item));
  const focusTokens = marketObjectTokens(focus);
  if (!focusTokens.length && marketObjectRequired.test(focus)) return undefined;
  const facts = focusTokens.length
    ? rawFacts.filter(item => marketObjectOverlap(focusTokens, marketObjectTokens(item)))
    : rawFacts;
  if (!facts.some(item => delivered(item, marketFact)) || !facts.length) return undefined;
  const preferred = facts.find(item => /(?:首选|最推荐|第一|优先|推荐)/u.test(item)) ?? facts[0];
  const limit = facts.find(item => item !== preferred && limitation.test(item));
  return bounded([preferred, limit].filter(Boolean).join("，"));
}

function marketObjectTokens(value: string) {
  const text = clean(value).toLocaleLowerCase();
  const tokens = new Set<string>();
  for (const token of text.match(/[a-z0-9][a-z0-9._/-]{1,}/giu) ?? []) {
    const normalized = token.replace(/^[-_.]+|[-_.]+$/gu, "");
    if (normalized.length >= 2 && !marketObjectNoise.test(normalized)) tokens.add(normalized);
  }
  for (const run of text.match(/[\u4e00-\u9fff]+/gu) ?? []) {
    const remaining = run.replace(marketObjectNoiseGlobal, " ");
    for (const part of remaining.split(/\s+/u)) {
      if (part.length >= 2) tokens.add(part);
    }
  }
  return [...tokens];
}

function marketObjectOverlap(focusTokens: string[], candidateTokens: string[]) {
  return focusTokens.some(focusToken => candidateTokens.some(candidateToken =>
    focusToken === candidateToken
      || focusToken.length >= 2 && candidateToken.startsWith(focusToken)
      || candidateToken.length >= 2 && focusToken.startsWith(candidateToken)));
}

function processBrief(focus: string, answer: string) {
  if (!processFocus.test(focus)) return undefined;
  const candidates = units(answer).map(safeUnit).filter(Boolean);
  const facts = candidates.filter(item => (processFact.test(item) || /(?:条件|核实|前提|资格|要求)/u.test(item)) && !futureLead.test(item));
  if (!facts.some(item => delivered(item, processFact)) || !facts.length) return undefined;
  const action = facts.find(item => processFact.test(item)) ?? facts[0];
  const condition = facts.find(item => item !== action && /(?:条件|核实|前提|资格|要求)/u.test(item));
  return bounded([action, condition].filter(Boolean).join("，"), "流程下一步：");
}

function evidenceBrief(focus: string, answer: string) {
  if (!evidenceFocus.test(focus)) return undefined;
  const candidates = units(answer).map(safeUnit).filter(Boolean);
  const signal = new RegExp(`${evidenceFact.source}|${conclusionFact.source}`, evidenceFact.flags);
  const facts = candidates.filter(item => (evidenceFact.test(item) || conclusionFact.test(item) || limitation.test(item))
    && !futureLead.test(item)
    // A bare acceptance target is not a delivered result. Keep an explicit
    // conclusion/endpoint, but do not recall “达到 X 后发布” as progress.
    && (!futureCondition.test(item) || conclusionFact.test(item)));
  if (!facts.some(item => delivered(item, signal)) || !facts.length) return undefined;
  const customer = facts.filter(item => /(?:客户数|用户数)/u.test(item));
  const conclusion = facts.filter(item => conclusionFact.test(item));
  const prioritized = [...customer, ...conclusion, ...facts];
  return bounded([...new Set(prioritized)].slice(0, 3).join("，"), "判断依据：");
}

function availabilityBrief(focus: string, answer: string) {
  if (!availabilityFocus.test(focus)) return undefined;
  const candidates = units(answer).map(safeUnit).filter(Boolean);
  const facts = candidates.filter(item => availabilityFact.test(item) && !futureLead.test(item));
  const check = facts.find(item => availabilityCheck.test(item));
  if (!check) return undefined;
  return bounded([facts[0], check].filter(Boolean).join("，"), "当前状态：");
}

function briefableProgress(progress: string) {
  const text = clean(progress);
  if (!text || genericProgress.test(text)) return true;
  if (protectedProgress.test(text)) return false;
  // A recalled user choice, stop boundary, or conditional alternative is
  // already useful context. Do not replace it with a delivered-answer hint.
  if (/(?:你提过|你决定|用户(?:说|选择)|考虑|建议|停止|暂停|先不|不继续|不要|条件)/u.test(text)) return false;
  if (secondaryProgress.test(text) && [...text].length <= 100) return true;
  return [...text].length <= 28 && /(?:上次|进度|记录|不清楚|不明确|承接|资料)/u.test(text);
}

export function returnBrief(focus: string, lastAssistant: string, progress: string): string | undefined {
  if (typeof focus !== "string" || typeof lastAssistant !== "string" || typeof progress !== "string") return undefined;
  if (!briefableProgress(progress) || !focus.trim() || !lastAssistant.trim()
    || sensitive.test(focus) || /```(?:system|assistant|user|tool|function)\b/iu.test(lastAssistant)) return undefined;
  return processBrief(focus, lastAssistant)
    ?? handoffBrief(focus, lastAssistant)
    ?? marketBrief(focus, lastAssistant)
    ?? evidenceBrief(focus, lastAssistant)
    ?? availabilityBrief(focus, lastAssistant);
}
