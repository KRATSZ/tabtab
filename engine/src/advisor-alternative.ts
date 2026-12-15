const MAX_MEMORY_LENGTH = 96;
const boundary = /[。！？!?；;\n…]/u;
const marker = /如果|若|如若|只有|当/gu;
const wrapper = /(?:```|`[^`]*`|^\s*>|(?:^|\n)\s*(?:user|assistant|system|tool|function)\s*[：:])/iu;
const sensitive = /(?:密码|口令|凭据|密钥|令牌|token|secret|credential|authorization|bearer|api[_ -]?key|-----BEGIN|\bsk-[A-Za-z0-9_-]{8,})/iu;
const example = /(?:^|[。！？!?；;\n])\s*(?:例如|比如|示例|范例|假设|假定|例子)\s*[：:]?/u;
const history = /(?:^|[。！？!?；;\n])\s*(?:历史|前情|背景|之前|此前|上次|过去|曾经|原先|原来|以前|旧版|回顾|交接)\s*[：:]?/u;
const historyMention = /(?:我记得|之前说|此前说|上次说|过去曾|曾经|原先|原来|以前)/u;
const thirdParty = /(?:他说|她说|对方说|有人说|别人说|官方(?:认为|建议|表示|说)|文档(?:中|里)?(?:写|说)|据说|听说|网友)/u;
const changed = /(?:不过|但是|然而|后来|最终|现在改|不再|已经改|已改|改口|转而)/u;
const question = /(?:吗|呢|是不是|是否|要不要|能不能|可不可以|怎么看|怎么想|你觉得|你认为|怎么|为何|为什么)\s*[？?]?$/u;
const risk = /(?:删除|清理|清除|抹掉|销毁|覆盖|移除|卸载|发布|部署|上线|安装|发送|提交|付款|购买|迁移|回滚|写入|保存|执行|运行|重置|授权|登录|上传|下载)/u;
const uncertain = /(?:可能|也许|大概|假设|假定|猜|吧|perhaps|maybe|probably)/iu;
const opinionQuestion = /^(?:你怎么看(?:呢)?|你怎么想(?:呢)?|你觉得(?:呢|怎么样|如何)?|你认为(?:呢|怎么样|如何)?|怎么看|怎么想)[？?]?$/u;
const appendixChange = /(?:改选|改为|改成|改用|换成|换用|转为|转向|不再|取消|放弃|决定|选择|选用|采用|重写|重做|重构|重新(?:开发|实现|做)|清理|删除|发布|部署|上线|执行|停止|继续改|最终|后来|不过|但是|然而|改口|正在)/u;
const appendixCommand = /^(?:(?:请|帮我|需要|应该|必须|务必)|(?:你(?:能不能|可以)?|能不能|可不可以)?去(?:查|看|参考|验证|做)|你(?:能不能|可以)(?:去)?(?:查|看|参考|了解|调研|研究|借鉴|学习)|(?:立即|马上|赶紧))/u;
const exploratoryQuestion = /^(?:(?:(?:可不可以|能不能|是否|要不要)?\s*(?:参考|了解|调研|研究|借鉴|学习).{0,40}(?:理论|项目|案例|资料|背景|文档|实践|依据|经验)(?:吗|呢)?)|(?:有没有|是否有|有没(?:有)?).{0,40}(?:理论|项目|案例|资料|背景|文档|实践|依据|经验).{0,20}(?:参考|了解|调研|研究|借鉴|学习|对照)(?:吗|呢)?|(?:(?:还是说|是不是|是否)?\s*(?:现在|目前|当前|这样|这种(?:方案)?|这个(?:方案)?|现有(?:方案)?).{0,24}(?:够了|足够|充分|可以|满足)(?:吗|呢)?)|(?:(?:是不是|是否)?\s*(?:已经|还)?(?:够了|足够|充分|满足)(?:吗|呢)?))$/u;
const stopAction = /(?:先)?(?:停(?:下|止)?|暂停|停止|到(?:此)?(?:为止|这)|不再(?:继续)?|不继续|结束|暂缓)/u;
const answerReversal = /(?:后来|最终|现在(?:改|决定|换|用)|改为|改成|换成|转而|不再(?:用|保留)|重新(?:选择|采用)|已改|已经改|改口)/u;
const selectionChanged = /(?:后来|最终|改为|改成|换成|转为|转向|不再|取消|放弃|决定|选择|选用|采用|改口)/u;

type Kind = "if" | "only" | "when" | "de" | "bare";
type Mode = "consider" | "can" | "will" | "must";
type Candidate = { kind: Kind; condition: string; action: string; mode: Mode };

function tidy(value: string) {
  return value.replace(/[ \t]+/gu, " ").replace(/^[\s，,：:、-]+|[\s，,：:、-]+$/gu, "").replace(/[。！？!?；;]+$/gu, "").trim();
}

function hasChoice(value: string) {
  if (/(?:或者|以及|并且|同时|而且|且|并|或|、|和|与|及)/u.test(value)) return true;
  // “同步还是慢” is a state check, while “A 还是 B” is a choice.
  return /还是/u.test(value) && !/还是(?:慢|快|高|低|差|稳|卡|堵|不|没|未|会|要)/u.test(value);
}

function safeCondition(raw: string) {
  const value = tidy(raw);
  if ([...value].length < 2 || [...value].length > 64 || boundary.test(value)
    || question.test(value) || uncertain.test(value) || hasChoice(value)) return "";
  if (/(?:的|和|与|及|或|因为|所以|在|对|把|将)$/u.test(value)) return "";
  if (/^(?:有问题|有需要|需要|必要|可以|方便|合适|适合|条件允许|情况允许|能行|能解决|这样|那样|这个|那个|它|以后|将来|有空|需要时)$/u.test(value)
    || /(?:以后|将来|有空|有时间|有机会)/u.test(value)) return "";
  return value;
}

function safeObject(raw: string) {
  const value = tidy(raw);
  return Boolean(value && [...value].length <= 48 && !question.test(value) && !uncertain.test(value)
    && !hasChoice(value) && !/^(?:它|这个|那个|方案|选项|一个|一套|另一个|新的?方案|备选)$/u.test(value)
    && !/^(?:[A-Za-z]|[0-9]+|[甲乙丙丁戊己庚辛壬癸]|第?[一二三四五六七八九十\d]+(?:个|项|条)?)$/u.test(value));
}

function rebuild(value: string) {
  const all = [...value.matchAll(/(?:重写|重做|重构|重新(?:开发|实现|做)|从头(?:开发|实现|做))(?:一个|一套)?/gu)];
  if (!all.length) return "";
  const found = all.at(-1)!;
  const index = found.index ?? 0;
  const before = tidy(value.slice(0, index));
  const after = tidy(value.slice(index + found[0].length));
  if (after && !/^(?:即可|就行|为止)$/u.test(after)) return "";
  // “清理掉，然后重新开发一个” is reduced to the safe alternative only.
  if (before && !/(?:清理|清除|删除|移除|覆盖|抹掉|销毁)[^。！？!?；;]{0,24}(?:然后|再|并|之后)\s*(?:我|我们)?\s*$/u.test(before)) return "";
  return /^(?:重新|从头)/u.test(found[0]) ? "重做" : found[0];
}

function safeAction(raw: string): { action: string; mode: Mode } | undefined {
  let value = tidy(raw);
  if (!value || /[“”「」『』()[\]{}<>]/u.test(value) || uncertain.test(value)) return;
  if (/[，,]\s*(?:但|不过|但是|然而|后来|最终|现在|改成|改为|换成|换用|不再)/u.test(value)) return;
  const reason = value.search(/[，,]\s*(?:因为|由于|不过|但是|然而|只是|目前)/u);
  if (reason >= 0) value = tidy(value.slice(0, reason));
  value = value.replace(/^(?:(?:就|则|便|那么|于是|我们|我|再|先)\s*)+/u, "");
  if (!value || question.test(value) || /^(?:不过|但是|然而|后来|最终|应该|必须|务必|请|帮我|马上|立即|不要|别|不|未|没|不考虑|不能考虑|不可考虑)/u.test(value)
    || /(?:不过|但是|然而|后来|最终|改口|转而)/u.test(value)) return;

  let mode: Mode = "can";
  const consideration = value.match(/^(才(?:会|能)?|可以|可|会|值得)?\s*考虑(?:一下)?\s*(.*)$/u);
  if (consideration) {
    const prefix = consideration[1] ?? "";
    mode = prefix.startsWith("才") ? "must" : prefix === "会" ? "will" : prefix === "可以" || prefix === "可" ? "can" : "consider";
    value = tidy(consideration[2]);
  } else {
    const modal = value.match(/^(才(?:会|能)?|可以|可|会|能)\s*(.+)$/u);
    if (modal) {
      mode = modal[1].startsWith("才") ? "must" : modal[1] === "会" ? "will" : "can";
      value = tidy(modal[2]);
    }
  }
  if (!value) return;

  const rebuilt = rebuild(value);
  if (rebuilt) return { action: rebuilt, mode };
  if (risk.test(value) || sensitive.test(value) || hasChoice(value)) return;
  const direct = /^(?:换(?:成|用)|改用|切换到|转用|采用|选用|选择|保留|使用|用)\s*(.+)$/u.exec(value);
  if (direct && safeObject(direct[1])) return { action: value, mode };
  if (safeObject(value)) return { action: value, mode };
  return;
}

function parseStructured(segment: string, start: number, kind: Exclude<Kind, "de" | "bare">): Candidate | undefined {
  const word = segment.slice(start).trim();
  const lead = kind === "only" ? "只有" : kind === "when" ? "当" : word.startsWith("如若") ? "如若" : word.startsWith("若") ? "若" : "如果";
  const body = word.slice(lead.length).trim();
  let condition = "";
  let at = -1;
  let length = 0;
  if (kind === "only") {
    const match = /\s*才(?=会|能|考虑|换|改|重|选|采|保|用|切)/u.exec(body);
    if (!match || match.index === undefined) return;
    at = match.index; length = match[0].length;
    condition = body.slice(0, at).replace(/[，,]\s*(?:我|我们)\s*$/u, "");
  } else if (kind === "when") {
    const match = /\s*时\s*[，,]?/u.exec(body);
    if (!match || match.index === undefined) return;
    at = match.index; length = match[0].length; condition = body.slice(0, at);
  } else {
    const comma = body.search(/[，,]/u);
    if (comma >= 0) { at = comma; length = 1; condition = body.slice(0, at); }
    else {
      const match = /\s*(?:就|则|便|才)(?=会|能|可|可以|考虑|换|改|重|选|采|保|用|切)/u.exec(body);
      if (!match || match.index === undefined) return;
      at = match.index; length = match[0].length; condition = body.slice(0, at);
    }
  }
  const safe = safeCondition(condition);
  if (!safe) return;
  const action = safeAction(body.slice(at + length).replace(/^(?:那么|就|则|便|才)\s*/u, ""));
  return action ? { kind, condition: safe, action: action.action, mode: action.mode } : undefined;
}

function parseSimple(segment: string): Candidate | undefined {
  const de = /^(?<condition>[^，,。！？!?；;\n]{2,64})的话\s*[，,]?\s*(?<action>.+)$/u.exec(segment);
  if (de?.groups) {
    const condition = safeCondition(de.groups.condition);
    const action = condition && safeAction(de.groups.action);
    if (action) return { kind: "de", condition: `${condition}的话`, action: action.action, mode: action.mode };
  }
  const bare = /^实在(?<condition>[^，,。！？!?；;\n]{2,48})\s*(?:就|则|便|才)\s*(?<action>.+)$/u.exec(segment);
  if (bare?.groups) {
    const condition = safeCondition(bare.groups.condition);
    const action = condition && safeAction(bare.groups.action);
    if (action) return { kind: "bare", condition, action: action.action, mode: action.mode };
  }
  const when = /^(?<condition>[^，,。！？!?；;\n]{2,64})时\s*[，,]?\s*(?<action>.+)$/u.exec(segment);
  if (when?.groups) {
    const condition = safeCondition(when.groups.condition.replace(/^在/u, ""));
    const action = condition && safeAction(when.groups.action);
    if (action) return { kind: "when", condition, action: action.action, mode: action.mode };
  }
  return;
}

function render(candidate: Candidate) {
  const condition = candidate.condition.replace(/^你觉得(?=.{2,})/u, "");
  const mode = candidate.mode === "must" ? "才会考虑" : candidate.mode === "will" ? "会考虑" : candidate.mode === "consider" ? "考虑" : "可以考虑";
  const body = candidate.kind === "only"
    ? `只有${condition}才会考虑${candidate.action}`
    : candidate.kind === "when" ? `当${condition}时${mode}${candidate.action}`
      : candidate.kind === "de" ? `${condition}${mode}${candidate.action}`
        : candidate.kind === "bare" ? `实在${condition}就${mode}${candidate.action}`
          : `${condition}${condition.endsWith("的话") ? "" : "时"}${mode}${candidate.action}`;
  const result = `你提过，${body}。`;
  return [...result].length <= MAX_MEMORY_LENGTH ? result : "";
}

function harmlessAppendix(value: string) {
  const part = tidy(value);
  if (!part || opinionQuestion.test(part)) return true;
  if (exploratoryQuestion.test(part) && !appendixChange.test(part)) return true;
  if (/^(?:然后)?去做吧?$/u.test(part)) return true;
  if (appendixCommand.test(part)) return false;
  if (hasChoice(part) || appendixChange.test(part)) return false;
  return true;
}

function selectedObject(before: string) {
  // Keep question punctuation in each segment. Splitting with `boundary`
  // would erase “吗？”, allowing a question to look like a decision.
  const segments = before.replace(/[。！!；;\n…]+$/gu, "").split(/(?<=[。！!；;\n…？?])/u).map(segment => segment.trim()).filter(Boolean);
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    const choiceLike = /(?:用|使用|保留|沿用|维持)/u.test(segment);
    if (/[？?]/u.test(segment) && choiceLike) return;
    if (/(?:要不要|是否|能不能|可不可以|你\s*(?:建议|推荐)|建议|推荐|应该)/u.test(segment)
      || /(?:现在|目前|当前)\s*用(?:的是|的)/u.test(segment)
      || /(?:^|[\s，,])不(?:考虑|用|使用|保留|继续)/u.test(segment)) continue;
    const match = /(?:(?:^|[\s，,、])(?:那\s*)?(?:我|我们|本机|当前|现在|暂时)\s*(?:先\s*)?(?:继续\s*)?(?:用|使用|保留|沿用|维持)|(?:^|[\s，,、])(?:先|继续|暂时|保留|沿用|维持)\s*(?:继续\s*)?(?:用|使用|保留|沿用|维持))\s*(?<choice>[^，,。！？!?；;\n]{1,48})/u.exec(segment);
    const choice = match?.groups?.choice ?? "";
    if (!safeObject(choice)) continue;
    if (segments.slice(index + 1).some(part => selectionChanged.test(part))) return;
    const explicit = /(?:先|继续|暂时|保留|沿用|维持)\s*(?:继续\s*)?(?:用|使用|保留|沿用|维持)/u.test(segment);
    return { choice: tidy(choice), explicit };
  }
  return;
}

