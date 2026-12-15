const MAX_CONTEXT_LENGTH = 80;
const resultLimit = 36;

const visionLine = /^[ \t#*\-]*(?:项目愿景|愿景|项目目标|目标)\s*(?:[：:]|为|是)\s*(.+)$/imu;
const progressLine = /^[ \t#*\-]*(?:当前进度|当前进展)\s*(?:[：:]|为|是)\s*(.+)$/imu;
const roadmapLine = /^[ \t#*\-]*(?:项目路线图|路线图|项目路线)\s*(?:[：:]|为|是)?\s*(.+)$/imu;
const phaseHeading = /^[ \t#*\-]*(?:阶段\s*[一二三四五六七八九十\d]+|第\s*[一二三四五六七八九十\d]+\s*阶段|phase\s*\d+)(?:[.、：: \-]|$)[^\n]*/gimu;
const trial = /(?:试读|复测|验收|实测|测试|检查|核对|验证)/u;
const positiveResult = /(?:已(?:完成|做完|通过|验证|核对|实测|试读|验收|测试)|(?:试读|复测|验收|实测|测试|检查|核对|验证)[^，。；;]{0,16}(?:通过|成功|完成|正常|无异常)|(?:通过|成功|完成|正常)(?:了)?(?:试读|复测|验收|实测|测试|检查|核对|验证))/u;
const negativeResult = /(?:仍(?:没|未|无)|(?:都?\s*)?(?:没|没有|未|尚未|还没)\s*(?:测|测试|实测|试读|验收|核对|验证|完成|结果|记录|摘要|给出|生成)|(?:没|没有|未|尚未|还没|无法|不能)[^，。；;]{0,16}(?:拿到|给出|生成|得到|通过|完成|结果|记录|摘要|回复|答复|结论|验收|测试|实测)|(?:失败|无结果|无记录|缺少|缺乏))/u;
const observedResult = /(?:试读|复测|验收|实测|测试|检查|核对|验证)[^，。；;]{0,20}(?:发现|出现|漏|卡|报错|错误|异常|不顺|不通|不清楚)/u;
const resolvedStatus = /(?:已|已经)(?:修好|恢复|解决|完成|通过|生成|拿到|正常)|(?:修好|恢复|解决|正常)/u;
const futureOrInstruction = /(?:下一步|接下来|后续|待办|todo|计划|准备|建议|推荐|应该|需要|请|等待|等候|发布|上线|部署|提交|交付|替换|采用|直接用|执行|运行|打算|将要|将)/iu;
const historical = /(?:旧版本|旧版|历史|之前|此前|上次|过去|曾经|引用|示例|例如)/u;
const emptyValue = /^(?:待定|未定|暂无|没有|无|待补|待确认)$/u;
const pendingIntent = /(?:还没看到(?:答复|结果)|尚未(?:答复|有结果)|未(?:收到|得到)答复)/u;
const generatedIntent = /^你上次(问|说)\s*[：:]([\s\S]*?)（我还没看到(?:答复|结果)）$/u;

function clean(value: string) {
  return value.replace(/\r\n?/gu, "\n").trim();
}

function valueOf(match: RegExpMatchArray | null) {
  const value = match?.[1]?.replace(/\s+/gu, " ").trim() ?? "";
  return value && !emptyValue.test(value) ? value : "";
}

function hasFormalStages(plan: string) {
  const route = plan.match(roadmapLine)?.[1] ?? "";
  const routeStages = route.split(/(?:→|->|=>|[，,、])/u).map(item => item.trim()).filter(Boolean);
  if (routeStages.length >= 2) return true;
  const headings = [...plan.matchAll(phaseHeading)];
  return headings.length >= 2;
}

function shortExistingResult(current: string) {
  const sentences = current.split(/[。！？!?]+/u)
    .map(sentence => sentence.replace(/^[-*#\s]+/u, "").replace(/\s+/gu, " ").trim())
    .filter(Boolean);
  const candidates = sentences.map((value, index) => {
    if (value.length > resultLimit || historical.test(value)
      || futureOrInstruction.test(value) || !trial.test(value)) return undefined;
    const positive = positiveResult.test(value);
    const negative = negativeResult.test(value);
    const observation = observedResult.test(value);
    if (!positive && !negative && !observation) return undefined;
    // Keep semicolon/comma clauses together. If one current-progress sentence
    // contains a pass and an unresolved result, neither half is safe to
    // present as the project's background. A later repair in the same line
    // likewise supersedes a failure instead of leaving it as stale context.
    if (negative) {
      if ((positive || observation) && /[；;，,]/u.test(value)) return undefined;
      if (resolvedStatus.test(value)) return undefined;
      // Negative predicates win over a permissive “通过” substring match in
      // phrases such as “复测未通过” or “实测失败”.
      return { value, index, positive: false, negative: true, observation: false };
    }
    if (positive) return { value, index, positive: true, negative: false, observation: false };
    return { value, index, positive: false, negative: false, observation: true };
  }).filter((candidate): candidate is { value: string; index: number; positive: boolean; negative: boolean; observation: boolean } => Boolean(candidate));
  if (!candidates.length) return "";
  const latestNegative = candidates.findLast(candidate => candidate.negative);
  if (latestNegative) {
    // A later completed/positive sentence supersedes an earlier failure. A
    // positive and negative in one unsplit sentence is also deliberately not
    // reduced to the positive half (semicolons and commas stay intact).
    if (candidates.some(candidate => (candidate.positive || candidate.observation)
      && candidate.index > latestNegative.index)
      || sentences.some((sentence, index) => index > latestNegative.index && resolvedStatus.test(sentence))) return "";
    return latestNegative.value;
  }
  return candidates.at(-1)!.value;
}

function compactIntent(intent: string) {
  const match = intent.match(generatedIntent);
  if (!match?.[1] || match[2] === undefined) return;
  const body = match[2].trim();
  if (!body) return;
  const question = match[1] === "问";
  const punctuation = /[。！？!?]$/u.test(body) ? "" : question ? "？" : "。";
  return `你${question ? "问" : "说"}：${body}${punctuation}`;
}

/**
 * Add one bounded project-record fact beside an unanswered current intent.
 * The record is deliberately stricter than a normal project summary: it must
 * come from a formal roadmap with an explicit goal, named stages, current-progress
 * label, and a short completed trial/check result.
 */
export function pendingProjectContext(plan: string, intentProgress: string): string {
  const intent = intentProgress;
  if (!intent || !pendingIntent.test(intent)) return intent;
  const text = clean(plan);
  if (!text || !valueOf(text.match(visionLine)) || !hasFormalStages(text)) return intent;
  const current = valueOf(text.match(progressLine));
  if (!current) return intent;
  const result = shortExistingResult(current);
  if (!result) return intent;
  const base = compactIntent(intent);
  if (!base) return intent;
  const addition = `项目记录：${result}`;
  const separator = /[。！？!?]$/u.test(base) ? "" : "。";
  return base.length + separator.length + addition.length <= MAX_CONTEXT_LENGTH
    ? `${base}${separator}${addition}` : intent;
}
