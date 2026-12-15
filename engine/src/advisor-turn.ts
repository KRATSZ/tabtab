export interface AdvisorTurn {
  progress: string;
  proposal: string;
  rationale: string;
  stance?: { view: string; why: string };
  discussion?: string;
  discardFallback?: boolean;
}

type Unit = {
  text: string;
  section: string;
  sectionNumber?: string;
  kind: "paragraph" | "list" | "table" | "quote";
  excluded: boolean;
  order: number;
};

type Candidate = {
  text: string;
  unit: Unit;
  order: number;
  position: number;
  blocker: boolean;
  goal: boolean;
  subject: boolean;
  focusScore: number;
  addendum?: boolean;
  mainAnswer?: boolean;
};

// “未能/没能实测” carries the same unresolved boundary as “未实测”.
// Keep the verb list narrow so a general inability sentence does not become
// a project blocker without naming a check that is still outstanding.
const unverifiedSignal = /(?:(?:未|未能|没能)(?:验证|核实|实测|测试|检查))/u;
const resultSignal = /(?:已(?:经)?(?:完成|交付|收到|恢复|更新|调整|切换|保留|移除|新增|修复|构建|生成|形成|具备|确认|获得|收集|验证|测试|发布|替换|打开|上线|提交|审阅)|完成|生成|收到|恢复|修复|实测|通过|失败|阻塞|未通过|尚未|还没|等待|等候|仍需|仍待|有待|尚待|待(?:确认|核实|实测|验证)|查了|查到|读过|审过|调研过|缺少|缺乏|仍缺|还缺|缺(?:权限|授权|记录|说明|资料|材料|回执|证据|信息|结果)|不能|无法|暂停|停止|正在|结果|结论|测试(?:通过|失败|结果|完成)|验证(?:通过|失败|结果|完成))/u;
const lostSignal = /(?:丢失|丢了|丢掉|不见|消失)/u;
const blockerSignal = /(?:失败|阻塞|未通过|尚未|还没|等待|等候|仍需|仍待|有待|尚待|待(?:确认|核实|实测|验证)|缺少|缺乏|仍缺|还缺|不能|无法|暂停|停止|风险|丢失|丢了|丢掉|不见|消失)/u;
// A missing prerequisite is a state only when the phrase has a concrete
// continuation. This avoids treating lexical nouns such as “缺陷” or “缺点”
// as a reportable fact while retaining short holds like “缺权限”。
const missingSignal = /(?:仍缺|还缺|尚缺|缺少|缺乏|缺)(?!面|陷|点|口|失率)(?=[^，。；,]{2,24}(?:[，。；,]|$))/u;
const absenceSignal = /(?:没有|无|未有)(?=[^，。；,]{2,24}(?:[，。；,]|$))/u;
const permissionAbsence = /(?:没有|无|未有)(?=[^，。；,]{0,12}(?:权限|授权))/u;
const excludedSection = /(?:历史|前情|背景|之前|上次|回顾|交接|handoff|history|目标|验收|标准|计划|路线|下一步|接下来|后续|未来|待办|todo|草稿|草案|示例|example|备选|方案|补充|说明|原则|规则|指标|要求|任务)/iu;
const excludedLine = /^(?:历史|前情|背景|目标|验收(?:目标|标准)?|成功标准|计划|路线|下一步|接下来|后续|未来|待办|todo|草稿|草案|示例|例如|比如|备选|方案|补充(?:说明)?|备注|附注|原则|规则|指标|要求|任务|交接|handoff)\s*[：:]/iu;
const commandLine = /^(?:请|运行|执行|复制|粘贴|填写|打开|发给|使用|用)(?:[：:，, ]|$)/u;
const questionLine = /^(?:是否|要不要|能否|能不能|为什么|怎么|如何|哪(?:个|些)|什么|谁|几)(?:[：:，, ]|$)/u;
// “看能不能……” describes a check to be made, not a completed result.
// Keep this narrow so ordinary negative facts such as “不能连接” stay facts.
const verificationGoal = /^(?:(?:我(?:们)?\s*)?(?:(?:重点|先|再)\s*)?(?:看看|需要看|要看|看)\s*)(?:[^。！？!?]{0,24}?)(?:能不能|能否|是否)\s*\S/u;
const negativeTableStatus = /^(?:❌|✗|×|失败|未通过|不通过|阻塞|否定)$/u;
const ordinal = /(?:第?[一二三四五六七八九十\d]+项|第?[一二三四五六七八九十\d]+个)/u;
const proposalLead = /^(?:(?:我(?:们)?\s*)?(?:建议|推荐|最推荐)|我的建议(?:是)?|优先|最好|应该|可以先|请先|先)\s*/u;
const reasonLead = /(?:因为|理由(?:是)?|原因(?:是)?|这样(?:可以|能)|以便|否则|不然)/u;
// A stance is deliberately narrower than a proposal. It is only retained
// when the current user turn asks for a choice or judgement, and the answer
// gives one recommendation together with its own directly stated reason.
const stanceReasonLead = /(?:因为|由于|主要(?:是|因为)?|主要原因(?:是|在于)?|原因(?:是|在于)?|理由(?:是|在于)?|考虑到|鉴于|基于|这样(?:可以|能)|这(?:主要)?(?:是|因为))/u;
const stancePresentationLead = /^(?:(?:我(?:们)?(?:也)?的?|我的)?建议(?:是)?|(?:我(?:们)?(?:也)?的?|我的)?最?推荐(?:是)?|(?:我(?:们)?(?:也)?的?|我的)?看法(?:是)?|(?:我(?:们)?\s*)?决定(?:是)?|结论(?:是)?|判断(?:是)?|答案(?:是)?|最终(?:结论|判断)?(?:是)?)[：:，,]?\s*/u;
const stanceSubjectLead = /^(?:我(?:们)?\s*)(?=(?:更?倾向|更?偏向|更?推荐|选择|会选|认为|主张|决定|不建议|不推荐|反对|应该|应当|不应|不该|优先|暂不|先不|支持))/u;
const stanceAction = /(?:选择|选用|选|采用|换|更换|改用|切换|迁移|同步|保留|放弃|继续|停止|暂停|发布|部署|上线|投入|购买|推进|回退|回滚|撤回|取消|不能选|无法选|不选|优先|先不|暂不|不建议|不推荐|反对|主张|应该|应当|不应|不该|值得|更适合|更稳妥|更合理|更推荐|倾向|偏向)/u;
const stanceStandaloneLead = /^(?:目前不能选|不能选|不(?:能|可)选|不选|先不选|先不|暂不|不建议|不推荐|反对|应该|应当|不应|不该|优先|值得|不值得|更?倾向|更?偏向|选择|选用|选|采用|换|更换|改用|切换|迁移|同步|保留|放弃|继续|停止|暂停|发布|部署|上线|投入|购买|推进|回退|回滚|撤回|取消|会选|可以(?:先)?(?:选择|采用|保留|继续|换|改用)|认为)/u;
const stanceChoiceQuestion = /(?:选择|取舍|选(?:择)?|哪个|哪种|哪一个|怎么选|选哪|二选一|还是|值不值得|是否值得|值得吗|该不该|应不应该|应否|要不要|是否|能否|能不能|好不好|合不合适|更适合)/u;
const stanceJudgmentRequest = /^(?:请|帮我|麻烦)?\s*(?:判断|决定|评估|给(?:我)?(?:个|出)?(?:判断|建议|意见))(?:[：:，, ]|$)/u;
const genericStanceFocus = /^(?:现在|请问)?\s*(?:哪个|哪种|哪一个|怎么选|选哪|二选一|取舍|要不要|是否值得|值不值得|值得吗|该不该|应不应该|应否|是否|能否|能不能|好不好|合不合适|还是|\b(?:vs|versus)\b)\s*[？?。！!]?$/iu;
const stanceDecisionAction = /(?:采用|换|更换|改用|切换|迁移|同步|保留|放弃|继续|停止|暂停|发布|部署|上线|投入|购买|推进|回退|回滚|撤回|取消|选择|选用|优先|做|改|坚持)/u;
const stanceFactualStatusQuestion = /(?:是否|能否|能不能|有没有|有无)(?:已经|已|曾经|完成|通过|收到|验证|核实|存在|发生|正常|可用|成功|失败|正确|准确)/u;
const stanceNoDecision = /(?:不(?:做|需要|要|用)?(?:判断|决定|取舍)|无需(?:判断|决定|选择)|(?:暂不|先不)(?:判断|决定|选择|选)(?=[。！？!?；;，,]|$)|不选择(?=[。！？!?；;]|$)|(?:^|(?:请|帮我|麻烦)\s*)(?:不要|别)(?:选择|选|采用|换|继续|发布|部署)[^，,。！？!?；;]{0,16}(?=$|[。！？!?；;])|只讨论|仅讨论|先停下|停止(?:讨论|判断|选择)|暂停(?:讨论|判断|选择)|不执行|不授权)/u;
const stanceCommand = /^(?:请|帮我|麻烦)?\s*(?:执行|运行|打开|修改|发布|部署|保存|写入|删除|提交|确认|核对|验证|测试|检查|整理|记录|发给|发送|使用)/iu;
const stanceSensitive = /(?:password|passwd|secret|token|bearer|api[\s_-]*key|私钥|密钥|口令|密码|访问令牌|身份证(?:号|号码)?|银行卡(?:号|号码)?|手机号|电话号码|邮箱(?:地址)?|电子邮件|住址|家庭住址|真实姓名|\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b|\bsk-[A-Za-z0-9_-]{12,}\b)/iu;
const stanceHistorical = /(?:历史|前情|背景|之前|此前|上次|上轮|上一轮|昨天|以前|曾经|当时|那时|原先|旧提案|旧建议|回顾|交接|handoff|history|示例|example|假设|比如|例如)/iu;
const stanceMultiChoice = /(?:还是|或者|二选一|两者(?:之?间)?|\b(?:选项|option)\s*[A-D]\b)/iu;
const stanceHypothetical = /^(?:如果|若|假如|一旦|只要|除非|将来|以后|未来|计划|准备|预期|目标|理想|完成后|达到(?:标准|终点)后)/u;
const stanceRequest = /^(?:需要|希望|想要|请|帮我|麻烦|执行|运行|打开|修改|保存|写入|删除|提交|确认|核对|验证|测试|检查|整理|记录|发送|使用|命令)/u;
const stanceReasonSection = /^(?:理由|原因|依据|考量|考虑|为什么)\s*$/u;
const stanceFocusNoise = /(?:现在|当前|请问|请|判断|决定|评估|选择|选|哪个|哪种|哪一个|怎么选|选哪|二选一|取舍|值不值得|是否值得|值得吗|该不该|应不应该|应否|要不要|是否|能否|能不能|好不好|合不合适|更好|更快|更稳|更少|还是|vs|versus)/giu;
const noResultStatement = /(?:没有|未有|尚无|暂无|没有新的|未见).*(?:结果|实测|进展|结论)/u;
const bareFactLabel = /^(?:结果|结论|状态|进展|现状|问题|实测|收到|生成)$/u;
const stateWords = /(?:已经|已|正在|尚未|还没|仍需|仍要|仍待|有待|尚待|未(?:验证|核实|实测|测试|检查)|暂停|停止|失败|阻塞|推进|进行中|完成|通过|成功|等待|等候|缺少|缺乏|仍缺|还缺|不能|无法|未通过|未完成|验证|核对|测试|检查|发布|交付|恢复)/gu;
const proposalBlockedSection = /(?:历史|前情|背景|之前|上次|回顾|交接|handoff|history|目标|验收|标准|示例|example|备选|方案|计划|路线|后续|未来|待办|todo|草稿|草案|补充|说明|原则|规则|指标|要求|任务)/iu;
const discussionLead = /^(?:结论|决定|共识|核心判断|最终(?:结论|判断|交付|终点)|交付终点)\s*[：:]/u;
const discussionTopicLead = /^(?:先讨论|讨论|围绕|先把|先将|当前先讨论|需要先讨论)/u;
const endpointLead = /^(?:(?:终点|交付终点|完成标准|交付物|产出)(?:是|为|[：:])|最终(?:交付|要达到|目标)(?:是|为|[：:])|交付(?:一份|一个)|产出(?:一份|一个))/u;
const endpointProposal = /^(?:(?:我(?:们)?\s*)?(?:建议|推荐)|我的建议(?:是)?).*?(?:终点|完成标准|验收|交付物|交付标准).{0,24}(?:定为|设为|定义为|明确为|是|为)/u;
const supplementLead = /^(?:补充(?:说明)?|说明|备注|附注)\s*[：:]/u;
// Long answers often append a secondary setting or caveat after the answer
// to the user's question. Keep the discourse signal generic: it is the
// position and focus match that make an item secondary, not a domain word.
const addendumLead = /^(?:另外|此外|同时|顺带|顺便|除此之外|还有(?:一点|一个)|补充(?:一点|说明)?)[，,：: ]/u;
const mainAnswerSignal = /(?:核心(?:答复|结论|判断)|主要(?:结论|答案|发现|定位)|最终(?:结论|判断|答案|发现|定位)|(?:结论|答案|判断|发现|定位|结果)\s*(?:是|为|[：:]))/u;
const mainAnswerPrefix = /^(?:核心(?:答复|结论|判断)|主要(?:结论|答案|发现|定位)|最终(?:结论|判断|答案|发现|定位)|(?:结论|答案|判断))\s*(?:是|为|[：:])\s*/u;
// Some direct answers use a copula rather than a status verb. Keep this
// rescue gated by a strong focus overlap; otherwise explanatory tails can
// look like progress.
const focusedAnswerSignal = /(?:(?<!还)是(?!否)|(?<!因)(?<!成)为|给出|提供|显示|表明|明确|确定|识别|说明|指出|发现)(?:\s*|[：:，,])\S/u;
const focusedLabelAnswer = /^[^：:\n]{2,40}\s*[：:]\s*\S/u;
const hardExcludedSection = /(?:历史|示例|example|计划|路线|后续|未来|待办|todo|草稿|草案|目标|备选|方案)/iu;
const qualificationLead = /^(?:但|不过|只是|仅|只有|同时|其中|正式环境|目标环境|线上|生产环境|实际效果|回执|权限|授权|数据|结果|初步|目前(?:只|仅))/u;
const qualificationStatus = /(?:尚缺|还缺|仍需|仍待|有待|尚未|(?:未|未能|没能)(?:验证|核实|实测|测试|检查)|未覆盖|小范围|有限范围|限定|只限|仅限|还没有)/u;
const qualificationComparison = /(?:不代表|不等于|不能(?:据此)?(?:推论|证明|说明|代表|判断)|无法(?:说明|证明|代表|判断|推出)|不足(?:以(?:说明|证明|代表|判断|推出))?)/u;
// A bounded result is a qualification even when it does not start with
// “但/尚未”. Keep phrases such as “结论限定为一次配对” and
// “目前只有一次结果可用” beside the delivery and pending recheck.
const limitedScopeSignal = /(?:(?:目前|当前|本次|这次)\s*)?(?:只|仅|只有|仅有).{0,20}(?:一次|单次|一轮|小范围|局部|少量).{0,24}(?:结果|证据|运行|配对|样本|测试|测量)(?:.{0,20}(?:可用|有效|支持|适用))?|(?:结果|结论|证据|测试|测量|运行|复测).{0,18}(?:限定|只限|仅限|适用|支持|说明).{0,32}(?:一次|单次|一轮|小范围|局部|少量)/u;

