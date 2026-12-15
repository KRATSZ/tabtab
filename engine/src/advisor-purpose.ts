const purposePrefix = "对话里的目标：";
// Leave room for the provenance label in the large-text vision line.
const maxPurposeLength = 52;

// These markers are deliberately narrower than a generic “目标是” search. A
// normal request such as “先修复导出” must not become the project's purpose.
// Consume the separator after 是/为 as part of the marker. Otherwise a
// natural “初衷是：……” leaves the full-width colon in the captured value
// and the provenance label becomes “对话里的目标：：……”.
const purposeMarker = "(?:(?:是|为)\\s*[：:]?|[：:])";
const explicitPurpose = new RegExp(`(?:本|这个|该)项目\\s*(?:的\\s*)?(?:目标|初衷|愿景)\\s*${purposeMarker}\\s*([^\\n。！？!?；;]+)`, "giu");
const projectPurpose = new RegExp(`(?<!另一个)(?<!其他)(?<!别的)(?<!某个)项目\\s*(?:目标|初衷|愿景)\\s*${purposeMarker}\\s*([^\\n。！？!?；;]+)`, "giu");
const goalHeading = /^\s*#{0,6}\s*\/goal\b(?:\s*[-—:：]?\s*(.*))?$/iu;
const goalValue = /^\s*(?:核心目标|项目目标|目标)\s*[：:]\s*(.+)$/iu;
const goalSectionHeading = /^(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|\|)|^[^。！？!?；;:：]{1,16}[：:][^。！？!?；;]{0,64}[。！？!?；;]?$/u;

