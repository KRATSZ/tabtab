const choiceFocus = /(?:选择|取舍|哪个|哪种|哪一个|怎么选|选哪|还是|要不要|是否|能否|值得|应否|该不该|推荐|建议|怎么看|判断|决定|定下来)/u;
const conditionFocus = /(?:条件|门槛|超过|达到|满足|如果|只有|再考虑|再决定|按原计划|改不改|是否继续)/u;

const answerGap = /(?:不能(?:定|选|判断|决定)|无法(?:判断|选择|决定)|不好判断|证据不足|缺口|缺少|缺乏|尚未|仍未|还没|待(?:确认|核对|验证|实测|比较)|会改变选择|不能单独决定|不做选择|不安排(?:检查|执行)|不按原计划)/u;
const answerTendency = /(?:我(?:们)?(?:暂时|先|更)?(?:建议|推荐|倾向|偏向|喜欢|偏好|主张|同意|反对|支持)|(?:目前|现在)?(?:建议|推荐|倾向|偏向)|改为|改选|更适合|更稳妥|更合理|更值得|更推荐|不值得|不宜|不应|选(?:择)?|采用|保留|暂不|先不|反对|支持|不做选择|不安排(?:检查|执行)|不按原计划)/u;
const answerLead = /^(?:我(?:们)?|目前|现在|结论|判断|建议|推荐|上次建议的|缺口|条件|不按原计划|不做选择|不能|无法|暂不|先不|反对|支持|选择|选|采用|保留)/u;
const comparativeAnswer = /(?:更适合|更稳妥|更合理|更值得|更推荐|更好|更快|更稳定|更可靠|更喜欢|更偏好)/u;

