const MAX_LENGTH = 42;

const bold = /(?:\*\*([^*\n]{1,120})\*\*|__([^_\n]{1,120})__)/gu;
const wrapper = /(?:Files mentioned by the user:|Image attachment:|response_item|tool_call|function_call|tool_result|phase\s*[=:]|role\s*[=:]|<\/?(?:tool|function|environment|system|message|result)\b)/iu;
const sensitive = /(?:密码|口令|凭据|密钥|令牌|token|secret|credential|authorization|bearer|api[_ -]?key)/iu;
const history = /(?:上次|之前|此前|历史|过去|曾经|引用|引述|示例|例如|假设|如果|若|据说|听说|讨论过)/u;
const decision = /(?:更推荐|优先(?:考虑|选择)?|最值得(?:尝试|考虑)?|更适合|更稳妥|更合理|倾向(?:于)?|选(?:择)?|采用|保留|放弃|不建议|不推荐|反对|主张|应该|应当|不应|不该|值得|先不|暂不|不选|无法选|不能选)/u;
const riskVerb = /(?:发布|部署|上线|安装|删除|清理|修改|写入|提交|发送|执行|运行|购买|付款|迁移|回滚|覆盖|替换|改代码|保存)/u;
const negatedRisk = /(?:不建议|不推荐|不应|不该|不能|不可|无法|反对|先不|暂不|不要)\s*(?:发布|部署|上线|安装|删除|清理|修改|写入|提交|发送|执行|运行|购买|付款|迁移|回滚|覆盖|替换|改代码|保存)/u;
const explanation = /(?:因为|由于|理由|依据|优点|缺点|条件|限制|取舍|保留|重做|减少|避免|成本|风险|兼容|性能|体验|结果|问题|差异|适合|稳定|基础|交互|不建议|不推荐|先不|暂不|不能|不应|约束|禁止)/u;
const finalReversal = /(?:不过|但是|然而|后来|最终)[^。！？!?]{0,24}(?:改成|改为|改选|转为|转向|不再|选|采用|推荐|优先|倾向|更适合|更稳妥|更合理|决定)|(?:改成|改为|改选|转为|转向)\s*[\p{Script=Han}A-Za-z0-9]/u;

function clean(value: string) {
  return value.replace(/\r\n?/gu, "\n").trim();
}

function openingWindow(answer: string) {
  const text = clean(answer);
  if (!text) return "";
  // Keep the original prefix through the end of paragraph two. Do not walk
  // past a short title/lead-in: its history/example context is itself a guard.
  const boundaries = [...text.matchAll(/\n\s*\n/gu)];
  const end = boundaries[1]?.index ?? text.length;
  return text.slice(0, end).trimEnd();
}

function plain(value: string) {
  return value.replace(/(?:\*\*|__)/gu, "").replace(/\s+/gu, " ").trim();
}

function unsafe(value: string) {
  if (!value || wrapper.test(value) || sensitive.test(value) || riskVerb.test(value) && !negatedRisk.test(value)) return true;
  if (/^\s*>/mu.test(value) || /(?:```|`[^`]+`)/u.test(value)) return true;
  return false;
}

function multiChoice(value: string) {
  return /(?:选(?:择)?|采用|推荐|优先|倾向|放弃|保留).{0,24}(?:和|与|或|以及|、)/u.test(value);
}

function sequenceOnly(value: string) {
  return /^(?:选(?:择)?|采用)?\s*第[一二三四五六七八九十\d]+(?:条|项|个)[。！？!?]?$/u.test(value);
}

function hasObject(value: string) {
  const object = value
    .replace(/^(?:我(?:的)?(?:判断|看法)|判断|看法|结论)\s*[：:]?\s*/u, "")
    .replace(/^(?:更推荐|优先(?:考虑|选择)?|最值得(?:尝试|考虑)?|更适合|更稳妥|更合理|倾向(?:于)?|选(?:择)?|采用|保留|放弃|不建议|不推荐|反对|主张|应该|应当|不应|不该|值得|先不|暂不|不选|无法选|不能选)\s*(?:是|为|：)?\s*/u, "")
    .replace(/[。！？!?，,：:；;]+$/gu, "").trim();
  const oneCharacterObject = object.length === 1 && /^[\p{Script=Han}A-Za-z0-9]$/u.test(object);
  return (object.length >= 2 || oneCharacterObject) && !/^(?:这个|那个|它|方案|选项|更好|更合适)$/u.test(object);
}

function adjacentExplanation(window: string, start: number, end: number) {
  const after = window.slice(end).replace(/^[\s，,：:、-]+/u, "").split(/[。！？!?]/u)[0]?.trim() ?? "";
  if (after && explanation.test(after) && !unsafe(after) && !multiChoice(after)) return after;
  const before = window.slice(0, start).split(/[。！？!?]/u).at(-1)?.trim() ?? "";
  if (before && explanation.test(before) && !unsafe(before) && !multiChoice(before)) return before;
  return "";
}

function reversed(answer: string, candidate: string, end: number) {
  const tail = answer.slice(end);
  if (finalReversal.test(tail)) return true;
  const ordinal = candidate.match(/第([一二三四五六七八九十\d]+)(?:条|项|个)/u)?.[1];
  if (!ordinal) return false;
  for (const sentence of tail.split(/[。！？!?\n]/u)) {
    const other = sentence.match(/第([一二三四五六七八九十\d]+)(?:条|项|个)/u)?.[1];
    if (other && other !== ordinal && /(?:选|采用|推荐|优先|改|转|最终|决定)/u.test(sentence)) return true;
  }
  return false;
}

/**
 * Keep only an explicit, bold decision claim from the answer opening. This is
 * a display memory, never an action: the caller must not use it as a command.
 */
export function openingView(answer: string): string {
  const window = openingWindow(answer);
  if (!window || unsafe(window) || history.test(window)) return "";
  bold.lastIndex = 0;
  const matches = [...window.matchAll(bold)];
  const valid: { text: string; start: number; end: number }[] = [];
  for (const match of matches) {
    const text = plain(match[1] ?? match[2] ?? "");
    if (!text || text.length > MAX_LENGTH || history.test(text) || unsafe(text)
      || multiChoice(text) || !decision.test(text) || !hasObject(text)) continue;
    const start = match.index ?? 0;
    const end = start + match[0].length;
    let output = text;
    if (sequenceOnly(text)) {
      const detail = adjacentExplanation(window, start, end);
      if (!detail) continue;
      output = `${text.replace(/[。！？!?]+$/u, "")}，${detail}`;
    }
    if (output.length > MAX_LENGTH || unsafe(output)) continue;
    valid.push({ text: output, start, end });
  }
  if (valid.length !== 1) return "";
  const chosen = valid[0];
  if (reversed(clean(answer), chosen.text, chosen.end)) return "";
  return chosen.text;
}