// These are deliberately the actions whose positive and negative forms can
// authorize or block the same delivery decision. Do not treat every status
// word (for example "完成") as a contradiction: a completed document can
// still be waiting for a separate delivery check.
const contradictionActions = ["交付", "发布", "上线", "验收", "通过", "提交", "部署"] as const;
const contradictionActionPattern = /(?:交付|发布|上线|验收|通过|提交|部署)/gu;
const directActionClaim = /(?:不能|无法|不可|尚未|未能|已(?:经)?|可以|能够|可|全部|无条件)(?:[^。！？!?]{0,4})(?:交付|发布|上线|验收|通过|提交|部署)/u;
const contradictionNegative = /(?:不能|无法|不可|不得|不宜|不代表|不等于|不足以|未能|尚未|还没|没有|无(?:法)?)/u;
// A later recheck or correction is allowed to replace an earlier limitation.
// The contradiction guard is intentionally conservative when none of these
// words make the update explicit.
const explicitUpdateSignal = /(?:后来|随后|之后|后面|再后来|现在(?:已|已经|可以|能够|可|通过|交付|发布|上线|验收|提交|部署)|现已|目前(?:已|已经|可以|能够|可)|更新后|修复后|复测|复核|补验|补测|复验|重测|重新(?:测试|验证|检查|核对|运行)|再次(?:测试|验证|检查|核对|运行)|第二轮|下一轮|新一轮|新结果|最新(?:结果|版本)|更正|纠正|恢复后|切换后|转为|原先|此前|上次|之前)/u;
const contradictionLabel = /^[^：:]{1,16}(?:限制|说明|结果|结论|状态|说法)\s*[：:]/u;
const contradictionState = /(?:已经|已|正在|尚未|还没|仍需|仍待|有待|尚待|不能|无法|不可|不代表|不等于|不足以|未能|可以|能够|可|直接|全部|整体|据此|判断|更|只|仅|只有|一次|一轮|小范围|少量)/gu;
const contradictionScopeWords = new Set(["本轮", "本次", "这次", "整体", "全量", "全部", "当前"]);
const genericSubjectWords = new Set(["模块", "服务", "流程", "内容", "部分", "方面", "状态", "结果", "结论"]);