function stopConditionParts(focus: string) {
  const match = /(?:^|[。！？!?；;\n])\s*(?:如果|若|要是|只要|一旦|当)\s*(?<condition>[^，,。！？!?；;\n]{2,64})\s*(?:[，,]\s*)?(?:就|则|便|再|才)\s*(?<action>[^。！？!?；;\n]{1,64})/u.exec(focus);
  if (!match?.groups) return;
  const condition = safeCondition(match.groups.condition);
  const action = tidy(match.groups.action);
  if (!condition || !stopAction.test(action)) return;
  return { condition, action, start: match.index ?? 0, end: (match.index ?? 0) + match[0].length };
}

/**
 * Keep a user's selected fallback together with their explicit stop gate.
 * This is display-only memory: it does not claim the gate is satisfied and
 * does not authorize the selected option. The caller must apply the same
 * matched/no-draft/control/reversal guards as other local memories.
 */
export function userStopCondition(focus: string, answer: string): string {
  if (typeof focus !== "string" || typeof answer !== "string") return "";
  const text = focus.replace(/\r\n?/gu, "\n").trim();
  const reply = answer.replace(/\r\n?/gu, "\n").trim();
  if (!text || !reply || [...text].length > 2000 || wrapper.test(text) || sensitive.test(text)
    || example.test(text) || history.test(text) || historyMention.test(text) || thirdParty.test(text)
    || answerReversal.test(reply)) return "";
  const parts = stopConditionParts(text);
  if (!parts) return "";
  const selected = selectedObject(text.slice(0, parts.start));
  if (!selected) return "";
  const later = text.slice(parts.end).split(boundary).map(tidy).filter(Boolean);
  if (later.some(part => changed.test(part) || !harmlessAppendix(part))) return "";
  const label = selected.explicit ? `你决定先用${selected.choice}` : `你提过先用${selected.choice}`;
  const result = `${label}。如果${parts.condition}，就先停。`;
  return [...result].length <= MAX_MEMORY_LENGTH ? result : "";
}

