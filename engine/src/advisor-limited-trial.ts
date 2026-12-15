/**
 * Recover one bounded-trial recommendation from the current final answer.
 *
 * This is intentionally narrower than a general intent parser: it needs one
 * affirmative recommendation, a count tied to an object, and a concrete
 * observation to check. The caller supplies only the matched, no-draft Codex
 * answer and current focus, so this helper never reads project notes or acts
 * on the suggested trial.
 */
export type LimitedTrialDecision = {
  next: string;
  reason: string;
  reply: string;
  replyWhy: string;
};

const wrapper = /(?:```|(?:^|\n)\s*(?:user|assistant|system|developer|tool|助手)\s*[:：]|response_item|tool_call|function_call|tool_result|<\/?(?:tool|function|environment|system|message|result)\b)/iu;
const sensitive = /(?:密码|口令|凭据|密钥|令牌|token|secret|credential|authorization|bearer|api[_ -]?key|身份证|银行卡|手机号|电话号码|真实姓名|https?:\/\/|www\.)/iu;
const quote = /["'“”「」『』]/u;
const historical = /(?:示例|例如|假设|如果|若|一旦|上次|之前|此前|历史|过去|曾经|引用|引述|据说|转述|他说|她说|对方说|讨论过|计划|打算|准备)/u;
const reversal = /(?:后来|之后|最终|不过|但是|然而|改为|改成|转而|撤回|推翻|不再).{0,40}(?:扩大|开放|推广|上线|发布|继续|再做|采用|放开)/u;
const directExpansion = /(?:已经|已|现在|今天|马上|直接|不再等|无需再|可以直接).{0,24}(?:扩大|开放|推广|上线|发布|放开|让[^。！？!?；;]{0,18}(?:开始|继续)用)/u;
const expansionOpposition = /(?:不(?:要|想|再)|先不|暂不|反对|拒绝|无需|不用).{0,16}(?:扩大|开放|推广|上线|发布|放开|让[^。！？!?；;]{0,18}(?:开始|继续)用)/u;
const explicitAuthorization = /(?:我(?:们)?|用户|负责人)?\s*(?:已经|已|今天|现在)?\s*(?:决定|同意|确认|允许).{0,20}(?:扩大|开放|推广|上线|发布|放开|让[^。！？!?；;]{0,18}(?:开始|继续)用)/u;
const question = /(?:[？?]|能否|能不能|可不可以|可以不可以|要不要|是否|该不该|值不值得|什么时候|何时|(?:吗|呢)$)/u;
const expansionQuestion = /(?:扩大|全面|正式|开放|放开|推广|上线|发布|开始(?:让|给|供)?[^。！？!?；;，,]{0,18}(?:用|报名|参加)|让[^。！？!?；;，,]{0,18}(?:开始|继续)用|交付)/u;
const adviceLead = /(?:建议|推荐|主张|下一步|接下来|可以继续(?:下一步)?)/gu;
const checkLead = /(?:看看?|看下|看一下|确认|核实|核对|验证|检查|观察|判断|了解|弄清楚|搞清楚)\s*/gu;
const trialVerb = /(?:试用|试试|试一下|实测|测试|报名|填写|走一遍|跑一遍|使用|体验|各试|分别试)/u;
const narrowGroup = /(?:\d+\s*(?:[-~～至到]\s*\d+\s*)?(?:名|位|人|家|户|组|个|份|次|轮|批)|[一二三四五六七八九十百千万两俩]+\s*(?:名|位|人|家|户|组|个|份|次|轮|批)|两三|三五|几个|少数|少量|一小批|小范围|局部)/u;
const forbiddenObject = /(?:联系人|通讯录|地址簿|所有用户|全部用户|全体用户|每个用户)/u;
const disallowedExpansion = /(?:发给\s*(?:所有人|大家|全体|全部|所有用户)|通知\s*(?:所有人|大家|全体|全部|所有用户|用户)|开放给\s*(?:所有人|大家|全体|全部|所有用户|用户)|给\s*(?:所有人|大家|全体|全部|所有用户|用户)(?:\s*(?:使用|报名|试用|开始|继续))?|让\s*(?:所有人|大家|全体|全部|所有用户|用户).{0,12}(?:使用|报名|开始|继续)|(?:后|再|然后)\s*通知(?:所有人|大家|全体|全部|所有用户|用户)?)/u;
const unsafe = /(?:发布|部署|上线|安装|卸载|删除|清空|覆盖|修改|改写|写入|保存|提交|发送|外发|联系|邀请|授权|开权限|执行|运行命令|调用|登录|付款|购买|迁移|回滚|重启|真实数据)/iu;
const negative = /(?:不(?:要|建议|再|让)|先不|暂不|别(?:再)?|暂停|停止|是否|要不要|能否|能不能)/u;

function clean(value: string) {
  return value.replace(/\r\n?/gu, " ")
    .replace(/\*\*([^*\n]{1,240})\*\*/gu, "$1")
    .replace(/__([^_\n]{1,240})__/gu, "$1")
    .replace(/^\s*(?:[-+*]|\d+[.)])\s+/gmu, "")
    .replace(/[ \t]+/gu, " ").trim();
}

function withoutEnding(value: string) {
  return value.replace(/[。！？!?；;]+$/gu, "").replace(/[，,、：:]\s*$/u, "").trim();
}

function units(value: string) {
  return clean(value).split(/(?<=[。！？!?；;])|\n/gu).map(part => part.trim()).filter(Boolean);
}

function safe(value: string) {
  const text = clean(value);
  return Boolean(text) && text.length <= 4096 && !wrapper.test(text)
    && !sensitive.test(text) && !quote.test(text);
}

function meaningfulFocus(value: string) {
  return /[\p{Script=Han}\p{L}\d]/u.test(clean(value));
}

function focusAllowsExpansion(value: string) {
  const focus = clean(value);
  if (!meaningfulFocus(focus) || sensitive.test(focus) || quote.test(focus) || historical.test(focus)
    || expansionOpposition.test(focus) || explicitAuthorization.test(focus)) return false;
  // A bare “？” or a quoted/forwarded question is not permission to make a
  // local action. The actual user may ask a current expansion question.
  return question.test(focus) && expansionQuestion.test(focus);
}

function explicitExpansionGuard(value: string) {
  const match = value.match(/((?:确认|核对|看清|验证|检查)[^。！？!?；;]{0,36}后\s*(?:再\s*)?(?:决定|考虑|看|扩大|开放|推广|上线|发布|放开)[^。！？!?；;]{0,44}|再\s*(?:决定|考虑|看|扩大|开放|推广|上线|发布|放开)[^。！？!?；;]{0,44})/u);
  return match?.[1]?.replace(/^[，,、\s]+|[，,、\s]+$/gu, "").trim() ?? "";
}

function recommendationAction(prefix: string) {
  const matches = [...prefix.matchAll(adviceLead)];
  const last = matches.at(-1);
  if (!last || last.index === undefined) return "";
  const attached = prefix.slice(0, last.index);
  if (attached && !/[，,；;。！？!?：:\s]$/u.test(attached)
    && !/(?:我|我们|我的)$/u.test(attached)) return "";
  let action = prefix.slice(last.index + last[0].length)
    .replace(/^[，,：:]\s*/u, "").trim();
  if (!action || negative.test(action) || /[？?]$/u.test(action)
    || forbiddenObject.test(action) || unsafe.test(action) || historical.test(action)) return "";
  // A bounded recommendation is affirmative and starts with a small-trial
  // cue. Keep the source wording; do not invent a project-specific verb.
  if (!/^(?:先|再|暂时先|先行|只)/u.test(action) || !narrowGroup.test(action)
    || !trialVerb.test(action)) return "";
  if (action.length > 72) return "";
  return withoutEnding(action);
}

function criterionAndGuard(raw: string) {
  // A question in the answer is not a recommendation. Check before trimming
  // terminal punctuation, otherwise “看看是否顺利吗？” becomes an action.
  if (/[？?]/u.test(raw)) return undefined;
  const original = withoutEnding(raw).trim();
  const text = original;
  if (!text) return undefined;
  const guardIndex = text.search(/[，,]\s*(?:确认|核对|看清|验证|检查)[^。！？!?；;]{0,36}后\s*(?:再\s*)?(?:决定|考虑|看|扩大|开放|推广|上线|发布|放开)|[，,]\s*再\s*(?:决定|考虑|看|扩大|开放|推广|上线|发布|放开)/u);
  const body = guardIndex >= 0 ? text.slice(0, guardIndex).trim() : text;
  const guard = guardIndex >= 0 ? explicitExpansionGuard(text.slice(guardIndex)) : "";
  const criterion = body.replace(/^(?:看看?|看下|看一下|确认|核实|核对|验证|检查|观察|判断|了解|弄清楚|搞清楚)\s*/u, "").trim();
  const natural = criterion
    .replace(/^(.{1,36})有没有看不懂$/u, "$1时有没有不明白的地方")
    .replace(/^(.{1,36})是否看不懂$/u, "$1时有没有不明白的地方");
  if (!natural || natural.length > 80 || /[？?]$/u.test(natural)
    || sensitive.test(natural) || unsafe.test(natural)
    || !/[\p{Script=Han}\p{L}\d]/u.test(natural)) return undefined;
  return { criterion: natural, guard };
}

/**
 * Return one local pair or nothing. A missing expansion guard is filled only
 * as the generic conditional “再决定要不要扩大范围”，never by copying the
 * user's question or by authorizing the expansion.
 */
export function limitedTrialDecision(answer: string, focus = ""): LimitedTrialDecision | undefined {
  if (typeof answer !== "string" || typeof focus !== "string") return undefined;
  const source = clean(answer);
  const currentFocus = clean(focus);
  if (!safe(source) || disallowedExpansion.test(source) || !meaningfulFocus(currentFocus) || sensitive.test(currentFocus)
    || historical.test(source) || reversal.test(source) || expansionOpposition.test(source)
    || directExpansion.test(source) || expansionOpposition.test(currentFocus)
    || explicitAuthorization.test(currentFocus)) return undefined;

  const found: LimitedTrialDecision[] = [];
  for (const unit of units(source)) {
    const markers = [...unit.matchAll(checkLead)].map(match => match.index ?? -1).filter(index => index >= 0);
    for (const position of markers) {
      const action = recommendationAction(unit.slice(0, position));
      if (!action) continue;
      const marker = unit.slice(position).match(checkLead)?.[0] ?? "";
      const parsed = criterionAndGuard(unit.slice(position + marker.length));
      if (!parsed) continue;
      const guard = parsed.guard || (focusAllowsExpansion(currentFocus) ? "再决定要不要扩大范围" : "");
      if (!parsed.guard && !focusAllowsExpansion(currentFocus)) continue;
      const reply = `${action}，看看${parsed.criterion}${guard ? `，${guard}` : ""}。`;
      if (!safe(reply) || reply.length > 120) continue;
      const humanTrial = /(?:位|人|家|户|用户|客户|参与者|试用者)/u.test(action);
      found.push({
        next: action,
        reason: humanTrial
          ? "先看一小批人用得顺不顺，再决定要不要扩大范围。"
          : "先核对这次小范围试用的结果，再决定要不要扩大范围。",
        reply,
        replyWhy: "小范围结果还没核对完，先别扩大。",
      });
      // “看看” contains the shorter marker “看”; do not parse that second
      // marker inside the criterion as a separate recommendation.
      break;
    }
  }
  return found.length === 1 ? found[0] : undefined;
}

export const limitedTrial = limitedTrialDecision;