const topicStopWords = new Set([
  "当前", "这次", "本次", "这个", "那个", "项目", "对话", "问题", "状态", "进度", "结果", "结论", "决定",
  "已经", "正在", "尚未", "还没", "仍需", "仍待", "有待", "暂停", "停止", "失败", "阻塞", "通过", "完成",
  "验证", "核对", "检查", "测试", "等待", "等候", "发布", "交付", "建议", "推荐", "下一步", "接下来",
  "为什么", "怎么", "如何", "是否", "要不要", "请问",
]);
const topicState = /(?:已经|已|正在|尚未|还没|仍然|仍需|仍要|仍待|有待|未(?:验证|核实|实测|测试|检查)|暂停|停止|失败|阻塞|推进|进行中|完成|通过|成功|等待|等候|缺少|缺乏|仍缺|还缺|不能|无法|未通过|未完成|验证|核对|测试|检查|发布|交付|恢复)/gu;

function cleanInline(value: string) {
  return value
    .replace(/!?(?:\[([^\]\n]+)\])\([^\n)]*\)/gu, "$1")
    .replace(/[*_`]/gu, "")
    .replace(/^(?:【(?:确定|已确认|事实|结论)】|\[(?:确定|已确认|事实|结论)\])\s*/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function sectionParts(title: string) {
  const match = title.match(/^\s*(\d+)[.)、：:]?\s*(.*)$/u);
  return { title: cleanInline(match?.[2] || title), number: match?.[1] };
}

function splitSentences(text: string) {
  // A half-width period is a sentence boundary only when it is not part of
  // a decimal or a dotted version. Full-width punctuation remains a boundary
  // regardless of the surrounding characters.
  return text.split(/(?<=[。！？!?])|(?<![\dA-Za-z])\.(?![\dA-Za-z])/u).map(cleanInline).filter(Boolean);
}

function topicPhrases(text: string) {
  const body = cleanInline(text).replace(topicState, "");
  const phrases = new Set<string>();
  for (const match of body.normalize("NFKC").toLowerCase().matchAll(/[\p{Script=Han}]+|[a-z][a-z0-9_-]{2,}/giu)) {
    const token = match[0];
    // Chinese answers often insert a light grammatical particle between the
    // same entity words (for example “新的发现” vs “新发现”). Include a
    // particle-stripped variant for matching, while keeping the original
    // phrase for display and avoiding any domain vocabulary.
    const variants = token.match(/[\p{Script=Han}]+/u)
      ? [token, token.replace(/[的之]/gu, "")]
      : [token];
    for (const variant of new Set(variants)) {
      if (variant.length >= 2 && !topicStopWords.has(variant)) phrases.add(variant);
      const max = Math.min(4, variant.length);
      for (let size = 2; size <= max; size++) {
        for (let index = 0; index + size <= variant.length; index++) {
          const part = variant.slice(index, index + size);
          if (!topicStopWords.has(part)) phrases.add(part);
        }
      }
    }
  }
  return phrases;
}

function focusScore(text: string, focus: string) {
  const focusPhrases = topicPhrases(focus);
  if (!focusPhrases.size) return 0;
  const candidatePhrases = topicPhrases(text);
  let score = 0;
  for (const phrase of focusPhrases) {
    if (!candidatePhrases.has(phrase)) continue;
    score += phrase.length >= 3 ? 3 : 1;
  }
  return score;
}

function sameTopic(left: string, right: string) {
  const a = topicPhrases(left);
  const b = topicPhrases(right);
  return [...a].some(phrase => phrase.length >= 2 && b.has(phrase));
}

function adjacentCandidate(earlier: Candidate, later: Candidate) {
  if (later.position <= earlier.position) return false;
  const unitGap = later.unit.order - earlier.unit.order;
  if (unitGap < 0 || unitGap > 1) return false;
  // `position` is intentionally sparse across units (order * 100). Compare
  // the unit gap separately so two neighbouring lines remain neighbouring.
  return unitGap === 1 || later.position === earlier.position + 1;
}

function explicitQualification(text: string) {
  return qualificationLead.test(text) || qualificationComparison.test(text) || limitedScopeSignal.test(text);
}

function isQualification(text: string) {
  return explicitQualification(text) || qualificationStatus.test(text);
}

const verificationTopicNoise = new Set([
  "下载", "核实", "验证", "实测", "测试", "复现", "恢复", "重跑", "重新", "离线",
  "这次", "本次", "本轮", "以后", "用到", "发布端", "完全", "相同",
]);

function sameVerificationTopic(left: string, right: string) {
  const leftPhrases = topicPhrases(left);
  const rightPhrases = topicPhrases(right);
  return [...leftPhrases].some(phrase => rightPhrases.has(phrase) && !verificationTopicNoise.has(phrase));
}

function hasVerificationContext(candidate: Candidate, contextUnits: Unit[] = [candidate.unit]) {
  if (!unverifiedSignal.test(candidate.text)) return false;
  const sentenceIndex = candidate.position - candidate.unit.order * 100;
  const sourceSentences = splitSentences(candidate.unit.text);
  const continuation = /(?:这次|本次|本轮|这份|这套|该|这些|以后|用到|复现|重跑|恢复|重新)/u.test(candidate.text);
  if (!continuation) return false;
  const withinUnit = sentenceIndex > 0 ? sourceSentences.slice(0, sentenceIndex) : [];
  const earlierUnits = contextUnits
    .filter(unit => unit.order < candidate.unit.order)
    .flatMap(unit => splitSentences(unit.text));
  return [...earlierUnits, ...withinUnit].some(previous => sameVerificationTopic(previous, candidate.text));
}

function complementaryFollowUp(earlier: Candidate, later: Candidate, contextUnits: Unit[] = [earlier.unit, later.unit]) {
  if (!adjacentCandidate(earlier, later) || !later.blocker) return false;
  return explicitQualification(later.text)
    || hasVerificationContext(later, contextUnits)
    || /^(?:但|不过|只是|同时|其中|正式环境|目标环境|线上|生产环境|实际效果|回执|权限|授权|数据|结果)/u.test(later.text)
    || sameTopic(earlier.text, later.text) && /(?:仍|尚|还|待|缺|不能|无法|不代表|不等于)/u.test(later.text);
}

function lineExcluded(text: string, section: string, kind: Unit["kind"]) {
  return kind === "quote" || excludedSection.test(section) || excludedLine.test(text)
    || /^(?:示例|例如|比如|假设)\b/iu.test(text);
}

function parseUnits(input: string) {
  const units: Unit[] = [];
  const lines = input.slice(0, 4000).replace(/\r/g, "").split("\n");
  let section = "";
  let sectionNumber: string | undefined;
  let fenced = false;
  let order = 0;
  let sawExcluded = false;
  let inheritedExcluded = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^```/u.test(line)) {
      fenced = !fenced;
      sawExcluded = true;
      continue;
    }
    if (!line) {
      inheritedExcluded = false;
      continue;
    }
    if (fenced || /^<\/?(?:tool|function|environment|system|message|result)\b[^>]*>$/iu.test(line)) {
      if (line && (fenced || /^</u.test(line))) sawExcluded = true;
      continue;
    }
    const heading = line.match(/^#{1,6}\s+(.+)$/u);
    if (heading) {
      const parsed = sectionParts(heading[1]);
      section = parsed.title;
      sectionNumber = parsed.number;
      inheritedExcluded = excludedSection.test(section);
      sawExcluded ||= inheritedExcluded;
      const headingFact = cleanInline(parsed.title);
      const headingLabel = /^(?:讨论\s*)?(?:结论|决定|共识|核心判断|结果|状态)$/u.test(headingFact);
      if (!inheritedExcluded && headingFact
        && !headingLabel
        && (discussionLead.test(headingFact) || endpointLead.test(headingFact)
          || (!isFutureOrQuestion(headingFact) && hasResultSignal(headingFact) && hasSubject(headingFact)))) {
        units.push({ text: headingFact, section, sectionNumber, kind: "paragraph", excluded: false, order: order++ });
      }
      continue;
    }
    const quote = /^>\s*(.*)$/u.exec(line);
    const table = line.match(/^\|([\s\S]*?)\|$/u);
    if (table && /^\s*:?-{2,}:?\s*(?:\||$)/u.test(table[1])) {
      sawExcluded = true;
      continue;
    }
    let kind: Unit["kind"] = "paragraph";
    let text = line;
    if (quote) {
      kind = "quote";
      text = quote[1];
    } else if (table) {
      kind = "table";
      const cells = table[1].split("|").map(cleanInline).filter(Boolean);
      const rowLabel = cells[0] || "";
      const rowHasNegativeStatus = cells.slice(1).some(cell => negativeTableStatus.test(cell));
      // Keep table cells independently rankable. A focused question should
      // select its matching result cell instead of dragging an unrelated
      // housekeeping cell along with the row. If a status cell has no subject
      // of its own, retain the row label so the result stays attributable.
      for (const [cellIndex, cell] of cells.entries()) {
        if (!cell) continue;
        // A status mark belongs to the row's subject. Do not emit the
        // subject alone as if it were a positive result when the same row
        // explicitly marks it failed or not passed.
        if (cellIndex === 0 && rowHasNegativeStatus) continue;
        const cellText = cellIndex > 0 && rowLabel && negativeTableStatus.test(cell)
          ? `${cell === "❌" || cell === "✗" || cell === "×" ? "失败" : cell}：${rowLabel}`
          : cellIndex > 0 && rowLabel && rowLabel !== cell && !cell.startsWith(rowLabel)
            ? `${rowLabel}，${cell}` : cell;
        const excluded = inheritedExcluded || lineExcluded(cellText, section, kind);
        sawExcluded ||= excluded || commandLine.test(cellText);
        units.push({ text: cellText, section, sectionNumber, kind, excluded, order: order++ });
      }
      continue;
    } else {
      const list = line.match(/^(?:[-*+]\s+|\d+[.)、]\s+|\[[ xX✓✔]\]\s*)(.*)$/u);
      if (list) {
        kind = "list";
        text = list[1];
      }
    }
    text = cleanInline(text);
    if (!text) continue;
    const excluded = inheritedExcluded || lineExcluded(text, section, kind);
    sawExcluded ||= excluded || commandLine.test(text);
    if (/^(?:示例|例如|比如|假设|交接|handoff)\b/iu.test(text)) inheritedExcluded = true;
    units.push({ text, section, sectionNumber, kind, excluded, order: order++ });
  }
  return { units, sawExcluded };
}