const explicitStopLead = /^(?:(?:我的)?(?:建议|结论)(?:是)?[：:]?\s*|所以\s*|那\s*|就\s*)?(?:先到这(?:里)?|先停(?:一下)?|先暂停|暂停(?:一下)?|停止(?:继续)?|到此为止)\s*[。！!；;]?$/u;
const stopResultNegation = /(?:没(?:有)?|未(?:能|曾)?|并未|不(?:再)?|无法|不能|失败|不足|没有变化|更慢)/u;
const stopResultOutcome = /(?:提速|加速|改善|提升|收益|效果|变化|区别|性能|质量|速度|稳定|成功|通过)/u;

function answerSentences(answer: string) {
  return answer.replace(/\r\n?/gu, "\n")
    .split(/(?<=[。！？!?；;\n])/u)
    .map(part => part.trim()
      .replace(/^\*{1,3}\s*/u, "")
      .replace(/\s*\*{1,3}$/u, "")
      .trim())
    .filter(Boolean);
}

function stopReason(sentences: string[], stopIndex: number) {
  const nearby = sentences.slice(stopIndex + 1, stopIndex + 7);
  for (const part of nearby) {
    const clean = tidy(part);
    if (!clean || question.test(clean) || /^(?:如果|若|要是|只有|当|等到|等)/u.test(clean)) continue;
    if (stopResultNegation.test(clean) && stopResultOutcome.test(clean)) {
      if ([...clean].length <= 64) return clean;
      const clauses = clean.split(/[，,；;]/u).map(tidy).filter(Boolean);
      return clauses.find(clause => stopResultNegation.test(clause) && stopResultOutcome.test(clause)) || "";
    }
  }
  return "";
}