const unsafePackaging = /(?:^|\n)\s*(?:>|(?:user|assistant|system|tool|function)\s*[:：]|```|#\s|\{|\[)/iu;
const untrustedLead = /^(?:引用|原文|引述|示例|例如|比如|历史|前情|背景|此前|之前|昨天|旧建议|回顾|上次回答|上次的回答|上次说法|以前建议|原先建议|上次建议(?!的))\s*[：:，,]?/u;
const commandWords = "(?:运行|执行|打开终端|修改|删除|发布|部署|写入|发送|粘贴|复制|安装|升级|重启)";
const commandLead = new RegExp(`^(?:[$#]\\s*|(?:请|帮我|直接|建议|推荐|可以)?\\s*(?:先)?${commandWords}(?=\\s|$|[A-Za-z0-9_-]))`, "iu");
const executionSignal = new RegExp(`(?:^|[。！？!?；;，,：:]\\s*)(?:(?:下一步|接下来)\\s*[：:]?\\s*)?(?:我(?:会|来)?\\s*)?(?:请|建议|推荐|可以)?\\s*(?:先)?${commandWords}(?=\\s|$|[A-Za-z0-9_-])`, "iu");
const secretSignal = /(?:password|passwd|secret|token|bearer|api[\s_-]*key|私钥|密钥|口令|密码|访问令牌|身份证(?:号|号码)?|银行卡(?:号|号码)?|手机号|电话号码|邮箱(?:地址)?|电子邮件|住址|真实姓名|https?:\/\/|www\.|\bsk-[a-z0-9_-]{8,}\b)/iu;
const citationSignal = /(?:\[[^\]\n]{1,80}\]\([^\n)]*\)|(?:来源|引用|参考文献)\s*[：:])/u;
const danglingEnd = /(?:[，,；;：:、]|因为|由于|如果|若|只有|除非|否则|以及|并且|但是|不过|但|而|和|与|或|才|再|等|待|仍|还|需|要|将|并)$/u;
const terminalCount = /[。！？!?]/gu;

const focusNoise = /(?:现在|当前|请问|请|帮我|给我|判断|决定|评估|说明|看法|观点|选择|选哪个|哪个|哪种|哪一个|怎么选|选哪|还是|要不要|是否|能否|值得|应否|该不该|推荐|建议|怎么看|定下来|独立|如果|只有|再考虑|再决定|条件|门槛|方案|工具|方式|两者|我们|你|我)/giu;
const noChoiceFocus = /(?:只记录|只讨论|不做选择|不要(?:给|替我)?(?:建议|判断|决定)|暂不(?:执行|选择|判断)|先别选|不开始(?:修复|实测|检查))/u;
const genericAnchor = new Set(["比较", "结果", "数据", "时间", "条件", "选择", "决定", "方案", "工具", "方面", "项目", "团队"]);
const evidenceBlocker = /(?:漏|没回来|未(?:核对|验证|复测|完成|找到)|尚未|还没|仍(?:有|会|未)|不完整|被改掉|影响|失败|缺(?:少|口)?|阻塞|暂停|停止|不能|无法|风险|问题)/u;
const evidenceCheck = /(?:核对|确认|复现|恢复演练|复测|验证|实测|检查|达到|满足|条件|样本|命中率|保留|完整|重启|再决定|继续|是否)/u;
const evidenceObserved = /(?:已经|已|刚|试过|试了|试读|做过|测过|实测|核对过|对上|收到|出现|发现|反馈|没回来|漏(?:了|掉)?|被改掉|按预期|完整)/u;
const evidenceConclusion = /(?:可以继续|能够继续|再决定|是否继续|再扩大|先暂停|先别|暂不|不能(?:继续|定|选)|不应|仍需)/u;
const unresolvedEvidence = /(?:尚未|仍未|还没|未(?:通过|解决|完成|验证|实测)|没(?:有)?(?:通过|解决|完成|核对))/u;
const prematureGoAhead = /(?:可以|能够|接着|扩大|继续(?:做|用|下一批|发布|上线))/u;
const verifiedAnswer = /(?:已经|已|确认|验证|复核|复测|实测|都(?:完整|齐|通过|正常)|按预期|确认解决|可以继续|能够继续)/u;
const genericProgress = /^(?:这个|该|此)?(?:问题|故障|事项|环节)(?:已经|已|确认)?(?:复现并)?(?:确认)?(?:解决|修好|恢复|通过)(?:了)?[，,；;。．\s]*(?:可以|能够|可|接着|继续)/u;
const unresolvedProgress = /(?:还没|尚未|仍未|未(?:解决|修好|通过|验证|核对|实测|确认|完成)|不能(?:继续|上线|发布)|暂停|先别)/u;
const staleResolution = /(?:上次(?:已|已经|确认|验证|通过|解决)|以前(?:已|已经)|旧(?:结果|证据)|后来|之前.*(?:通过|解决|确认))/u;
const evidenceHistory = /(?:历史|前情|背景|此前|之前|昨天|旧建议|回顾|上次(?:回答|建议)|原先|翻案|改口|后来|现在改(?:用|成|为)|改为推荐|改选|重新选择|转而|不按原计划)/u;
const evidenceMultiChoice = /(?:二选一|两者之间|[A-Z]\s*[/／]\s*[A-Z]|(?:方案\s*)?[A-Z甲乙丙]\s*(?:还是|或者|或|和|与)\s*(?:方案\s*)?[A-Z甲乙丙]|[A-Za-z][A-Za-z0-9_-]{1,}\s*(?:还是|或者|或|和|与)\s*[A-Za-z][A-Za-z0-9_-]{1,}|[\p{Script=Han}]{2,}\s*(?:还是|或者|或)\s*[\p{Script=Han}]{2,})/iu;
const hypotheticalLead = /^(?:如果|若|假设|一旦|只要|除非|计划|将来|以后|预期|目标)/u;

function normalize(value: string) {
  return value.trim().replace(/\r\n?/gu, "\n").replace(/\s+/gu, " ").trim();
}

function codePointLength(value: string) {
  return Array.from(value).length;
}

function balancedDelimiters(value: string) {
  const pairs: Array<[string, string]> = [["（", "）"], ["(", ")"], ["【", "】"], ["[", "]"], ["《", "》"]];
  for (const [left, right] of pairs) {
    if ((value.match(new RegExp(`\\${left}`, "gu")) ?? []).length
      !== (value.match(new RegExp(`\\${right}`, "gu")) ?? []).length) return false;
  }
  if ((value.match(/“/gu) ?? []).length !== (value.match(/”/gu) ?? []).length
    || (value.match(/‘/gu) ?? []).length !== (value.match(/’/gu) ?? []).length) return false;
  return true;
}

function focusAnchors(focus: string, includeShortEvidence = false) {
  const body = normalize(focus).normalize("NFKC").replace(focusNoise, " ");
  const anchors = new Set<string>();
  for (const match of body.matchAll(/[A-Za-z][A-Za-z0-9_-]*|\d+(?:\.\d+)?|[\p{Script=Han}]+/giu)) {
    const token = match[0].toLowerCase();
    if (/^[a-z\d]/u.test(token)) {
      if (token.length >= 1 && !genericAnchor.has(token)) anchors.add(token);
      continue;
    }
    if (token.length < 2) continue;
    if (token.length === 2 && !includeShortEvidence) continue;
    if (token.length <= 8 && !genericAnchor.has(token)) anchors.add(token);
    const max = Math.min(6, token.length);
    const min = includeShortEvidence ? 2 : 3;
    for (let size = min; size <= max; size++) {
      for (let index = 0; index + size <= token.length; index++) {
        const part = token.slice(index, index + size);
        if (!genericAnchor.has(part)) anchors.add(part);
      }
    }
  }
  return anchors;
}

function focusMatchesAnswer(answer: string, focus: string, gap: boolean, includeShortEvidence = false) {
  if (noChoiceFocus.test(focus) || gap) return true;
  const anchors = focusAnchors(focus, includeShortEvidence);
  if (!anchors.size) return true;
  const body = answer.normalize("NFKC").toLowerCase();
  return [...anchors].some(anchor => body.includes(anchor));
}

function recalledAnswer(answer: string, limit = 80) {
  const recalled = `上次的回答：“${answer}”`;
  return codePointLength(recalled) <= limit ? recalled : "";
}

function recalledProgress(answer: string) {
  const recalled = `上次回答：“${answer}”`;
  return codePointLength(recalled) <= 80 ? recalled : "";
}

function isCompleteShortAnswer(answer: string, limit = 72) {
  if (!answer || codePointLength(answer) < 4 || codePointLength(answer) > limit) return false;
  if (unsafePackaging.test(answer) || untrustedLead.test(answer) || commandLead.test(answer)
    || executionSignal.test(answer)) return false;
  if (/(?:^|\s)<\/?(?:user|assistant|system|tool|function|result)\b[^>]*>/iu.test(answer)) return false;
  if (/^[“"'‘’].*[”"'‘’]$/u.test(answer)) return false;
  if (secretSignal.test(answer) || citationSignal.test(answer)) return false;
  if (!balancedDelimiters(answer) || /(?:\.\.\.|……|[：:]$|[？?]$)/u.test(answer)) return false;
  if (danglingEnd.test(answer)) return false;
  const endings = answer.match(terminalCount)?.length ?? 0;
  if (endings > 3) return false;
  if (answer.includes("\n") || /(?:^|\s)(?:user|assistant|system|tool)\s*[:：]/iu.test(answer)) return false;
  return true;
}

function hasDecisionMeaning(answer: string) {
  return answerGap.test(answer)
    || answerTendency.test(answer)
    || answerLead.test(answer)
    || comparativeAnswer.test(answer);
}

function evidenceAnswerEligible(answer: string, focus: string, limit = 72, requireVerified = false) {
  if (!isCompleteShortAnswer(answer, limit) || hypotheticalLead.test(answer)
    || evidenceHistory.test(answer) || evidenceMultiChoice.test(answer)) return false;
  if (!evidenceBlocker.test(answer) || !evidenceCheck.test(answer)
    || requireVerified && (!evidenceObserved.test(answer) || !evidenceConclusion.test(answer))) return false;
  if (unresolvedEvidence.test(answer) && prematureGoAhead.test(answer)
    && !/(?:先暂停|先别|暂不|不能(?:继续|定|选))/u.test(answer)) return false;
  return focusMatchesAnswer(answer, focus, false, true);
}

/**
 * Keep a short, self-contained decision answer attributable to the prior
 * assistant turn. This is deliberately a display helper, not a fact parser:
 * it never rewrites, truncates, or upgrades a recommendation to a decision.
 */
export function shortDecisionRecall(answer: string, focus: string, progress = ""): string {
  if (typeof answer !== "string" || typeof focus !== "string") return "";
  if (secretSignal.test(focus)) return "";
  const clean = normalize(answer);
  const extended = typeof progress === "string" && Boolean(progress.trim());
  if (!isCompleteShortAnswer(clean, extended ? 100 : 72) || !hasDecisionMeaning(clean)) return "";
  const focusIsDecision = choiceFocus.test(focus) || conditionFocus.test(focus);
  const gap = answerGap.test(clean);
  if (!focusIsDecision && !gap && !answerTendency.test(clean)) return "";
  if (!focusMatchesAnswer(clean, focus, gap)) return "";
  return recalledAnswer(clean, extended ? 108 : 80);
}

/**
 * Keep only a short answer whose own text carries a concrete blocker and a
 * checkable condition. The caller uses this as progress, so the answer stays
 * attributed and is never converted into an executable instruction.
 */
export function shortDecisionEvidence(answer: string, focus: string): string {
  if (typeof answer !== "string" || typeof focus !== "string") return "";
  if (secretSignal.test(focus)) return "";
  const clean = normalize(answer);
  if (!evidenceAnswerEligible(clean, focus)) return "";
  return recalledAnswer(clean);
}

/**
 * Replace only a generic “问题已解决，可以继续” progress line when the
 * current short answer itself supplies the observed verification and the
 * continuation boundary. The answer remains attributed; no permission or
 * action is inferred here.
 */
export function recoverVerifiedProgress(answer: string, focus: string, progress: string): string {
  if (typeof answer !== "string" || typeof focus !== "string" || typeof progress !== "string") return "";
  const current = normalize(progress)
    .replace(/^(?:上次聊到|当前(?:进展|进度)|进展|结果|结论|状态)\s*[：:]\s*/u, "");
  if (!genericProgress.test(current) || unresolvedProgress.test(current) || staleResolution.test(current)) return "";
  const cleanAnswer = normalize(answer);
  if (secretSignal.test(focus) || !evidenceAnswerEligible(cleanAnswer, focus, 80, true)
    || !verifiedAnswer.test(cleanAnswer) || staleResolution.test(cleanAnswer)) return "";
  return recalledProgress(cleanAnswer);
}