function isBareState(text: string) {
  if (/^正在推进$/u.test(text)) return false;
  if (bareFactLabel.test(text.replace(/[。！？!?]/gu, "").trim())) return true;
  const rest = text.replace(stateWords, "").replace(/[，,、；;：:。！？!?|/\s]/gu, "").trim();
  return !rest;
}

function hasSubject(text: string) {
  if (/^正在推进$/u.test(text)) return true;
  const status = text.match(/(?:已经|已|正在|尚未|还没|仍需|仍要|仍待|有待|尚待|未(?:验证|核实|实测|测试|检查)|暂停|停止|失败|阻塞|推进|进行中|完成|通过|成功|等待|等候|缺少|缺乏|仍缺|还缺|不能|无法|未通过|未完成)/u);
  if (status && status.index && status.index >= 2) {
    const before = text.slice(0, status.index).replace(/[\d%。，,、；;：:。！？!?|/\s]/gu, "").trim();
    if (before.length >= 2 && !bareFactLabel.test(before)) return true;
  }
  const rest = text.replace(stateWords, "").replace(/[\d%。，,、；;：:。！？!?|/\s]/gu, "").trim();
  return rest.length >= 2 && !isBareState(text);
}

function hasResultSignal(text: string) {
  return resultSignal.test(text) || lostSignal.test(text) || missingSignal.test(text)
    || absenceSignal.test(text) || limitedScopeSignal.test(text) || unverifiedSignal.test(text)
    || isVerificationGoal(text);
}

function isBlocker(text: string) {
  return blockerSignal.test(text) || missingSignal.test(text) || permissionAbsence.test(text)
    || limitedScopeSignal.test(text) || unverifiedSignal.test(text);
}

// A failed acceptance row is a bounded result even when another sentence
// matches the user's focus better. Keep this structural signal generic: the
// table status, not a project name, is what makes the row worth retaining.
function isNegativeAcceptance(candidate: Candidate) {
  return candidate.unit.kind === "table"
    && /^(?:失败|未通过|不通过|阻塞|否定)(?:[：:，,]|$)/u.test(candidate.text);
}

function isResolvedResult(text: string) {
  return /(?:已(?:经)?(?:通过|成功|完成|恢复|验证|测试|确认|复测)|(?:复测|测试|验证|核对|检查).{0,8}(?:通过|成功|完成|恢复)|全部通过|没有(?:问题|失败|阻塞|错误)|无(?:失败|阻塞|错误))/u.test(text);
}

function isExplicitResolution(text: string) {
  return /(?:恢复|复测|复核|补验|补测|复验|重测|重新(?:测试|验证|检查|核对|运行)|再次(?:测试|验证|检查|核对|运行)|修复|修好|修正|重试|重跑)/u.test(text);
}

function isDeliveryFact(text: string) {
  return /(?:已(?:经)?(?:完成|交付|审阅|审过|生成|提交)|(?:完成|交付|审阅|审过)了)/u.test(text);
}

function isBroadAssessment(candidate: Candidate) {
  return candidate.blocker && !candidate.goal && !isQualification(candidate.text)
    && !isDeliveryFact(candidate.text);
}

function isFutureOrQuestion(text: string) {
  return questionLine.test(text) || /[？?]$/u.test(text)
    || /^(?:如果|若|一旦|只要|完成后|将会|会在|即将|准备|希望|目标|验收|计划|下一步|接下来|建议|推荐|我建议|我(?:会|将|准备|打算|计划|希望|想要)|承诺|请)/u.test(text)
    || /^(?:P\d+\b|优先级|待办)\s*[：: ]/iu.test(text);
}

function isVerificationGoal(text: string) {
  return verificationGoal.test(text);
}

function markVerificationGoal(text: string) {
  const clean = cleanInline(text);
  const punctuation = clean.match(/[。！？!?]$/u)?.[0] || "。";
  const body = clean.replace(/[。！？!?]$/u, "").trim();
  const match = body.match(/^(?:(?:我(?:们)?\s*)?(?:(?:重点|先|再)\s*)?(?:看看|需要看|要看|看)\s*)([^。！？!?]{0,24}?)(能不能|能否|是否)\s*(\S[\s\S]*)$/u);
  if (!match) return `要确认${body}${punctuation}`;
  return `要确认${match[1].trim()}${match[2]}${match[3]}${punctuation}`;
}

function formatVerificationGoal(text: string, limit = 64) {
  const compact = compactFact(text, limit);
  return markVerificationGoal(compact || text);
}

function adjacentRationale(text: string) {
  let value = cleanInline(text)
    .replace(/^[\s"“”‘’「『《〈【\[（(]+/u, "")
    .replace(/[」』》〉】\]）)]+$/u, "")
    .trim();
  if (!value) return "";
  const labelled = value.match(/^(?:理由|原因)(?:是)?\s*[：:，,]?\s*/u);
  if (labelled) {
    value = value.slice(labelled[0].length)
      .replace(/^[」』》〉】\]）)]+/u, "")
      .trim();
    return value;
  }
  return /^(?:因为|这是因为|这样(?:可以|能)|以便|否则|不然)/u.test(value) ? value : "";
}

function stripSupplementPrefix(text: string) {
  return text.replace(supplementLead, "").trim();
}

function canRescueSupplement(unit: Unit, sentence: string, focus: string) {
  if (!focus.trim() || isVerificationGoal(sentence) || !isBlocker(sentence) || focusScore(sentence, focus) <= 0) return false;
  if (!supplementLead.test(unit.text) && !supplementLead.test(unit.section)) return false;
  return !hardExcludedSection.test(unit.section);
}

function currentCandidates(units: Unit[], focus: string) {
  const candidates: Candidate[] = [];
  for (const unit of units) {
    for (const [sentenceIndex, rawSentence] of splitSentences(unit.text).entries()) {
      const sentence = stripSupplementPrefix(rawSentence);
      const stanceLike = proposalLead.test(sentence) || stanceSubjectLead.test(sentence)
        || stancePresentationLead.test(sentence) && stanceAction.test(sentence);
      const focusedMainAnswer = !stanceLike && mainAnswerSignal.test(sentence) && focusScore(sentence, focus) >= 3;
      const focusedAnswer = !stanceLike
        && (focusedAnswerSignal.test(sentence) || focusedLabelAnswer.test(sentence))
        && focusScore(sentence, focus) >= 3;
      const addendum = addendumLead.test(sentence);
      const candidateText = focusedMainAnswer
        ? sentence.replace(mainAnswerPrefix, "").trim()
        : addendum ? sentence.replace(addendumLead, "").trim() : sentence;
      const goal = isVerificationGoal(sentence);
      const blocked = !goal && isBlocker(candidateText);
      const actionClaim = directActionClaim.test(sentence);
      if (unit.excluded && !canRescueSupplement(unit, sentence, focus)) continue;
      if (/^(?:决定|共识)\s*[：:]/u.test(sentence)
        || (/^结论\s*[：:]/u.test(sentence) && !focusedMainAnswer)
        || isFutureOrQuestion(sentence) || (noResultStatement.test(sentence) && !blocked)
        || (!hasResultSignal(candidateText) && !actionClaim && !focusedMainAnswer && !focusedAnswer)
        || (!hasSubject(candidateText) && !actionClaim && !focusedMainAnswer && !focusedAnswer)) continue;
      const position = unit.order * 100 + sentenceIndex;
      candidates.push({ text: candidateText, unit, order: position, position, blocker: blocked, goal, subject: true,
        focusScore: focusScore(sentence, focus), addendum, mainAnswer: focusedMainAnswer });
    }
  }
  return candidates;
}