/**
 * Keep the latest assistant's explicit stop conclusion beside a user's
 * selected fallback. This is display-only. A conditional, quoted, or
 * reversed stop never becomes a claim that the user stopped.
 */
export function userStopDecision(focus: string, answer: string): string {
  const selected = userStopCondition(focus, answer);
  if (!selected) return "";
  if (typeof answer !== "string" || !answer.trim() || [...answer].length > 4000) return selected;
  if (wrapper.test(answer) || example.test(answer) || history.test(answer)
    || historyMention.test(answer) || thirdParty.test(answer) || answerReversal.test(answer)) {
    return selected;
  }
  const sentences = answerSentences(answer);
  const first = sentences[0] || "";
  const stopIndex = explicitStopLead.test(first)
    && !/^(?:如果|若|要是|只有|当|等到|等|不能|不可|不要|别)/u.test(first) ? 0 : -1;
  if (stopIndex < 0) return selected;
  const reason = stopReason(sentences, stopIndex);
  const chosen = selected.replace(/。(?:如果|若|要是)[\s\S]*$/u, "。");
  const stop = reason ? `上次建议先到这。${reason}。` : "上次建议先到这。";
  const result = `${stop}${chosen}`;
  // Never cut the user's selected object. If the reason would overflow the
  // bounded memory, drop that reason and keep the complete attributed stop
  // plus the complete user choice.
  if ([...result].length <= 96) return result;
  return `${"上次建议先到这。"}${chosen}`;
}

