/**
 * Recover a short, explicitly attributed fact from the latest user turn.
 *
 * This is deliberately narrower than intent extraction. A user may report an
 * observed result and then ask what to do; when the assistant's final answer
 * contains only a proposal, the report is still useful as a reason for that
 * proposal. The return value is display-only and must never authorize work.
 */

const wrapper = /(?:Files mentioned by the user:|Image attachment:|response_item|tool_call|function_call|tool_result|<\/?(?:tool|function|environment|system|message|result)\b)/iu;
const sensitive = /(?:password|passwd|secret|token|bearer|api[\s_-]*key|私钥|密钥|口令|密码|访问令牌|身份证(?:号|号码)?|银行卡(?:号|号码)?|手机号|电话号码|邮箱(?:地址)?|电子邮件|住址|家庭住址|真实姓名|https?:\/\/|www\.|\bsk-[a-z0-9_-]{8,}\b)/iu;
// A permission noun such as “链接权限” is useful evidence, but values that
// follow a credential-like key must never be copied into a local brief.
const sensitiveValue = /(?:authorization|cookie|set-cookie|api[\s_-]*key|access[\s_-]*token|bearer|token|secret|password|passwd|私钥|密钥|口令|密码|访问令牌)\s*[:=]\s*\S|(?:^|[\s,，;；])ssh-(?:rsa|ed25519|ecdsa)\s+\S|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----/iu;
const packaged = /^\s*(?:>|```|[“"'‘’「『《〈【\[])/u;
const quotedLead = /^(?:引用|原文|原话|引述|用户说|他说|她说|对方说)\s*[：:]/u;
const questionLead = /^(?:是否|能否|能不能|要不要|为什么|怎么(?:做|办)?|如何|哪(?:个|些)|什么|谁|几|请问|你觉得|下周|下个月|以后|将来|如果|若|一旦|只要|除非|完成后|达到(?:标准|终点)后)/u;
const commandLead = /^(?:请|帮我|麻烦|建议|推荐|先|不要|别|暂停|停止|等待|等候|需要|希望|想要|我们要|我要|下一步|接下来|直接|马上|立即|执行|运行|打开|修改|删除|发布|部署|写入|保存|发送|提交|复核|记录|整理|选择|采用)/u;
const historicalLead = /^(?:上次|之前|此前|先前|历史|过去|曾经|昨天|原来|当时|旧建议|回顾|示例|例如|比如|假设)/u;
const hypotheticalLead = /^(?:如果|若|一旦|只要|除非|将来|以后|未来|计划|准备|预期|目标|理想|完成后|达到(?:标准|终点)后)/u;
const secondPersonCommand = /^(?:你|您|负责人)\s*(?:不要|别|请|应该|必须|需要|可以|先)/u;
const secondPersonLead = /^(?:你|您|负责人)/u;
const uncertainState = /(?:可能|也许|大概|或许|应该|似乎|看起来|看上去|估计|猜测|推测|假设|假定|不确定|没准|据说|听说)/u;
const commandClause = /(?:^|[，,；;])\s*(?:请|帮我|麻烦|建议|推荐|先|不要|别|直接|马上|立即)?\s*(?:执行|运行|打开(?:终端|链接)?|修改|删除|发布|部署|写入|保存|发送|提交|安装|升级|重启)(?=\s|$|[A-Za-z0-9_./:-])/u;

// These are state/result markers, not project vocabulary. The final “了” and
// passive “被” branches retain ordinary observations such as “链接转发后
// 仍能打开” and “日期被改掉”, while the concrete-text guard below rejects
// bare status labels.
const observedState = /(?:已经|已(?:经)?|正在|尚未|还没|仍然|依然|依旧|仍|还(?:能|可以|可)|有时|出现|发现|发生|被|漏掉|漏了|少了|丢失|丢了|不见|消失|失败|成功|通过|阻塞|问题|风险|原因|未|没(?:有)?|没有|不能|无法|不支持|完成|交付|收到|恢复|改掉|变了|打开了|看到了|看见了|[了過过着])/u;
const questionWord = /(?:是否|能否|能不能|要不要|为什么|怎么|如何|哪(?:个|些)|什么|谁|几)/u;
const genericOnly = /^(?:结果|结论|状态|进度|问题|事情|情况|完成|通过|失败|风险|原因|已完成|尚未完成|正在推进|等待|暂停|停止)$/u;

function normalize(value: string) {
  return value.replace(/\r\n?/gu, " ").replace(/\s+/gu, " ").trim();
}

function splitClauses(value: string) {
  // Keep a report and its attached qualification together unless a following
  // clause clearly starts a question/command. This preserves “X 发生了；
  // 原因还没查清” as one evidence card without copying a later request.
  return normalize(value).split(/(?<=[。！？!?；;])|[,，](?=(?:后来|随后|之后|最终|但是|不过|实际|确认|下周|下个月|以后|将来|现在|目前|要不要|是否|能否|能不能|请|帮我|建议|推荐|先|下一步|接下来|只讨论|仅讨论|执行|运行|打开|修改|删除|发布|部署|写入|保存|发送|提交|安装|升级|重启|复核|检查|核对|验证|确认|测试|继续|扩大|增加|添加|加))/u)
    .map(part => part.replace(/^[，,；;。！？!?\s]+/gu, "").trim())
    .filter(Boolean);
}

function concrete(text: string) {
  const rest = text
    .replace(/(?:已经|已(?:经)?|正在|尚未|还没|仍然|依然|依旧|仍|还(?:能|可以|可)|有时|出现|发现|发生|被|漏掉|漏了|少了|丢失|丢了|不见|消失|失败|成功|通过|阻塞|问题|风险|原因|未|没(?:有)?|没有|不能|无法|不支持|完成|交付|收到|恢复|改掉|变了|打开了|看到了|看见了|[了過过着])/gu, "")
    .replace(/[\d%。，,、；;：:。！？!?|/\\\s]/gu, "")
    .trim();
  return rest.length >= 2 && !genericOnly.test(rest);
}

function factualClause(raw: string, allowBareStatus = false) {
  const text = normalize(raw);
  if (!text || wrapper.test(text) || sensitive.test(text)
    || (text.length < 4 && !(allowBareStatus && genericOnly.test(text)))
    || /[？?]$/u.test(text) || questionLead.test(text) || historicalLead.test(text)
    || hypotheticalLead.test(text) || commandLead.test(text) || secondPersonCommand.test(text)
    || secondPersonLead.test(text) || uncertainState.test(text)) return "";
  // A bare state is not evidence by itself. Keep it only when the same user
  // turn immediately supplies a later reversal/update, so “已完成，后来又
  // 失败” remains a faithful account rather than a guessed completion.
  if (genericOnly.test(text)) return allowBareStatus ? text : "";
  // “检查是否通过” and similar checks are requests, not observed results.
  if (/^(?:测试|检查|核对|验证|确认|判断|看看|查看)\S{0,16}/u.test(text) && questionWord.test(text)) return "";
  if (!observedState.test(text) || !concrete(text)) return "";
  return text.replace(/[。！？!?；;]+$/u, "");
}

function compact(text: string, limit = 72) {
  if (text.length <= limit) return text;
  const clauses = text.split(/[，,；;]/u).map(part => part.trim()).filter(Boolean);
  const important = clauses.filter(part => /(?:尚未|还没|仍|依然|依旧|不能|无法|没有|没(?:有)?|风险|问题|原因|被|漏|少|丢|消失|改掉)/u.test(part));
  const wanted = [...new Set([clauses[0], ...important])].filter(Boolean).join("，");
  if (wanted.length <= limit) return wanted;
  // Never cut a negative or a recovery clause in half. If one complete clause
  // fits, keep the most decision-relevant one; otherwise leave this candidate
  // out and let the caller choose another complete fact.
  return [...clauses].reverse().find(part => part.length <= limit) ?? "";
}

/** Return one attributed, bounded fact or an empty string. */
export function userEvidenceFact(focus: string) {
  if (typeof focus !== "string" || !focus.trim()) return "";
  if (packaged.test(focus) || quotedLead.test(focus) || /(?:^|\n)\s*```/u.test(focus)) return "";
  // A command or credential can be attached to an otherwise factual clause;
  // reject the whole user turn so the safe-looking prefix cannot launder it
  // into the brief (for example “已完成，执行 bun test” or “cookie=…”).
  if (sensitiveValue.test(focus) || commandClause.test(focus)) return "";
  const clauses = splitClauses(focus);
  const hasLaterUpdate = clauses.some((clause, index) => index > 0
    && /(?:后来|随后|之后|最终|但是|不过|实际|又)/u.test(clause));
  const facts = clauses.map((clause, index) => factualClause(clause,
    hasLaterUpdate && index < clauses.length - 1)).filter(Boolean);
  if (!facts.length) return "";
  // Keep complete facts in their original order. If the report is too long,
  // prefer the latest explicit recovery/update, then the latest unresolved
  // condition; never let an early result hide a later correction.
  const complete = facts.map(item => compact(item)).filter(Boolean);
  if (!complete.length) return "";
  const joined = complete.join("；");
  if (joined.length <= 108) return joined.replace(/[。！？!?]+$/u, "") + "。";
  const latestUpdate = [...complete].reverse().find(item => /(?:后来|之后|复测|复核|补验|补测|复验|重测|恢复|修复|已(?:经)?|通过|成功)/u.test(item));
  const latestGap = [...complete].reverse().find(item => /(?:尚未|还没|仍|不能|无法|没有|没(?:有)?|风险|问题|原因|被|漏|少|丢|消失|改掉)/u.test(item));
  const selected = latestUpdate || latestGap || complete.at(-1);
  return selected ? selected.replace(/[。！？!?]+$/u, "") + "。" : "";
}