function proposalInfo(units: Unit[], focus: string) {
  let selected: { proposal: string; rationale: string } | undefined;
  let selectedScore = -1;
  let selectedOrder = -1;
  for (const unit of units) {
    const nextSection = /(?:下一步|接下来)/u.test(unit.section);
    if (unit.excluded && !nextSection) continue;
    const sentences = splitSentences(unit.text);
    for (let index = 0; index < sentences.length; index++) {
      const sentence = sentences[index];
      if (unit.kind === "quote" || proposalBlockedSection.test(unit.section)
        || !proposalLead.test(sentence) || questionLine.test(sentence) || /[？?]$/u.test(sentence)) continue;
      if (ordinal.test(sentence) && !unit.sectionNumber) continue;
      const rationale = sentence.match(reasonLead)?.[0];
      const next = sentences[index + 1];
      const nextUnit = units[unit.order + 1];
      const nextLine = nextUnit && nextUnit.section === unit.section ? splitSentences(nextUnit.text)[0] : "";
      const adjacent = next ? adjacentRationale(next) : nextLine ? adjacentRationale(nextLine) : "";
      const score = focusScore(sentence, focus);
      if (score > selectedScore || score === selectedScore && unit.order >= selectedOrder) {
        selected = {
          proposal: sentence,
          rationale: rationale ? sentence.slice(sentence.indexOf(rationale)).trim() : adjacent,
        };
        selectedScore = score;
        selectedOrder = unit.order;
      }
    }
  }
  return selected ?? { proposal: "", rationale: "" };
}

function stanceFocusEligible(focus: string) {
  const clean = cleanInline(focus).replace(/[。！？!?]+$/u, "").trim();
  if (!clean || stanceSensitive.test(clean) || stanceNoDecision.test(clean) || stanceCommand.test(clean)) return false;
  if (stanceFactualStatusQuestion.test(clean)) return false;
  if (stanceJudgmentRequest.test(clean)) return true;
  if (!stanceChoiceQuestion.test(clean)) return false;
  // “是否/能否” only counts as a decision request when it names an action
  // to choose. This excludes factual checks such as “是否已经发布”。
  return stanceDecisionAction.test(clean)
    || /(?:哪个|哪种|哪一个|怎么选|选哪|二选一|还是|取舍|值不值得|是否值得|值得吗|该不该|应不应该|应否|好不好|合不合适|更适合)/u.test(clean);
}

function stanceViewBody(sentence: string) {
  let body = cleanInline(sentence).replace(/[。！？!?]+$/u, "").trim();
  if (!body || stanceHistorical.test(body) || stanceMultiChoice.test(body)) return "";
  // Strip only presentation words. Keep semantic polarity such as “先不”,
  // “暂不” and “更倾向”, otherwise a recommendation can become a false
  // confirmation or lose its important negative.
  const hadPresentationLead = stancePresentationLead.test(body) || stanceSubjectLead.test(body);
  body = body.replace(stancePresentationLead, "").replace(stanceSubjectLead, "").trim();
  if (!body || stanceHistorical.test(body) || stanceHypothetical.test(body) || stanceRequest.test(body)) return "";
  // A status sentence can mention an action and a reason (“已经换了，因为…”)
  // without expressing a choice. Require either an explicit stance lead or a
  // decision verb at the start of the answer sentence.
  if (!hadPresentationLead && !stanceStandaloneLead.test(body)) return "";
  if (!stanceAction.test(body)) return "";
  if (/^(?:因为|由于|原因|理由|考虑到|鉴于|基于|这样)/u.test(body)) return "";
  return body;
}

function stanceReasonPart(text: string) {
  const clean = cleanInline(text).replace(/^[，,；;：:]\s*/u, "").trim();
  if (!clean || stanceHistorical.test(clean) || !stanceReasonLead.test(clean)) return "";
  const match = clean.match(stanceReasonLead);
  if (!match || match.index !== 0
    || clean.slice(match[0].length).replace(/[。！？!?]$/u, "").trim().length < 2) return "";
  // Do not preserve the redundant “原因是因为/理由是因为” pair. Keeping
  // the label while dropping only the duplicate connector lets callers add a
  // single natural “因为” without changing the stated reason.
  return clean.replace(/^(原因|理由)(?:是|在于)?\s*(?:因为|由于)\s*/u, "$1是");
}

function stanceFocusMatches(view: string, focus: string) {
  const body = cleanInline(focus).normalize("NFKC").replace(stanceFocusNoise, " ");
  // Keep alternatives as separate anchors. A whole Chinese question such as
  // “本地索引和云同步” is not a useful literal anchor, while the option
  // names are. Do not fall back to arbitrary two-character n-grams here:
  // “索引” also occurs across “搜索引擎” and would revive unrelated stances.
  const anchors = [...body.split(/(?:和|与|及|或|、|还是|\bvs\b|\bversus\b)/iu)
    .flatMap(part => [...part.matchAll(/[\p{Script=Han}]{2,}|\b[A-Za-z]\b|[a-z][a-z0-9_-]{2,}/giu)])]
    .map(match => match[0].toLowerCase()).filter(Boolean);
  if (!anchors.length) return true;
  const candidate = cleanInline(view).normalize("NFKC").toLowerCase();
  return anchors.some(anchor => candidate.includes(anchor));
}

function targetlessStanceRequest(focus: string) {
  const clean = cleanInline(focus).replace(/[。！？!?]+$/u, "").trim();
  if (genericStanceFocus.test(clean)) return true;
  const match = clean.match(/^(?:请|帮我|麻烦)?\s*(?:判断|决定|评估|给(?:我)?(?:个|出)?(?:判断|建议|意见))(?:[：:，, ]|$)\s*/u);
  return !!match && !clean.slice(match[0].length).trim();
}

function stanceEvidenceReason(text: string) {
  const clean = cleanInline(text).replace(/^[，,；;：:]\s*/u, "").trim();
  if (!clean || stanceHistorical.test(clean) || stanceHypothetical.test(clean)) return "";
  // Without “因为/理由是”, accept only an immediately attached concrete
  // limitation. This covers “不能选 B，字体缺字是硬阻塞” without promoting
  // a second recommendation or an ungrounded future condition.
  return isBlocker(clean) || /(?:硬阻塞|卡点|缺口)/u.test(clean) ? clean : "";
}

function stanceParts(sentence: string) {
  const clean = cleanInline(sentence).trim();
  const marker = clean.match(stanceReasonLead);
  if (!marker || marker.index === undefined || marker.index <= 0) {
    const clauses = clean.split(/[，,；;]/u).map(part => part.trim()).filter(Boolean);
    if (clauses.length > 1) {
      const view = stanceViewBody(clauses[0]);
      const why = view ? stanceEvidenceReason(clauses.slice(1).join("，")) : "";
      if (view && why) return { view, why };
    }
    return { view: stanceViewBody(clean), why: "" };
  }
  const before = clean.slice(0, marker.index).replace(/[，,；;：:]\s*$/u, "").trim();
  const view = stanceViewBody(before);
  const why = stanceReasonPart(clean.slice(marker.index));
  return { view, why };
}

function stanceInfo(units: Unit[], focus: string) {
  if (!stanceFocusEligible(focus)) return undefined;
  const candidates: Array<{ view: string; why: string; score: number; order: number }> = [];
  for (const [unitIndex, unit] of units.entries()) {
    // Reuse the parser's exclusion boundary. In particular, recommendations
    // under history/plan/example sections must not be treated as this turn's
    // answer merely because they contain “建议” and “因为”。
    if (unit.excluded || unit.kind === "quote" || proposalBlockedSection.test(unit.section)) continue;
    const sentences = splitSentences(unit.text);
    for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex++) {
      const sentence = sentences[sentenceIndex];
      const parts = stanceParts(sentence);
      if (!parts.view) continue;
      let why = parts.why;
      if (!why) {
        const sameUnitNext = sentences[sentenceIndex + 1];
        if (sameUnitNext) why = stanceReasonPart(sameUnitNext) || stanceEvidenceReason(sameUnitNext);
        if (!why) {
          const nextUnit = units[unitIndex + 1];
          if (nextUnit && !nextUnit.excluded
            && (nextUnit.section === unit.section || stanceReasonSection.test(nextUnit.section))
            && nextUnit.kind !== "quote") {
            const nextSentence = splitSentences(nextUnit.text)[0] ?? "";
            why = stanceReasonPart(nextSentence) || stanceEvidenceReason(nextSentence);
          }
        }
      }
      if (!why || stanceSensitive.test(parts.view) || stanceSensitive.test(why)) continue;
      const view = finishFact(compactFact(parts.view, 64));
      const reason = finishFact(compactFact(why, 68));
      if (!view || !reason) continue;
      candidates.push({ view, why: reason, score: focusScore(view, focus), order: unit.order * 100 + sentenceIndex });
    }
  }
  if (candidates.length !== 1) return undefined;
  // One explicit view is required. If the answer contains two plausible
  // recommendations, even a focus match is not enough to invent which one
  // was the main stance.
  const selected = candidates[0];
  if (!stanceFocusMatches(selected.view, focus) && !targetlessStanceRequest(focus)) return undefined;
  return { view: selected.view, why: selected.why };
}

