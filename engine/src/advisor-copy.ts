import { basename } from "node:path";
import { compactExcerptForCard } from "./advisor-excerpt";

// Keep identifiers for attribution and editing. Only clean the text shown to readers.
export function readable(input: string) {
  return input
    .replace(/!?(?:\[([^\]\n]+)\])\([^\n)]*\)/gu, "$1")
    .replace(/https?:\/\/[^\s，。；）]+/giu, "相关链接")
    .replace(/<\/?(?:user|assistant|system|developer|tool|message|response_item|function|environment)(?:\s[^>]*)?>/giu, "")
    .replace(/\b(?:response_item|user_message|assistant_message|function_call|tool_call|tool_result|role\s*[=:]\s*(?:user|assistant|system|tool))\b/giu, "")
    .replace(/(?:\.{0,2}\/|~\/|[a-z]:\\|[\w.-]+[\\/])(?:[\w.@+~-]+[\\/])+[\w.@+~-]*/giu, "项目资料")
    .replace(/(?:[\w.-]+\/)*[\w.-]*(?:progress|进度)[\w.-]*\.md\b/giu, "进度记录")
    .replace(/(?:[\w.-]+\/)*(?:roadmap|plan)\.md\b/giu, "路线图")
    .replace(/\breadme(?:\.md)?\b/giu, "项目说明")
    .replace(/(?:[\w.-]+[\\/])*(?:[\w.-]+|[\p{Script=Han}]+)\.(?:md|mdx|rst|txt|html?|css|jsonl?|[cm]?[jt]sx?|tsx?|swift|py|sh|xml|ya?ml|toml|csv|xlsx?|docx?|pptx?|pdf|png|jpe?g|webp|svg|gif|mp4|zip|glb|blend|sqlite|log|env|app|plist|strings|sql|go|rs|java|cpp|h|c)\b/giu, "项目资料")
    .replace(/[`*]+/gu, "").trim();
}

export function titleForProject(repo: string, linked: string) {
  const title = linked.match(/^#\s+(.+?)(?:\s+[·|｜—-]\s+|$)/m)?.[1].trim();
  return title && title.length <= 40 && !/进度|记录|^20\d\d|^progress/i.test(title)
    ? readable(title) : readable(basename(repo)) || "当前项目";
}

export function evidenceCards(evidence: { source: string; excerpt: string }[], primary?: string) {
  return evidence.map(({ source, excerpt }) => {
    const name = source === "Git" ? "近期改动" : source === "README.md" ? "项目说明"
      : source === "progress.md / TODO.md" ? "进度与待办"
      : /(?:roadmap|plan)\.md$/i.test(source) ? "项目路线图"
      : /\.md$/i.test(source) ? "进度记录" : source;
    const lines = excerpt.split("\n").filter(s => s.trim());
    const summary = source === "当前对话"
      ? compactExcerptForCard(excerpt)
      : source === "Git"
        ? (lines[0]?.match(/^[a-f0-9]{7,40} (.+)/i)?.[1] ?? "有尚未提交的改动")
        : lines.filter(s => !/^(?:\||```|---|<|!\[)/.test(s.trim()))
          .map(s => s.replace(/^\s*(?:#+\s+|[-*]\s+)/, "")).slice(0, 6).join("\n");
    return { name, excerpt: readable(summary).slice(0, 460), primary: primary === source };
  }).filter(card => card.excerpt).sort((a,b) => Number(b.primary) - Number(a.primary));
}

// Preserve the scope of a handoff or a verification even when a model writes
// an otherwise plausible instruction that would authorize new work.
const waiting = /^(?:先)?(?:等待|等|待收到|待.+?回传)/;
const verify = /^(?:先)?(?:验证|核对|检查|复核|测试|实测|补测|确认|重试|复现|记录|标记)/;
const control = /(?:只讨论|仅讨论|不执行|不要发布|不发布|暂停|停止|反对|不建议|先别)/;
const implement = /(?:实现|修复|上线|发布|部署|改代码|开发|重写|重构|新增|接入|补齐|写入|保存到|改(?:动|写)?(?:最新|原始|项目)?资料)/;
export function withinScope(candidate: string, task: string, reply: boolean) {
  if (/(?<!帮|给|替|供|让)我(?:们)?(?:会|将|来|再|负责|依据|根据|承诺|保证|安排|亲自|马上|这就|稍后|更新|执行|核对|验收|检查|确认)|(?:暂停|别安排|暂不安排|停止)(?:其他|所有|新)/.test(candidate)) return false;
  if (waiting.test(task)) {
    if (!/(?:等|待|收到|返回|回传|发回|结果出来)/.test(candidate)) return false;
    if (/(?:请|安排|先|去|上|逐项|开始|立即|尽快|让).{0,16}(?:跑|执行|启动|催|跟进|部署|联系|提交|发来|发给|发回|回传)|(?:催促|催收|跟进)/.test(candidate)) return false;
    if (reply && /更新|通过|验收|确认完成/.test(candidate)) return false;
    if (reply && /结果|核对|复核/.test(task) && !/(?:收到|返回|回传|发回|拿到|出来).{0,16}(?:后|再)/.test(candidate)) return false;
  }
  if (control.test(task) && !control.test(candidate)) return false;
  if (verify.test(task)) {
    if (implement.test(candidate) && !implement.test(task)) return false;
    if (reply && /提醒|提示/.test(task) && !/提醒|提示|标记|标注|过时/.test(candidate)) return false;
    if (reply && /切回|切换/.test(task) && !/切|来回/.test(candidate)) return false;
  }
  return true;
}

type GroundedCheckKind = "test" | "measure" | "reproduce";

type GroundedCheckAction = {
  kind: GroundedCheckKind;
  text: string;
  subject: string;
};

const groundedAction = /^(?:请\s*)?(?:先\s*)?(测试|实测|复现)\s*(.+)$/u;
const groundedReverse = /(?:只讨论|仅讨论|不执行|不要\s*(?:测试|实测|复现|核对|验证)|不用\s*(?:测试|实测|复现|核对|验证)|先别|暂停|停止)/u;
const groundedWrapper = /(?:Files mentioned by the user:|Image attachment:|```|<\/?(?:tool|function|environment|system|message|result)\b)/iu;
const groundedExcluded = /^(?:示例|例如|比如|假设|如果|若|一旦|计划|规划|准备|目标|预期|下一步|接下来|后续|待办|草稿|草案|方案|建议|推荐|请|运行|执行|复制|粘贴|打开|发给|使用|等待|等候|授权|权限|密码|口令|凭据|令牌|密钥|token|secret)\s*[：:]?/iu;
const groundedSensitive = /(?:授权|权限|密码|口令|凭据|令牌|密钥|token|secret)/iu;
const groundedNegation = /^(?:不是|并非|不需要|不用|不要|不执行|暂无|尚未|还没|没有|未|无法|不能)(?!误发|覆盖|丢失)/u;
const groundedCriterion = /(?:才算(?:通过|完成|合格|可用)|(?:通过|验收|完成)条件|必须|(?:需要|需|应当|应该)\s*[^。！？!?；;，,]{1,}|(?:保留|保持|不误发|不覆盖|不丢失|可复核|可重现|可编辑|可恢复))/u;
const groundedFailure = /(?:失败|消失|丢失|丢了|不见|不恢复|未恢复|报错|错误|闪退|卡住|卡死|无效|打不开|无法(?:打开|恢复|使用)|不能(?:打开|恢复|使用)|异常)/u;
// A memory/recovery fallback is deliberately narrower than the general
// failure matcher.  Bare “恢复” is not a failure, and a shared word such as
// “切换” must not make an unrelated object look like the current problem.
const groundedMemoryAction = /(?:记忆|会话|对话|上下文|历史)|(?:状态|回答|回复|草稿).*(?:恢复|保留|找回|丢失|消失|不见|切回|切换)/u;
const groundedReturnScene = /(?:切回|切换回|切换[^。！？!?；;，,]{0,12}后|回到|返回|重新打开|重开|再次进入|离开[^。！？!?；;，,]{0,12}(?:再)?回)/u;
const groundedHistoryContent = /(?:上次|之前|历史|回答|回复|草稿|对话|会话|上下文|消息|状态)/u;
const groundedClearFailure = /(?:失败|消失|丢失|丢了|不见|不恢复|未恢复|未找回|恢复失败|恢复不了|无法恢复|不能恢复|报错|错误|闪退|卡住|卡死|无效|打不开|异常)/u;
const groundedMaxLength = 56;
const groundedTermStop = new Set([
  "当前", "这次", "本次", "项目", "对话", "问题", "结果", "状态", "进度", "结论", "事实", "条件", "标准", "通过",
  "完成", "验证", "核对", "测试", "实测", "复现", "记录", "实际", "正式环境", "目标环境", "生产环境", "可复核",
  "可重现", "可编辑", "可恢复", "不误发", "不覆盖", "不丢失", "保留", "保持", "必须", "需要", "应该", "应当",
  "才算", "验收", "通过条件", "验收条件", "上次", "回答", "判断", "资料", "变更", "草稿", "焦点", "表现",
  "失败", "消失", "丢失", "错误", "报错", "异常", "恢复", "无效", "可用",
]);

function groundedClean(value: string) {
  return value.replace(/^上次(?:聊到|说)\s*[：:]\s*/u, "")
    .replace(/\s+/gu, " ").trim();
}

function groundedActionOf(next: string): GroundedCheckAction | undefined {
  const text = readable(next).replace(/[。！？.!?]+$/u, "").trim();
  const match = text.match(groundedAction);
  if (!match?.[1] || !match[2]?.trim()) return undefined;
  const kind = match[1] === "测试" ? "test" : match[1] === "实测" ? "measure" : "reproduce";
  const actionText = match[2].trim();
  const subject = actionText.split(/[，,；;]/u)[0]?.trim() || actionText;
  if (!subject || subject.length > 32 || groundedWrapper.test(text) || groundedExcluded.test(subject) || groundedSensitive.test(subject)
    || /(?:以及|并且|同时|另外|还有|和|与)/u.test(subject)) return undefined;
  return { kind, text: actionText, subject };
}

function groundedTerms(value: string) {
  const terms = new Set<string>();
  for (const match of groundedClean(value).normalize("NFKC").toLowerCase()
    .matchAll(/[\p{Script=Han}]+|[a-z][a-z0-9_-]{2,}/giu)) {
    const token = match[0];
    if (token.length >= 2 && !groundedTermStop.has(token)) terms.add(token);
    if (/^[\p{Script=Han}]+$/u.test(token)) {
      for (let index = 0; index + 2 <= token.length; index++) {
        const pair = token.slice(index, index + 2);
        if (!groundedTermStop.has(pair)) terms.add(pair);
      }
    }
  }
  return terms;
}

function groundedOverlap(left: Set<string>, right: Set<string>) {
  return [...left].some(term => right.has(term));
}

function groundedUnits(progress: string) {
  return groundedClean(progress).split(/[。！？!?；;，,\n]/u)
    .map(text => text.trim()).filter(Boolean);
}

function groundedCriterionUnit(text: string) {
  const clean = text.trim();
  if (!clean || groundedWrapper.test(clean) || groundedExcluded.test(clean) || groundedSensitive.test(clean)
    || groundedNegation.test(clean) || clean.length > groundedMaxLength || !groundedCriterion.test(clean)) return false;
  if (/^(?:必须|需要|需|应当|应该)\s*(?:测试|实测|复现|验证|核对|检查|运行|执行|发布|部署|删除|清空|修改|改动|实现|修复|新增|接入|写入|保存|发送|覆盖|替换|回滚)/u.test(clean)) return false;
  return true;
}

function groundedNamedPrefix(text: string) {
  const marker = text.match(/(?:才算(?:通过|完成|合格|可用)|必须|(?:需要|需|应当|应该)|(?:通过|验收|完成)条件)/u);
  if (!marker || marker.index === undefined) return "";
  return text.slice(0, marker.index).replace(/^(?:通过|验收|完成)条件(?:是|为)?[：:]?/u, "").trim();
}

function groundedRelatedCriterion(unit: string, index: number, units: string[], subjectTerms: Set<string>) {
  if (!groundedCriterionUnit(unit)) return false;
  const namedPrefix = groundedNamedPrefix(unit);
  const prefixTerms = groundedTerms(namedPrefix);
  const differentShortObject = namedPrefix && !groundedOverlap(prefixTerms, subjectTerms)
    && namedPrefix.replace(/[\s，,、]/gu, "").length <= 12;
  if (differentShortObject) return false;
  if (groundedOverlap(groundedTerms(unit), subjectTerms)) return true;
  const adjacent = index > 0 && groundedOverlap(groundedTerms(units[index - 1]), subjectTerms)
    || index + 1 < units.length && groundedOverlap(groundedTerms(units[index + 1]), subjectTerms);
  if (!adjacent) return false;
  // A neighboring clause may omit the subject (“必须保留草稿…”), but an
  // explicitly named different object must not be borrowed as its criterion.
  const leadingCriterion = /^(?:只有|必须|需要|需|应当|应该|通过条件|验收条件)/u.test(unit);
  const hasTerminalCriterion = /才算(?:通过|完成|合格|可用)/u.test(unit);
  return leadingCriterion || hasTerminalCriterion || !prefixTerms.size;
}

function groundedFailureUnit(text: string) {
  const clean = text.trim();
  return Boolean(clean && clean.length <= groundedMaxLength && !groundedWrapper.test(clean) && !groundedExcluded.test(clean)
    && !groundedSensitive.test(clean) && !/^(?:不要|不需要|不用|不是|并非|不执行)/u.test(clean)
    && groundedFailure.test(clean));
}

function groundedMemoryFailureUnit(text: string) {
  const clean = text.trim();
  return groundedFailureUnit(clean) && groundedClearFailure.test(clean) && groundedHistoryContent.test(clean);
}

function groundedFailureLabel(text: string) {
  const original = text.trim();
  const match = original.match(/^失败[：:]\s*(.+)$/u);
  if (!match?.[1]) return original;
  const clean = match[1].trim();
  return /失败\s*$/u.test(clean) ? clean : `${clean}失败`;
}

/**
 * Build a pasteable check only from the strict current fact window. The
 * caller is responsible for choosing that window and the current focus;
 * this helper never consults project notes, peer excerpts, or history.
 */
export function groundedCheck(next: string, progress: string, focus: string) {
  const action = groundedActionOf(next);
  const current = groundedClean(progress);
  const currentFocus = groundedClean(focus);
  if (!action || !current || !currentFocus || groundedWrapper.test(current)
    || groundedReverse.test(currentFocus)) return undefined;
  const units = groundedUnits(current);
  if (!units.length) return undefined;
  const subjectTerms = groundedTerms(action.subject);
  if (!subjectTerms.size && action.kind !== "reproduce") return undefined;

  if (action.kind === "reproduce") {
    // The focus is only a guard against reversing the user's instruction. It
    // is not evidence for the thing being reproduced: facts must come from
    // this turn's progress window.
    const directFailure = units.find(unit => groundedFailureUnit(unit)
      && groundedOverlap(groundedTerms(unit), subjectTerms));
    const clearFailures = units.filter(unit => groundedFailureUnit(unit) && groundedClearFailure.test(unit));
    const memoryFallback = groundedMemoryAction.test(action.subject)
      && groundedReturnScene.test(current)
      && groundedHistoryContent.test(current)
      && clearFailures.length === 1
      && groundedMemoryFailureUnit(clearFailures[0]);
    const failure = directFailure || (memoryFallback ? clearFailures[0] : undefined);
    if (!failure) return undefined;
    return {
      reply: `请先复现「${groundedFailureLabel(failure)}」，看看是哪一步出了问题。`,
      replyWhy: "先复现当前可观察的故障。",
    };
  }

  const criterion = units.find((unit, index) => groundedRelatedCriterion(unit, index, units, subjectTerms));
  if (!criterion) return undefined;
  const prefix = action.kind === "test" ? `只测一下${action.text}` : `请实测${action.text}`;
  return {
    reply: `${prefix}，按“${criterion}”记录结果。`,
    replyWhy: "按当前条件核实这一项。",
  };
}

export function localReply(next: string, progress: string, known: boolean) {
  const task = readable(next).replace(/[。！？.!?]+$/, "").replace(/^建议(?=用|先|核对|验证|检查|确认)/, "");
  if (task && (/(?:值不值得|(?:^|(?:下一步|接下来|请问|你觉得)\s*)(?:是否|要不要|能否|能不能|可不可以|为什么|怎么|如何|哪(?:个|些)|什么|谁|几))/u.test(task)
    || /^(?:下一步|接下来|建议|计划|结论|目标|状态|结果)\s*[：:]?$/u.test(task)
    || !/(?:只讨论|不执行|不要|暂停|停止|等待|等|核对|验证|检查|复核|试读|查看|测试|实测|补测|确认|恢复|继续|回退|回滚|撤回|退回|重试|复现|记录|标记|发布|部署|修复|实现|修改|解决|整理|查清|查明|统计|取消|保留)/u.test(task))) {
    return { reply: "", replyWhy: "还没有明确可执行动作。" };
  }
  const wait = task.match(/^(?:先)?(?:等待|等)(.+?)(?:[，,]\s*(?:再|然后)(.+))?$/);
  if (wait) return {
    reply: /返回|发来|提供/.test(wait[1]) && /结果|核对|复核/.test(task)
      ? (/未在.+执行|未执行/.test(progress) ? "现在还没执行，先标成待核对。" : "") +
        wait[1].trim() + "后，把已经确认和还要核对的内容分开列给我。"
      : "先等" + wait[1] + "，收到后再" + (wait[2] || "一起确认下一步") + "。",
    replyWhy: /未执行|未核实|未在.+执行/.test(progress)
      ? "结果还没核实，先别当成做完了。" : "先说清什么时候能继续。",
  };
  if (/切回|切换/.test(progress + task) && /上次.{0,4}判断/.test(task) && /提醒/.test(task)) return {
    reply: "来回切换项目，看看各自上次的判断和回复还在不在，资料变了会不会提醒。",
    replyWhy: "同时查漏记、串项目和旧资料。",
  };
  if (!known || !task || /(?:还没有找到进度|我还没找到进度|缺少进度)/.test(progress)) return {
    reply: "先说说你理解的项目目标和卡点，标出哪些还要确认。",
    replyWhy: "先补齐背景，再决定优先级。",
  };
  if (/^先测试/.test(task)) {
    const subject = task.replace(/^先测试\s*/u, "").trim();
    if (subject) return {
      reply: `只测一下${subject}，记录通过还是没通过。`,
      replyWhy: "先补齐明确漏测项的可核实结果。",
    };
  }
  if (/^先实测/.test(task)) {
    const subject = task.replace(/^先实测\s*/u, "").trim();
    if (subject) return {
      reply: `请实测${subject}，记录实际结果。`,
      replyWhy: "已有测量不能代表这一项，先补它自己的结果。",
    };
  }
  if (/^先复现/.test(task)) {
    return {
      reply: (/^请/.test(task) ? task : "请" + task) + "。",
      replyWhy: /失败|异常|错误|丢失|消失/.test(progress)
        ? "上次没通过，得先弄清哪一步出了错。" : "先看看这个问题能不能再现。",
    };
  }
  const prerequisite = task.match(/^先确认(.+?)能否拿到$/u);
  if (prerequisite) {
    return {
      reply: `请先确认${prerequisite[1]}能否拿到。`,
      replyWhy: "少了这份资料，后面的结果就没法核对。",
    };
  }
  const limitedScope = task.match(/^先核对(.+?)有没有现成证据$/u);
  if (limitedScope) {
    const scope = limitedScope[1].trim();
    const spacedScope = /^[A-Za-z0-9]/u.test(scope) ? ` ${scope}` : scope;
    return {
      reply: `先别急着下结论。请核对${spacedScope}有没有现成证据或验证结果，没有记录就直说。`,
      replyWhy: "只有一次结果，不能代表整体。",
    };
  }
  if (/^(?:验证|核对|检查|复核|测试|实测)/.test(task)) return {
    reply: (/^请/.test(task) ? task : "请" + task) + (task.length < 24 ? "，告诉我哪些通过了、哪些还没通过。" : "。"),
    replyWhy: "先看清结果，才好决定下一步。",
  };
  return {
    reply: (/^请/.test(task) ? task : "请" + task) + "。",
    replyWhy: /失败|异常|错误|丢失|消失/.test(progress)
      ? "先核实这一步，别把失败当成已解决。" : "先把这一步的结果核实清楚。",
  };
}