/** Display-only reminder for one explicit, conditional fallback in a user turn. */
export function alternativeMemory(focus: string): string {
  if (typeof focus !== "string") return "";
  const text = focus.replace(/\r\n?/gu, "\n").trim();
  const hasTrailingOpinion = /(?:[。！？!?]|\n)\s*(?:你怎么看(?:呢)?|你怎么想(?:呢)?|你觉得(?:呢|怎么样|如何)?|你认为(?:呢|怎么样|如何)?|怎么看|怎么想)[？?]\s*$/u.test(text);
  const roughSegments = text.split(boundary).map(tidy).filter(Boolean);
  const hasTrailingExploration = exploratoryQuestion.test(roughSegments.at(-1) ?? "")
    && /(?:[。！？!?]|\n)\s*[^。！？!?\n]+[？?]\s*$/u.test(text);
  if (!text || [...text].length > 2000 || wrapper.test(text) || /[“”「」『』]/u.test(text) || sensitive.test(text)
    || example.test(text) || /(?:举例|例如|比如|示例)/u.test(text) || history.test(text) || historyMention.test(text)
    || thirdParty.test(text) || question.test(text) && !hasTrailingOpinion && !hasTrailingExploration) return "";
  marker.lastIndex = 0;
  const markers = [...text.matchAll(marker)];
  if (markers.length > 1) return "";

  const segments = text.split(boundary).map(tidy).filter(Boolean);
  const candidateIndexes: number[] = [];
  const candidates: Candidate[] = [];
  segments.forEach((segment, index) => {
    marker.lastIndex = 0;
    const found = [...segment.matchAll(marker)];
    let candidate: Candidate | undefined;
    if (found.length === 1) {
      const start = found[0].index ?? 0;
      const prefix = segment.slice(0, start);
      if (!/(?:想知道|请问|是否|要不要|能不能|不认为|不是)\s*$/u.test(prefix)) {
        const kind = found[0][0] === "只有" ? "only" : found[0][0] === "当" ? "when" : "if";
        candidate = parseStructured(segment, start, kind);
      }
    } else if (!found.length) candidate = parseSimple(segment);
    if (candidate) { candidateIndexes.push(index); candidates.push(candidate); }
  });
  if (candidateIndexes.length !== 1) return "";
  const index = candidateIndexes[0];
  // Earlier ordinary context (for example “我觉得 B 合适”) is allowed; the
  // unexplained B is never used by the parser.  A later conversational
  // appendix is harmless only when it does not select, reverse or execute an
  // alternative of its own.
  const later = segments.slice(index + 1);
  if (later.some(part => changed.test(part) || /^(?:以后|将来|再说|暂时|先不)/u.test(part) || !harmlessAppendix(part))) return "";
  return render(candidates[0]);
}