function chooseCandidate(candidates: Candidate[]) {
  return [...candidates].sort((left, right) => left.focusScore - right.focusScore || left.order - right.order).at(-1);
}

// Progress is a summary of the answer to the current question, so an
// explicit main-answer label wins a tie with an appended aside. Keep the
// ordinary chooser unchanged for proposals and all other historical logic;
// this narrower ranking only affects the read-only progress card.
function progressPriority(candidate: Candidate) {
  return candidate.focusScore * 10
    + (candidate.mainAnswer ? 2 : 0)
    - (candidate.addendum ? 3 : 0);
}

function chooseProgressCandidate(candidates: Candidate[]) {
  return [...candidates].sort((left, right) =>
    progressPriority(left) - progressPriority(right) || left.order - right.order).at(-1);
}

function actionTerms(text: string) {
  const terms = new Set<(typeof contradictionActions)[number]>();
  for (const match of cleanInline(text).matchAll(contradictionActionPattern)) {
    terms.add(match[0] as (typeof contradictionActions)[number]);
  }
  return terms;
}

function actionIsNegative(text: string, action: (typeof contradictionActions)[number]) {
  const clean = cleanInline(text);
  let start = 0;
  while (true) {
    const index = clean.indexOf(action, start);
    if (index < 0) return false;
    // Keep the window short so a negative status for another object does not
    // turn an otherwise positive action into a contradiction.
    const prefix = clean.slice(Math.max(0, index - 18), index);
    if (contradictionNegative.test(prefix)) return true;
    start = index + action.length;
  }
}

function conflictSubjectPhrases(text: string) {
  let body = cleanInline(text).replace(contradictionLabel, "");
  body = body.replace(/(?:限制|说明|结果|结论|状态|说法)(?=\s*[：:])/gu, "");
  // Keep scope words as their own tokens before removing status/action words;
  // otherwise “本轮脱敏试读” would become one opaque noun and fail to match
  // the same “本轮” scope in the opposing sentence.
  body = body.replace(/(?:本轮|本次|这次|整体|全量|全部|当前)/gu, "$& ");
  body = body.replace(contradictionActionPattern, " ").replace(contradictionState, " ");
  body = body.replace(/[，。；、,:：！？!?|/\s]+/gu, " ").trim();
  const phrases = new Set<string>();
  for (const match of body.normalize("NFKC").toLowerCase().matchAll(/[\p{Script=Han}]+|[a-z][a-z0-9_-]*|\d+/giu)) {
    const token = match[0];
    if (token.length >= 1 && !topicStopWords.has(token) && !genericSubjectWords.has(token)) phrases.add(token);
  }
  return phrases;
}

function sameConflictSubject(left: string, right: string) {
  const leftPhrases = conflictSubjectPhrases(left);
  const rightPhrases = conflictSubjectPhrases(right);
  const shared = [...leftPhrases].filter(phrase => rightPhrases.has(phrase));
  if (!shared.length) {
    // Bare “不能交付 / 可以交付” has no noun to compare, so treat adjacent
    // bare claims as the same action. If either side names an object, require
    // an actual overlap and avoid conflating two different objects.
    return !leftPhrases.size || !rightPhrases.size;
  }
  const leftSpecific = [...leftPhrases].filter(phrase => !contradictionScopeWords.has(phrase));
  const rightSpecific = [...rightPhrases].filter(phrase => !contradictionScopeWords.has(phrase));
  if (leftSpecific.length && rightSpecific.length
    && !leftSpecific.some(phrase => rightPhrases.has(phrase))) return false;
  return true;
}

function hasExplicitUpdate(earlier: Candidate, later: Candidate) {
  if (later.order <= earlier.order) return false;
  // A later sentence that says “复测/补验/后来……” is an explicit update,
  // not a second claim about the same unchanged state.
  return explicitUpdateSignal.test(later.text) || isExplicitResolution(later.text);
}

function contradictionProgress(candidates: Candidate[]) {
  const blockersByAction = new Map<(typeof contradictionActions)[number], Candidate[]>();
  for (const candidate of candidates) {
    const terms = actionTerms(candidate.text);
    if (candidate.goal) continue;
    for (const action of terms) {
      if (!actionIsNegative(candidate.text, action)) continue;
      const list = blockersByAction.get(action) ?? [];
      list.push(candidate);
      blockersByAction.set(action, list);
    }
  }
  let pair: { blocker: Candidate; result: Candidate } | undefined;
  for (const result of candidates) {
    if (result.goal) continue;
    // Index blockers by the action they actually deny. This keeps unrelated
    // progress facts out of the pair scan and avoids a broad candidate cross
    // product on long assistant replies.
    const resultActions = [...actionTerms(result.text)]
      .filter(action => !actionIsNegative(result.text, action));
    for (const action of resultActions) {
      const blockers = blockersByAction.get(action) ?? [];
      const blocker = blockers.find(candidate => candidate.order !== result.order
        && !hasExplicitUpdate(candidate, result) && !hasExplicitUpdate(result, candidate)
        && sameConflictSubject(candidate.text, result.text));
      if (blocker) {
        pair = { blocker, result };
        break;
      }
    }
    if (pair) break;
  }
  if (!pair) return "";
  const limitation = compactFact(pair.blocker.text, 68);
  if (!limitation) return "";
  return `${finishFact(limitation)}这段回复前后说法不一，还不能确认。`;
}

function compactFact(text: string, limit = 68) {
  const clean = cleanInline(text);
  if (clean.length <= limit) return clean;
  const clauses = clean.replace(/[。！？!?]+$/u, "").split(/[，,；;]/u).map(part => part.trim()).filter(Boolean);
  const important = clauses.filter(clause => isBlocker(clause) || /(?:尚未|还没|仍需|仍待|等待|等候|缺少|缺乏|仍缺|还缺)/u.test(clause));
  const wanted = important.length ? [clauses[0], ...important] : clauses;
  const joined = [...new Set(wanted)].filter(Boolean).join("，");
  if (joined.length <= limit) return joined;
  const complete = important.find(clause => clause.length <= limit) || clauses.find(clause => clause.length <= limit);
  return complete || "";
}

function compactResultFact(text: string, limit = 36) {
  const clean = cleanInline(text);
  if (clean.length <= limit) return clean;
  const clauses = clean.replace(/[。！？!?]+$/u, "")
    .split(/[，,；;]/u).map(part => part.trim()).filter(Boolean);
  if (clauses.length < 2) return compactFact(clean, limit);
  // A true “等…后” prerequisite must stay with the action it enables. Other
  // non-quantified sentences keep the original clause selection below, so a
  // long opening cannot crowd out later explicit limitations.
  const prerequisite = /^(?:等|等到)[^。！？!?，,]{1,64}后$/u.test(clauses[0]);
  // A number in a prerequisite (for example “等 2 份报告齐了后”) is not a
  // measured result. Only enable this compression when a later clause carries
  // both a number and an explicit result signal. A few ordinary result verbs
  // are included for measured comparisons whose clause has no status marker.
  const quantifiedResult = clauses.slice(1)
    .some(clause => /\d/u.test(clause)
      && !/^(?:等|如果|若|待|当|在|只要|一旦)/u.test(clause)
      && (hasResultSignal(clause)
        || /(?:出现|有|为|低|高|少|多|减少|增加|多出|达到|占用|可用|耗时|用时)/u.test(clause)));
  if (!quantifiedResult && prerequisite) return clean.length <= 68 ? clean : "";
  const selected = [clauses[0]];
  for (const clause of clauses.slice(1)) {
    if (!hasResultSignal(clause) && !/\d/u.test(clause)) continue;
    const joined = [...selected, clause].join("，");
    if (joined.length > limit) break;
    selected.push(clause);
  }
  return selected.length > 1 ? selected.join("，") : compactFact(clean, limit);
}

function compactQualification(text: string, limit = 48) {
  const clean = cleanInline(text);
  if (clean.length <= limit) return clean;
  const clauses = clean.replace(/[。！？!?]+$/u, "")
    .split(/[，,；;]/u).map(part => part.trim()).filter(Boolean);
  const index = clauses.findIndex(clause => isQualification(clause));
  if (index >= 0) {
    const reason = clauses[index + 1] ?? "";
    const paired = [clauses[index], reason].filter(Boolean).join("，");
    if (paired.length <= limit) return paired;
  }
  return compactFact(clean, limit);
}

function finishFact(text: string) {
  return /[。！？!?\.]$/u.test(text) ? text : text + "。";
}

function factKey(text: string) {
  return cleanInline(text).replace(/[。！？!?]+/gu, "").replace(/\s+/gu, "").trim();
}

function dedupeAdjacentFacts(text: string) {
  const parts = splitSentences(text);
  if (parts.length < 2) return text;
  const kept: string[] = [];
  for (const part of parts) {
    const previous = kept.at(-1);
    if (previous && factKey(previous) && factKey(previous) === factKey(part)) continue;
    kept.push(part);
  }
  return kept.join("");
}

