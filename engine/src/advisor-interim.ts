const MAX_LENGTH = 80;

const wrapper = /(?:Files mentioned by the user:|Image attachment:|response_item|tool_call|function_call|tool_result|phase\s*[=:]|role\s*[=:]|(?:^|\s)(?:user|assistant|system|developer|tool)\s*[:：]|<\/?(?:tool|function|environment|system|message|result)\b)/iu;
const sensitive = /(?:密码|口令|凭据|密钥|令牌|token|secret|credential|authorization|bearer|api[_ -]?key)/iu;
const pathOrUrl = /(?:https?:\/\/|(?:\/Users\/|\/home\/|~\/)|[A-Za-z]:\\|\b[\w./~-]+\.(?:jsonl?|sqlite|log|env|ts|tsx|js|swift|py|sh)\b)/iu;
const commandOrTool = /(?:`[^`\n]+`|(?:^|\s)(?:git|npm|bun|python|swift|curl|sqlite3|xcodebuild)\b|(?:运行|执行|调用|命令|工具|脚本|路径|目录|终端|stdout|stderr|JSON|RPC))/iu;
const commentaryLead = /^(?:我(?:先|正在|会|来|继续|发现|看到|已经开始|已开始)|先|正在|目前|暂时|还在|已开始)\s*/u;
const trivial = /^(?:我(?:先)?(?:看看|看下|看一下|查查|查一下)|先(?:看看|看下|看一下|查查|查一下)|稍等|马上|我会继续|正在处理|继续处理)[。！？!?，,：:\s]*$/u;
const substantive = /(?:发现|看到|结果|通过|失败|未|还没|尚未|仍|风险|限制|条件|取舍|差异|不同|更[\p{Script=Han}]|只有|缺少|无法|不能|可行|不支持|卡|漏|正常|异常|问题|已(?:完成|验证|核对|测|试读|验收))/u;
const finalClaim = /^(?:结论|最终结论|答案|建议|推荐|决定)\s*[：:]|(?:最终(?:确定|决定)|我(?:的)?建议(?:是)?|我推荐|决定是|答案是|应该(?:选|采用|发布|交付)|可以直接(?:用|使用|发布|交付))/u;
const questionLead = /(?:[？?]|^(?:是否|要不要|能否|可不可以|怎么|为什么|哪个|哪款|何时|什么))/u;

function clean(value: string) {
  return value.replace(/\r\n?/gu, "\n").replace(/[ \t]+/gu, " ").trim();
}

function safeText(value: string) {
  const text = clean(value).replace(/^(?:assistant|助手)\s*[:：]\s*/iu, "");
  if (!text || wrapper.test(text) || sensitive.test(text) || pathOrUrl.test(text) || commandOrTool.test(text)) return "";
  return text;
}

function terms(value: string) {
  const result = new Set<string>();
  for (const token of clean(value).normalize("NFKC").toLowerCase()
    .match(/[\p{Script=Han}]+|[a-z][a-z0-9_.-]*|\d+/giu) ?? []) {
    if (/^[\p{Script=Han}]+$/u.test(token)) {
      if (token.length >= 2) result.add(token);
      for (let index = 0; index + 2 <= token.length; index++) result.add(token.slice(index, index + 2));
    } else if (token.length >= 1) {
      result.add(token);
    }
  }
  return result;
}

function related(candidate: string, focus: string) {
  const focusTerms = terms(focus);
  if (!focusTerms.size) return false;
  return [...terms(candidate)].some(term => focusTerms.has(term));
}

function sentences(value: string) {
  return clean(value).split(/(?<=[。！？!?])|\n/gu).map(part => part.trim()).filter(Boolean);
}

function removeLead(value: string) {
  return value.replace(commentaryLead, "").replace(/[。！？!?]+$/u, "").trim();
}

function isCandidate(value: string, focus: string) {
  const text = safeText(value);
  if (!text || text.length > 62 || trivial.test(text) || finalClaim.test(text)
    || !commentaryLead.test(text) || !related(text, focus) || !substantive.test(text)) return "";
  const body = removeLead(text);
  if (!body || trivial.test(body) || body.length > 62) return "";
  return body;
}

function fallback(focus: string) {
  const safeFocus = safeText(focus);
  if (!safeFocus || safeFocus.length > 54) return "这轮还没看到最终答复。";
  const short = sentences(safeFocus)[0] ?? safeFocus;
  if (!short || short.length > 54 || trivial.test(short)) return "这轮还没看到最终答复。";
  const question = questionLead.test(short);
  const punctuation = /[。！？!?]$/u.test(short) ? "" : question ? "？" : "。";
  const result = `你${question ? "问" : "说"}：${short}${punctuation}还没看到最终答复。`;
  return result.length <= MAX_LENGTH ? result : "这轮还没看到最终答复。";
}

/**
 * Summarize a strict local commentary-phase assistant update. The caller must
 * have already established phase=commentary; this helper only accepts an
 * explicit in-progress lead and a substantive sentence tied to the current
 * user focus. It never claims that the work is still running or complete.
 */
export function interimProgress(assistant: string, focus: string): string {
  const safeFocus = safeText(focus);
  if (!safeFocus) return fallback(focus);
  const parts = sentences(assistant);
  for (let index = parts.length - 1; index >= 0; index--) {
    const body = isCandidate(parts[index], safeFocus);
    if (!body) continue;
    const quoted = /(?:我|我们|咱们)/u.test(body) ? `“${body}”` : body;
    const result = `上次只说到：${quoted}，还没看到最终答复。`;
    if (result.length <= MAX_LENGTH) return result;
  }
  return fallback(safeFocus);
}