const unsafeTurn = /(?:^|\n)\s*(?:>|```|["“「『]|(?:引用|引述|示例|范例|模板)\s*(?:如|为|是|[：:]|["“「『]|$)|(?:template|example)\s*(?:is|:|$))/iu;
const injectedTurn = /(?:<\/?(?:environment_context|system|tool|function|message|result|instructions)\b|AGENTS\.md instructions|<INSTRUCTIONS>)/iu;
const roleTurn = /(?:^|\n)\s*(?:assistant|助手)\s*[：:]/iu;
const truncatedTurn = /(?:\[\s*…\s*\]|…|\.{3,}|截断|省略)/u;
const uncertainTurn = /(?:可能|也许|大概|猜(?:测)?|试探|不确定|似乎|暂定|假设|假定|如果|maybe|perhaps|probably|guess|hypothetical)/iu;
const questionTurn = /(?:是什么|怎么(?:写|定)|能否|是否|要不要|哪一个|哪个|为什么|如何|吗|呢|吧)[？?]?$/u;
const requestTurn = /^(?:请|帮我|能否|能不能|可以(?:帮我)?|告诉我|写出|生成|猜|推断|总结|提炼|试试|测试)/u;
const changedPurpose = /(?:项目|目标|愿景|初衷)\s*(?:改(?:成|为)|换(?:成|为)|调整(?:为)?|变为|不再|取消|放弃|叫停|暂停|停止)|(?:改(?:成|为)|换(?:成|为)|调整(?:为)?|不再(?:做)?|不要(?:再)?(?:做|继续)|不做|取消|放弃|叫停|暂停|停止)(?:这个|该|本)?项目/u;
const changedMind = /(?:我|我们)\s*(?:改主意|改变主意|改变想法|换个?想法|换一种想法|重新来(?:过)?|不这么做|不做了|放弃了|改口)/u;
const negatedPurpose = /(?:不是|并非|没有(?:明确)?|不再|取消|放弃|叫停|暂停|停止|不要|不做|无需|未明确)/u;
const sensitiveValue = /(?:\[REDACTED\]|-----BEGIN|(?:api[_ -]?key|token|secret|password|密码|口令|密钥|令牌)\s*[=:：]\s*\S+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|\b1[3-9]\d{9}\b|\b(?:sk|rk)-[A-Za-z0-9_-]{12,}\b)/iu;
const openingIntentShape = /^(?:我想|我希望|我打算|我准备|我需要)\s*([^，,。！？!?；;\n]{4,96})\s*[，,]\s*(?:重点是|为的是|目的是|主要是|希望是)\s*([^。！？!?；;\n]{4,96})[。！？!?]?$/u;
const openingIntentAction = /^(?:修复|修改|改|检查|确认|核对|测试|运行|写|生成|整理|看看|试试|做个?小?修|加|删|清理|安装|发布|部署|提交|先|再|请|帮|直接|马上|立即)/u;
const openingIntentMotivation = /^(?:让|帮助|为了?|减少|避免|提升|改善|解决|支持|提供|确保|保证|少|不|别|更|能|能够|方便|便于|让人|使|节省)/u;
const openingIntentInstruction = /^(?:请|帮我|给我|输出|生成|执行|运行|检查|确认|核对|写|删除|发送|提交|打开|调用|让(?:你|助手|系统).{0,12}(?:生成|执行|输出|检查|发送|写|删除|调用))/u;

function cleanCandidate(value: string) {
  return value.trim()
    .replace(/^(?:核心目标|项目目标|目标)\s*[：:]\s*/iu, "")
    .replace(/^[「『“"']|[」』”"']$/gu, "")
    // Markdown uses a trailing backslash as a hard line break. It is not
    // part of the project's purpose.
    .replace(/\\\s*$/u, "")
    .replace(/[。！？!?；;]+$/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function candidateSafe(value: string) {
  const candidate = cleanCandidate(value);
  if (!candidate || [...candidate].length < 3 || [...candidate].length > maxPurposeLength) return "";
  if (truncatedTurn.test(candidate) || uncertainTurn.test(candidate) || negatedPurpose.test(candidate)
    || questionTurn.test(candidate) || sensitiveValue.test(candidate)) return "";
  // A dangling connective is the common shape of a byte-truncated sentence.
  if (/[的为是和与及或但因为所以在对从把将]$/u.test(candidate)) return "";
  return candidate;
}

function stripUserRole(turn: string) {
  const raw = turn.trim().replace(/\r\n?/gu, "\n");
  if (/^user\s*[：:]/iu.test(raw)) return raw.replace(/^user\s*[：:]\s*/iu, "");
  return raw;
}

function candidatesFromTurn(turn: string) {
  const values: string[] = [];
  for (const match of turn.matchAll(explicitPurpose)) values.push(match[1]);
  for (const match of turn.matchAll(projectPurpose)) values.push(match[1]);

  const lines = turn.split("\n").map(line => line.replace(/\\\s*$/u, "").trim());
  for (let index = 0; index < lines.length; index++) {
    const heading = lines[index].match(goalHeading);
    if (!heading) continue;
    const inline = heading[1]?.trim();
    const inlineValue = inline?.match(goalValue)?.[1];
    if (inlineValue) values.push(inlineValue);
    const following = lines.slice(index + 1, index + 5);
    const core = following.find(line => /^\s*核心目标\s*[：:]/iu.test(line));
    const labeled = core ?? following.find(line => goalValue.test(line));
    const value = labeled?.match(goalValue)?.[1];
    if (value) {
      values.push(value);
    } else if (labeled && /^\s*(?:核心目标|项目目标|目标)\s*[：:]\s*$/iu.test(labeled)) {
      // A markdown-wrapped /goal may put its value on the next non-empty
      // line. Read only that immediate continuation, keeping the block
      // bounded so unrelated prose cannot become the project's purpose.
      const labelIndex = lines.indexOf(labeled, index + 1);
      const continuation = lines.slice(labelIndex + 1, index + 5).find(line => line);
      if (continuation && !goalSectionHeading.test(continuation)) values.push(continuation);
    }
  }
  return values.map(candidateSafe).filter(Boolean);
}

function purposeMentioned(turn: string) {
  return /(?:(?:本|这个|该)项目\s*(?:的\s*)?|(?<!另一个)(?<!其他)(?<!别的)(?<!某个)项目\s*)(?:目标|初衷|愿景)/iu.test(turn)
    || /(?:^|\n)\s*#{0,6}\s*\/goal\b/iu.test(turn);
}

function unsafePreamble(turn: string) {
  const explicit = turn.search(/(?:(?:本|这个|该)项目\s*(?:的\s*)?|(?<!另一个)(?<!其他)(?<!别的)(?<!某个)项目\s*)(?:目标|初衷|愿景)/iu);
  const goal = turn.search(/(?:^|\n)\s*#{0,6}\s*\/goal\b/iu);
  const index = explicit >= 0 && goal >= 0 ? Math.min(explicit, goal) : Math.max(explicit, goal);
  if (index < 0) return false;
  const prefix = turn.slice(0, index);
  return uncertainTurn.test(prefix)
    || (requestTurn.test(prefix.trim()) && /(?:写|生成|猜|推断|总结|提炼|试探|测试)/u.test(prefix));
}

function samePurpose(left: string, right: string) {
  return left.normalize("NFKC").replace(/[\s。！？!?；;，,：:「」『』“”"']/gu, "")
    === right.normalize("NFKC").replace(/[\s。！？!?；;，,：:「」『』“”"']/gu, "");
}

/**
 * Extract a clearly stated purpose from user-authored Codex turns only.
 * The caller is responsible for proving the turns belong to the active,
 * exact Codex thread and that no draft is present.
 */
export function conversationPurpose(userTurns?: readonly string[]) {
  if (!userTurns?.length) return "";
  const candidates: string[] = [];
  let invalidated = false;
  for (const input of userTurns) {
    if (typeof input !== "string") continue;
    const turn = stripUserRole(input);
    if (!turn || roleTurn.test(turn) || unsafeTurn.test(turn) || injectedTurn.test(turn)) continue;
    if (truncatedTurn.test(turn) || /[？?]\s*$/u.test(turn)) continue;
    if (changedPurpose.test(turn)) invalidated = true;
    // A request/template may contain the marker as text to be generated or
    // guessed. Independent goal statements later in the same turn remain
    // eligible, so constraints such as “不要覆盖草稿” do not erase them.
    if (requestTurn.test(turn) && /(?:写|生成|猜|推断|总结|提炼|试探|测试)/u.test(turn)) continue;
    if (unsafePreamble(turn)) continue;
    const found = candidatesFromTurn(turn);
    if (purposeMentioned(turn) && !found.length) invalidated = true;
    candidates.push(...found);
  }
  if (invalidated || !candidates.length) return "";
  const first = candidates[0];
  if (candidates.some(candidate => !samePurpose(candidate, first))) return "";
  return purposePrefix + first;
}

/**
 * Keep one temporary, human-authored opening intention when no explicit
 * project purpose exists. This is deliberately stricter than
 * conversationPurpose because the caller may show it as the project's first
 * screen without saving it as project memory.
 */
export function conversationOpeningIntent(userTurns?: readonly string[]) {
  if (!userTurns?.length) return "";
  const turns = userTurns
    .filter((input): input is string => typeof input === "string")
    .map(stripUserRole)
    .filter(Boolean);
  const first = turns[0] ?? "";
  if (!first || turns.some(turn => purposeMentioned(turn) || changedPurpose.test(turn) || changedMind.test(turn))) return "";
  if (roleTurn.test(first) || unsafeTurn.test(first) || injectedTurn.test(first)
    || truncatedTurn.test(first) || uncertainTurn.test(first) || sensitiveValue.test(first)
    || /[？?]\s*$/u.test(first) || /[\n]/u.test(first)) return "";
  const match = first.match(openingIntentShape);
  if (!match || openingIntentAction.test(match[1].trim())
    || !openingIntentMotivation.test(match[2].trim()) || openingIntentInstruction.test(match[2].trim())) return "";
  const candidate = cleanCandidate(first).replace(/\\\s*$/u, "");
  if (!candidate || [...candidate].length > maxPurposeLength) return "";
  return candidate;
}

// A README's first prose line is useful only when it reads like a human-facing
// purpose. Configuration, indexing, skill and tool descriptions are mechanics,
// not the reason the project exists; returning an empty string is safer than
// presenting one of those as the project's purpose.
const purposeIntroLead = /^(?:(?:(?:本|这个|该)项目)\s*)?(?:旨在|目标是|让|帮助|面向|为|用于|解决|减少|避免|提升|改善|支持|提供)/u;
const mechanismIntro = /^(?:(?:日常)?技能|工具|配置|安装|索引|用法|使用|运行|开发|构建|测试|命令|依赖|目录|文件|脚本|模块|插件|接口|API)(?:\s|[：:，,]|从|由|是|说明|加载|配置|列表|$)/iu;
const mechanismFlow = /(?:从|通过|读取|加载|索引|扫描|引用|依赖|配置|安装).{0,20}(?:技能|工具|配置|文件|目录|模块|插件|命令|脚本|数据)/iu;

function firstSentence(value: string) {
  return value.match(/^.*?(?:[。！？!?]|$)/u)?.[0]?.trim() ?? "";
}

/**
 * Keep only a short, human-facing README introduction as an unconfirmed
 * project-purpose hint. Explicit labels and confirmed memory are ranked by
 * the advisor; this helper is deliberately conservative for the unlabeled
 * first-line fallback.
 */
export function projectPurposeIntro(readme?: string) {
  if (!readme?.trim()) return "";
  let sawBody = false;
  for (const raw of readme.replace(/\r\n?/gu, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) {
      if (sawBody) break;
      continue;
    }
    if (/^#{1,6}\s*/u.test(line) || /^[-*_]{3,}$/u.test(line) || /^```/u.test(line)) continue;
    const candidate = line.replace(/^>\s*/u, "").replace(/\*\*/gu, "").trim();
    if (!candidate || /^[-*+]\s|^\|/u.test(candidate)) return "";
    sawBody = true;
    if (mechanismIntro.test(candidate) || mechanismFlow.test(candidate) || !purposeIntroLead.test(candidate)) return "";
    return firstSentence(candidate).slice(0, 120);
  }
  return "";
}

export const conversationPurposeLabel = purposePrefix;