function stanceProgressFact(stance: AdvisorTurn["stance"] | undefined) {
  if (!stance) return "";
  const view = cleanInline(stance.view).replace(/[。！？!?]+$/u, "").trim();
  const why = cleanInline(stance.why)
    .replace(/^(?:因为|由于|理由(?:是)?|原因(?:是)?|主要原因(?:是|在于)?|考虑到|鉴于|基于)\s*[：:，,]?\s*/u, "")
    .replace(/[。！？!?]+$/u, "")
    .trim();
  // Only a blocking conclusion is safe to surface as progress. A plain
  // recommendation remains a stance and must not replace an independent
  // result or proposal in the existing progress field.
  if (!view || !why || !/(?:目前)?(?:不能选|无法选|不可选|暂不|先不|不建议)/u.test(view)) return "";
  if (!isBlocker(why) && !/(?:硬阻塞|卡点|缺口|证据不足|尚未|未验证|未实测|缺字)/u.test(why)) return "";
  return finishFact(`${view}，${why}`);
}

function chooseProgress(candidates: Candidate[], contextUnits: Unit[] = candidates.map(candidate => candidate.unit)) {
  if (!candidates.length) return "";
  const contradiction = contradictionProgress(candidates);
  if (contradiction) return contradiction;
  const resultCandidates = candidates.filter(candidate => !candidate.blocker);
  const result = chooseProgressCandidate(resultCandidates);
  const blockers = candidates.filter(candidate => candidate.blocker);
  // A late unrelated hold (for example, a publication or access detail) must
  // not displace the verification condition that qualifies the chosen result.
  // Prefer a blocker sharing the result's subject or an adjacent qualification;
  // retain the ordinary latest blocker only when no relation is available.
  const goalRelated = (candidate: Candidate) => Boolean(result?.goal && sameTopic(result.text, candidate.text)
    && (complementaryFollowUp(result, candidate, contextUnits)
      || Math.abs(candidate.unit.order - result.unit.order) <= 1 && isQualification(candidate.text)));
  const relatedBlockers = result?.goal
    ? blockers.filter(goalRelated)
    : resultCandidates.flatMap(candidate => blockers.filter(blockerCandidate =>
      sameTopic(candidate.text, blockerCandidate.text)
        || complementaryFollowUp(candidate, blockerCandidate, contextUnits)
        || complementaryFollowUp(blockerCandidate, candidate, contextUnits)
        || hasVerificationContext(blockerCandidate, contextUnits)));
  const qualifiedBlockers = blockers.filter(candidate => isQualification(candidate.text)
    && (result?.goal
      ? goalRelated(candidate)
      : resultCandidates.some(resultCandidate => sameTopic(resultCandidate.text, candidate.text)
        || adjacentCandidate(resultCandidate, candidate) && explicitQualification(candidate.text)
        || hasVerificationContext(candidate, contextUnits))));
  const fallbackBlockers = result?.goal
    ? blockers.filter(candidate => /(?:失败|阻塞|未通过|出错|报错|无法|不能)/u.test(candidate.text))
    : blockers;
  const preferredBlockers = relatedBlockers.length ? [...new Set(relatedBlockers)]
    : qualifiedBlockers.length ? qualifiedBlockers : fallbackBlockers;
  let blocker = preferredBlockers.length
    ? preferredBlockers.sort((left, right) => {
      const leftDistance = resultCandidates.length
        ? Math.min(...resultCandidates.map(candidate => Math.abs(left.position - candidate.position))) : left.position;
      const rightDistance = resultCandidates.length
        ? Math.min(...resultCandidates.map(candidate => Math.abs(right.position - candidate.position))) : right.position;
      return leftDistance - rightDistance || right.focusScore - left.focusScore || left.order - right.order;
    }).at(0)
    : chooseCandidate(fallbackBlockers);
  const acceptance = chooseCandidate(candidates.filter(isNegativeAcceptance));
  const acceptanceResolved = acceptance && candidates.some(candidate => !candidate.blocker
    && candidate.order > acceptance.order
    && sameTopic(candidate.text, acceptance.text)
    && isResolvedResult(candidate.text));
  let selected = [result, blocker].filter((candidate, index, all): candidate is Candidate =>
    Boolean(candidate) && all.findIndex(item => item?.order === candidate?.order && item?.text === candidate?.text) === index)
    .sort((left, right) => left.order - right.order);

  const sameSubject = Boolean(result && blocker && sameTopic(result.text, blocker.text));
  const qualifiedPair = Boolean(result && blocker
    && (complementaryFollowUp(result, blocker, contextUnits) || complementaryFollowUp(blocker, result, contextUnits)));
  const qualificationRelated = Boolean(blocker && isQualification(blocker.text)
    && resultCandidates.some(candidate => sameTopic(candidate.text, blocker.text)
      || adjacentCandidate(candidate, blocker)
        && (explicitQualification(blocker.text) || isDeliveryFact(candidate.text)))
      || blocker && hasVerificationContext(blocker, contextUnits));
  if (result && blocker && (sameSubject || qualifiedPair || qualificationRelated)) {
    const later = result.order >= blocker.order ? result : blocker;
    const hardContradiction = /(?:失败|未通过|无法|不能|不支持|出错|报错|阻塞)/u;
    // A later statement is allowed to clear a limitation only when it names
    // the same subject and explicitly reports a recheck or recovery. A bare
    // “已完成/已通过” can be another scope or another measurement, so keep
    // the earlier qualification beside it.
    if (later === result && sameSubject && isExplicitResolution(result.text)) {
      selected = [result];
    } else if (later === blocker && hardContradiction.test(blocker.text) && !isQualification(blocker.text)) {
      selected = [blocker];
    } else {
      // A pending prerequisite complements a completed result. It is not a
      // correction merely because both sentences name the same subject.
      selected = [result, blocker].sort((left, right) => left.order - right.order);
    }
  } else if (result && blocker && (result.focusScore > 0 || blocker.focusScore > 0)) {
    const relevant = result.focusScore >= blocker.focusScore ? result : blocker;
    const other = relevant === result ? blocker : result;
    if (relevant.focusScore > other.focusScore
      && !complementaryFollowUp(result, blocker, contextUnits) && !complementaryFollowUp(blocker, result, contextUnits)) selected = [relevant];
  }

  // Focus ranking can otherwise discard a failed acceptance row in favour of
  // a broad successful status. Retain the latest such row as the bounded
  // counter-result; it is still limited to the current assistant answer.
  if (acceptance && !acceptanceResolved && !selected.some(candidate => candidate.order === acceptance.order)) {
    selected = [...selected, acceptance].sort((left, right) => left.order - right.order);
  }

  // Keep adjacent bounded-scope statements even when the first limitation is
  // itself a blocker. This covers a delivery followed by “only one run” and
  // then a broader recheck still pending; requiring the same topic alone
  // loses the middle sentence when its subject is abbreviated.
  const qualificationResults = blocker
    ? candidates.filter(candidate => candidate.order !== blocker.order && isQualification(candidate.text)
      && (sameTopic(candidate.text, blocker.text)
        || adjacentCandidate(candidate, blocker)
        || adjacentCandidate(blocker, candidate)
        || Boolean(result && (sameTopic(candidate.text, result.text)
          || adjacentCandidate(result, candidate))))) : [];
  if (qualificationResults.length) {
    selected = [...selected, ...qualificationResults]
      .filter((candidate, index, all) => all.findIndex(item => item.order === candidate.order) === index)
      .sort((left, right) => left.order - right.order);
  }

  // Only repair the narrow failure where the ordinary parser leaves a single
  // broad assessment on screen. Keep the existing ranking for real results;
  // append the first later qualified hold and its immediately following
  // qualified sentence so a concrete verification gap is not hidden.
  if (selected.length === 1 && isBroadAssessment(selected[0])) {
    const opening = selected[0];
    const later = candidates.filter(candidate => candidate.order > opening.order
      && candidate.blocker && isQualification(candidate.text))
      .sort((left, right) => left.order - right.order)[0];
    if (later) {
      const following = candidates.find(candidate => candidate.order > later.order
        && candidate.blocker && isQualification(candidate.text)
        && adjacentCandidate(later, candidate));
      selected = [opening, later, following]
        .filter((candidate, index, all): candidate is Candidate => Boolean(candidate)
          && all.findIndex(item => item?.order === candidate?.order) === index)
        .sort((left, right) => left.order - right.order);
    }
  }

  // When a qualification is present, retain a nearby explicit delivery or
  // review result even if a later technical sentence won the ordinary focus
  // ranking. This keeps “what was delivered” next to the condition that
  // limits whether it is ready to rely on.
  if (result && blocker && isQualification(blocker.text) && !isDeliveryFact(result.text)) {
    const delivery = chooseCandidate(candidates.filter(candidate =>
      !candidate.blocker && isDeliveryFact(candidate.text) && candidate.order < blocker.order));
    if (delivery && !selected.some(candidate => candidate.order === delivery.order)) {
      // Keep an explicit scope qualification that sat between the delivery
      // and the pending condition. Dropping it makes a bounded one-run
      // conclusion look like an unrestricted result on the first screen.
      const retainedQualifications = selected.filter(candidate => isQualification(candidate.text));
      selected = [...selected.filter(candidate => candidate.order !== result.order), delivery,
        ...retainedQualifications]
        .filter((candidate, index, all) => all.findIndex(item => item.order === candidate.order) === index)
        .sort((left, right) => left.order - right.order);
    }
  }

  // A compound question can have two independently useful results. Keep one
  // additional strongly focused result when it is a distinct topic; an
  // appended aside is deliberately excluded so a tail sentence cannot hide
  // the answer to the question.
  const additionalResult = result
    ? [...resultCandidates]
      .filter(candidate => candidate !== result
        && candidate.focusScore >= 3
        && !candidate.addendum
        && (candidate.mainAnswer || Math.abs(candidate.unit.order - result.unit.order) <= 3)
        && !sameTopic(candidate.text, result.text))
      .sort((left, right) =>
        progressPriority(right) - progressPriority(left) || left.order - right.order)
      .at(0)
    : undefined;
  if (additionalResult && !selected.some(candidate => candidate.order === additionalResult.order)) {
    selected = [...selected, additionalResult]
      .filter((candidate, index, all) => all.findIndex(item => item.order === candidate.order) === index)
      .sort((left, right) => left.order - right.order);
  }

  const complete = selected.map(candidate => {
    const compact = candidate.goal ? formatVerificationGoal(candidate.text) : compactFact(candidate.text);
    return compact ? finishFact(compact) : "";
  }).filter(Boolean);
  if (!complete.length) return "";
  let output = complete.reduce((value, part) => {
    if (!value) return part;
    return /[。！？!?]$/u.test(value) ? value + part : value + "；" + part;
  }, "");
  let preservedQualificationTriplet = false;
  if (output.length > 68) {
    // A qualification changes whether the preceding delivery is usable. Keep
    // one compact, complete result beside that qualification before falling
    // back to a single fact; never cut a negative or waiting clause in half.
    if (result && blocker && isQualification(blocker.text)) {
      // Two nearby qualifications are enough for this bounded pattern: the
      // one-run scope and the broader recheck. Cap each part so the triplet
      // still fits the small progress card.
      const qualificationParts = selected.filter(candidate => isQualification(candidate.text))
        .slice(0, 2).map(candidate => compactFact(candidate.text, 30)).filter(Boolean);
      const deliveryResult = selected.find(candidate => isDeliveryFact(candidate.text));
      // With one pending qualification there is room to retain a complete
      // quantified result. Keep the tighter budget when two limitations must
      // remain visible, so the short card does not lose its boundaries.
      const resultBudget = qualificationParts.length > 1 ? 20 : 36;
      const compactResult = deliveryResult
        ? compactResultFact(deliveryResult.text, resultBudget)
        : compactResultFact(result.text, resultBudget);
      const triplet = [compactResult, ...qualificationParts]
        .filter(Boolean).map(finishFact).join("");
      if (qualificationParts.length && triplet.length <= 84) {
        output = triplet;
        preservedQualificationTriplet = true;
      }
      const paired = [compactResult || compactFact(result.text, 36), compactFact(blocker.text, 36)]
        .filter(Boolean).map(finishFact).join("");
      if (!preservedQualificationTriplet && output.length > 68 && paired.length <= 68) output = paired;
    }
  }
  if (output.length > 68 && !preservedQualificationTriplet && result && additionalResult) {
    // Keep two focused answers visible when the full sentences do not fit the
    // small card. Each side is compacted independently; do not splice a
    // sentence or use the unrelated trailing aside as the fallback.
    const focusedParts = [result, additionalResult]
      .map(candidate => compactResultFact(candidate.text, 30) || compactFact(candidate.text, 30))
      .filter(Boolean).map(finishFact);
    const focusedOutput = focusedParts.join("");
    if (focusedParts.length === 2 && focusedOutput.length <= 68) {
      output = focusedOutput;
      preservedQualificationTriplet = true;
    }
  }
  if (output.length > 68 && !preservedQualificationTriplet && !result && blocker) {
    // When every selected sentence is a limitation, the first one is often
    // the assessment and the adjacent qualification explains why it is not
    // ready to rely on. Keep both bounded clauses instead of returning only
    // the earliest blocker. This is display-only and does not create an
    // action or a permission to continue.
    const qualification = selected.find(candidate => candidate.order !== blocker.order
      && isQualification(candidate.text));
    if (qualification) {
      const paired = [compactFact(blocker.text, 36), compactQualification(qualification.text, 60)]
        .filter(Boolean).map(finishFact).join("");
      if (paired.length <= 84) {
        output = paired;
        preservedQualificationTriplet = true;
      }
    }
  }
  if (output.length > 68 && !preservedQualificationTriplet) {
    const primary = acceptance && !acceptanceResolved
      ? acceptance : (blocker && (!result || blocker.focusScore >= result.focusScore) ? blocker : result);
    const compact = primary ? compactFact(primary.text) : "";
    output = compact ? finishFact(compact) : "";
  }
  return output;
}

type DiscussionInfo = { text: string; kind: "conclusion" | "endpoint" | "topic" };

function discussionInfo(units: Unit[]): DiscussionInfo | undefined {
  let conclusion = "";
  let endpoint = "";
  let topic = "";
  for (const unit of units) {
    if (unit.kind === "quote") continue;
    for (const sentence of splitSentences(unit.text)) {
      const match = sentence.match(discussionLead);
      if (match && !unit.excluded) {
        const content = sentence.slice(match[0].length).trim();
        const compact = compactFact(content);
        if (compact && !isFutureOrQuestion(content)) conclusion = compact;
      }
      const endpointMatch = sentence.match(endpointLead);
      const endpointSectionBlocked = /(?:历史|示例|计划|未来|目标|备选|草稿|草案)/iu.test(unit.section);
      if (endpointMatch && !endpointSectionBlocked && !/^(?:如果|若|一旦|完成后|达到终点后)/u.test(sentence)) {
        const content = sentence.slice(endpointMatch[0].length).trim();
        const compact = compactFact(content);
        if (compact) endpoint = compact;
      }
      if (endpointProposal.test(sentence) && !endpointSectionBlocked) {
        const content = sentence.replace(/^(?:(?:我(?:们)?\s*)?(?:建议|推荐)|我的建议(?:是)?)\s*[：:，,]?\s*/u, "").trim();
        const compact = compactFact(content);
        if (compact) endpoint = compact;
      }
      if (!unit.excluded && discussionTopicLead.test(sentence)
        && (noResultStatement.test(sentence) || /(?:聊清楚|讨论范围|讨论是否|只讨论)/u.test(sentence))) {
        const compact = compactFact(sentence);
        if (compact) topic = compact;
      }
    }
  }
  if (conclusion) return { text: finishFact(conclusion), kind: "conclusion" };
  if (endpoint) return { text: finishFact(endpoint), kind: "endpoint" };
  if (topic) return { text: finishFact(topic), kind: "topic" };
  return undefined;
}

export function readAdvisorTurn(text: string, focus = ""): AdvisorTurn {
  const { units, sawExcluded } = parseUnits(text);
  const candidates = currentCandidates(units, focus);
  const proposal = proposalInfo(units, focus);
  const stance = stanceInfo(units, focus);
  const discussion = discussionInfo(units);
  // The adapter treats `discussion` as a deliberate non-result and would
  // otherwise hide a real result from the same answer. Keep discussion-only
  // output separate; factual progress always wins.
  const visibleDiscussion = candidates.length ? undefined : discussion;
  const selectedProgress = chooseProgress(candidates, units);
  const normalizeForComparison = (value: string) => value.replace(/[。！？!?\s]/gu, "").trim();
  const proposalOnly = Boolean(selectedProgress && proposal.proposal
    && (normalizeForComparison(selectedProgress) === normalizeForComparison(proposal.proposal)
      || normalizeForComparison(selectedProgress).includes(normalizeForComparison(proposal.proposal))));
  const blockingStanceProgress = stanceProgressFact(stance);
  const progress = dedupeAdjacentFacts(
    blockingStanceProgress && proposalOnly ? blockingStanceProgress : selectedProgress,
  )
    || (!focus.trim() && visibleDiscussion ? "上次建议" + visibleDiscussion.text : "")
    || (focus.trim() && visibleDiscussion && visibleDiscussion.kind !== "conclusion" ? visibleDiscussion.text : "");
  const meaningful = text.trim().length > 0;
  const suppressed = units.some(unit => unit.excluded || splitSentences(unit.text).some(sentence =>
    isFutureOrQuestion(sentence) || commandLine.test(sentence)));
  const discardFallback = meaningful && (sawExcluded || Boolean(discussion) || suppressed)
    && !progress && !proposal.proposal;
  return {
    progress,
    proposal: proposal.proposal,
    rationale: proposal.rationale,
    ...(stance ? { stance } : {}),
    ...(visibleDiscussion ? { discussion: visibleDiscussion.text } : {}),
    ...(discardFallback ? { discardFallback: true } : {}),
  };
}



