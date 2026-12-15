export type PauseThenCheck = {
  next: string;
  reply: string;
  reason: string;
};

const MAX_ANSWER_LENGTH = 4096;
const MAX_REPLY_LENGTH = 140;

// This helper is deliberately local. The caller is responsible for proving
// that the value came from the current, scrubbed Codex answer; these checks
// are only a last line of defence against accidentally turning an envelope,
// secret, or an execution instruction into a fillable reply.
const wrapper = /(?:```|(?:^|\n)\s*(?:user|assistant|system|developer|tool|助手)\s*[:：]|(?:Files mentioned by the user:|Image attachment:|response_item|tool_call|function_call|tool_result|role\s*[=:]|phase\s*[=:])|<\/?(?:tool|function|environment|system|message|result)\b)/iu;
const quoted = /["'“”「」『』]/u;
const sensitive = /(?:密码|口令|凭据|密钥|令牌|token|secret|credential|authorization|bearer|api[_ -]?key|真实数据|个人数据|隐私)/iu;
const history = /(?:示例|例如|假设|如果|若|一旦|上次|之前|此前|历史|过去|曾经|引用|引述|据说|讨论过|计划|打算|准备|后来|之后|最终|不过|但是|然而|改为|改成|转而)/u;
const hardHistory = /(?:示例|例如|假设|如果|若|一旦|引用|引述|据说|讨论过|计划|打算|准备|后来|之后|最终|不过|但是|然而|改为|改成|转而)/u;
const softHistory = /上次|之前|此前|历史|过去|曾经/gu;
const resumeVerb = /(?:找回|回到|恢复|定位|重拾|接着|继续)/u;
const historicalContent = /^\s*(?:的|所)?\s*(?:建议|说法|结论|方案|判断|决定|原话|回答|答复|记录|结果|内容|讨论)/u;
const unsafeAction = /(?:发布|部署|上线|安装|卸载|删除|清空|覆盖|修改|改写|写入|保存|提交|发送|外发|通知|授权|开权限|执行(?:命令)?|运行(?:命令)?|调用|登录|付款|购买|迁移|回滚|重启|命令|脚本|路径|终端|shell|sql|生产(?:环境|服务器)|正式(?:环境|服务器)|线上(?:环境|服务器)|真实环境)/iu;

const adviceLead = /^(?:我的|我们|我|咱们)?\s*(?:建议|推荐|主张)(?:是|为|：|:)?\s*/u;
const softAdviceLead = /^(?:最好|可以|不妨)\s*/u;
const pauseLead = /^(?:先\s*)?(?:暂不|不(?:要|再)?(?:继续)?|别(?:再)?(?:继续)?|不要(?:再)?(?:继续)?|暂停|暂缓|停止|停下|放一放|搁置)\s*/u;
const negatedAdvice = /^不建议\s*/u;
const extensionWork = /(?:加(?:入|上)?功能|增加功能|新增功能|添加功能|扩展(?:功能|开发|工作)?|扩充(?:功能|能力)?|继续开发|再开发|开发(?:新功能)?|迭代|优化|完善|打磨|改进|增强|升级|特性|功能|能力|模块|插件|产品(?:功能)?|页面(?:功能)?|^增加[\p{Script=Han}\p{L}\d]{2,28}$)/u;
const forbiddenPauseTarget = /(?:发布|部署|上线|安装|卸载|删除|清空|覆盖|发送|授权|执行|运行|调用|登录|付款|购买|迁移|回滚|重启)/u;

const trialVerb = /(?:拿|用|在|到|打开|点开|查看|浏览|阅读|试用|使用|体验|试试|试一下|走一遍|看一遍|跑一遍|检查|核对|核实|各看|分别看)/u;
const trialScope = /(?:项目|方案|软件|应用|工具|插件|窗口|页面|界面|流程|操作|场景|建议|结果|报告|版本|功能|产品|几个|多个|两[个项套款]|三[个项套款]|少数|现有|真实)/u;
const checkLead = /(?:重点(?:是|要)?\s*)?(?:验证|核实|确认|检查|观察|看看?|看下|看一下|判断|检验)\s*/gu;
const checkOnlyLead = /^(?:重点(?:是|要)?\s*)?(?:验证|核实|确认|检查|观察|看看?|看下|看一下|判断|检验)\s*/u;
const outcomeVerb = /(?:是否|能否|能不能|会不会|有没有|有无|是不是|好不好|值不值得|帮|帮助|找回|找出|做出|判断|理解|找到|看清|清楚|顺手|流畅|稳定|准确|完整|省时|省力|有用|有价值|合适|可靠|改善|减少|提升|解决|发现)/u;
const laterAdvice = /^(?:(?:我的|我们|我|咱们|另一个|另有|还有|最终|现在)\s*)?(?:不建议|建议|推荐|主张|判断)(?:是|为|：|:)?/u;
const laterReversal = /(?:后来|之后|最终|不过|但是|然而|改为|改成|转而|不再|恢复|推翻|撤回).{0,42}(?:继续|再(?:做|开发|扩展)|增加|扩展|开发|打磨|优化|完善|推进|不(?:再)?暂停|恢复)/u;
const conditionalHold = /^(?:只有|只要|如果|若|除非|在[^，。；,]{0,24}(?:前|后)|拿不到[^，。；,]{0,24}前)/u;

function isLaterReversal(value: string) {
  if (!laterReversal.test(value)) return false;
  // A condition that says when expansion may resume is part of the same
  // bounded check, not a later change of mind. Keep genuine reversals such as
  // “后来决定继续开发” blocked.
  return !(conditionalHold.test(value) && !/(?:后来|之后|最终|决定|改为|改成|转而|撤回)/u.test(value));
}

type Pause = {
  target: string;
  mode: "avoid" | "pause";
  tail: string;
};

type Trial = {
  action: string;
  criterion?: string;
};

type ExplicitGap = { item: string; fact: string };

type Candidate = {
  result: PauseThenCheck;
  start: number;
  end: number;
};

function clean(value: string) {
  return value
    .replace(/\r\n?/gu, "\n")
    .replace(/\*\*([^*\n]{1,240})\*\*/gu, "$1")
    .replace(/__([^_\n]{1,240})__/gu, "$1")
    .replace(/^[ \t]*(?:[-+*]|\d+[.)])\s+/gmu, "")
    .replace(/[ \t]+/gu, " ")
    .trim();
}

function withoutEnding(value: string) {
  return value
    .replace(/[。！？!?；;]+$/gu, "")
    .replace(/[，,、：:]\s*$/u, "")
    .trim();
}

function safeAnswer(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const text = clean(value);
  // Quotes are checked at the candidate clause and with the surrounding quote
  // depth below. A quoted heading such as “项目参谋” must not poison a later
  // independent recommendation, while a recommendation inside a quote stays
  // blocked.
  return Boolean(text)
    && [...text].length <= MAX_ANSWER_LENGTH
    && !wrapper.test(text)
    && !sensitive.test(text)
    && !/^\s*>/mu.test(text);
}

function currentGoalHistorySafe(value: string) {
  if (hardHistory.test(value)) return false;
  for (const match of value.matchAll(softHistory)) {
    const index = match.index ?? -1;
    if (index < 0) return false;
    const before = value.slice(Math.max(0, index - 18), index);
    const after = value.slice(index + match[0].length, index + match[0].length + 36);
    // A past anchor is allowed only when it is part of a current resume goal,
    // such as “找回上次读到的位置”; quoted conclusions and old decisions
    // remain history and never become a new check target.
    if (!resumeVerb.test(before) || historicalContent.test(after)) return false;
  }
  return true;
}

function safeLocal(value: string, allowCurrentGoalHistory = false) {
  return Boolean(value)
    && !wrapper.test(value)
    && !sensitive.test(value)
    && !quoted.test(value)
    && (allowCurrentGoalHistory ? currentGoalHistorySafe(value) : !history.test(value))
    && !unsafeAction.test(value);
}

type Segment = { text: string; start: number };

function segmentsWithOffsets(value: string): Segment[] {
  const result: Segment[] = [];
  const add = (raw: string, rawStart: number) => {
    const left = raw.match(/^\s*/u)?.[0].length ?? 0;
    const right = raw.match(/\s*$/u)?.[0].length ?? 0;
    const trimmed = raw.slice(left, raw.length - right);
    if (!trimmed) return;
    const start = rawStart + left;
    let cursor = 0;
    for (const match of trimmed.matchAll(/\n(?=\s*(?:[-+*]|\d+[.)])\s+)/gu)) {
      const boundary = match.index ?? -1;
      if (boundary < 0) continue;
      const line = trimmed.slice(cursor, boundary).trim();
      if (line) result.push({ text: line, start: start + cursor + (trimmed.slice(cursor, boundary).search(/\S/u) || 0) });
      cursor = boundary + match[0].length;
    }
    const line = trimmed.slice(cursor).trim();
    if (line) result.push({ text: line, start: start + cursor + (trimmed.slice(cursor).search(/\S/u) || 0) });
  };

  let cursor = 0;
  for (const match of value.matchAll(/\n\s*\n/gu)) {
    const boundary = match.index ?? -1;
    if (boundary < 0) continue;
    add(value.slice(cursor, boundary), cursor);
    cursor = boundary + match[0].length;
  }
  add(value.slice(cursor), cursor);
  return result;
}

function quoteDepthBefore(value: string, end: number) {
  const stack: string[] = [];
  const paired = new Map([["“", "”"], ["「", "」"], ["『", "』"]]);
  const symmetric = new Set(["\"", "'", "`"]);
  for (const character of [...value.slice(0, Math.max(0, end))]) {
    if (symmetric.has(character)) {
      if (stack.at(-1) === character) stack.pop();
      else stack.push(character);
      continue;
    }
    const close = paired.get(character);
    if (close) {
      stack.push(close);
      continue;
    }
    if (stack.at(-1) === character) stack.pop();
  }
  return stack.length;
}

function clausePosition(segment: Segment, part: string, from = 0) {
  const index = segment.text.indexOf(part, from);
  return index >= 0 ? index : from;
}

function quoteSafe(full: string, segment: Segment, part: string, position: number) {
  return !quoted.test(part) && quoteDepthBefore(full, segment.start + position) === 0;
}

function clauses(value: string): string[] {
  return value
    .split(/(?<=[。！？!?；;])|\n/gu)
    .map(part => part.replace(/^\s*(?:[-+*]|\d+[.)])\s+/u, "").trim())
    .filter(Boolean);
}

function extensionTarget(raw: string) {
  let target = withoutEnding(raw)
    .replace(/^(?:继续|再|还要|还得|不断地?)\s*/u, "")
    .replace(/^(?:这个|该|本|相关)\s*/u, "")
    .replace(/\s*(?:了|吧|一下|先|暂时|目前)$/u, "")
    .trim();
  if (!target || target.length > 30 || forbiddenPauseTarget.test(target)) return "";
  if (!extensionWork.test(target)) return "";
  // “暂停功能” is concrete enough; an isolated “暂停工作/事情” is not.
  if (/^(?:工作|事情|任务|这个|它|一下)$/u.test(target)) return "";
  return target;
}

function parsePause(value: string): Pause | undefined {
  const text = withoutEnding(clean(value));
  if (!text || !safeLocal(text)) return undefined;
  let body = text;
  let explicit = false;
  let negated = false;
  const lead = body.match(adviceLead);
  if (lead) {
    explicit = true;
    body = body.slice(lead[0].length).trim();
  } else {
    const soft = body.match(softAdviceLead);
    if (soft) {
      explicit = true;
      body = body.slice(soft[0].length).trim();
    }
    const negative = body.match(negatedAdvice);
    if (negative) {
      explicit = true;
      negated = true;
      body = body.slice(negative[0].length).trim();
    }
  }

  // “不建议继续开发” has the same meaning as “建议先不继续开发”，but
  // the negative recommendation marker consumes the only pause verb.
  if (negated && !pauseLead.test(body)) body = `不${body}`;

  // A direct “先不继续...” is itself an explicit recommendation. Other
  // bare pauses such as “先暂停一下” remain too vague and are rejected.
  const pause = body.match(pauseLead);
  if (!pause || (!explicit && !/^(?:先\s*)?(?:暂不|不|别|不要|暂停|暂缓|停止|停下|放一放|搁置)/u.test(body))) {
    return undefined;
  }
  const rest = body.slice(pause[0].length).trim();
  const separator = rest.search(/[，,：:]/u);
  const rawTarget = separator >= 0 ? rest.slice(0, separator) : rest;
  const target = extensionTarget(rawTarget);
  if (!target) return undefined;
  const tail = separator >= 0 ? rest.slice(separator + 1).trim() : "";
  const mode = /^(?:先\s*)?(?:暂停|暂缓|停止|停下|放一放|搁置)/u.test(pause[0].trim()) ? "pause" : "avoid";
  return { target, mode, tail };
}

function normalizeScope(value: string) {
  return withoutEnding(value)
    .replace(/^(?:你|你的|您|您的)\s*/u, "")
    .replace(/\s*的\s*/gu, "的")
    .replace(/^真实的\s*(几个|多个|两[个项套款]|三[个项套款])/u, "$1真实")
    .trim();
}

function normalizeAction(value: string) {
  let action = withoutEnding(clean(value))
    .replace(/^(?:下一步|接下来|随后|然后|之后|后面|优先|现在|这时|请|请先|可以先)\s*/u, "")
    .replace(/^(?:你|您)\s*/u, "")
    .trim();
  const genericTrial = /^(?:拿|用)\s*[^，,：:。！？!?；;\n]{1,72}\s*(?:试用|试试|试一下)$/u.test(action);
  if (!action || unsafeAction.test(action) || !trialVerb.test(action) || (!trialScope.test(action) && !genericTrial)) return "";

  // “拿你真实的几个项目试用” is assistant-facing prose. The fill-in is
  // user-facing, so turn it into the shorter direct request “用几个真实项目试试”.
  const take = action.match(/^拿\s*(.+?)\s*(?:试用|试试|试一下)$/u);
  if (take) action = `用${normalizeScope(take[1])}试试`;
  else {
    const use = action.match(/^(?:使用|用)\s*(.+?)\s*(?:试用|试试|试一下)$/u);
    if (use) action = `用${normalizeScope(use[1])}试试`;
    else action = action.replace(/试用$/u, "试试").replace(/使用(?=.+)/u, "用");
  }
  action = action.replace(/\s+/gu, " ").trim();
  return action.length <= 62 ? action : "";
}

function normalizeCriterion(value: string) {
  let criterion = withoutEnding(clean(value))
    .replace(/^[，,、：:]\s*/u, "")
    .replace(/^(?:重点(?:是|要)?\s*)/u, "")
    .replace(/^(?:验证|核实|确认|检查|观察|看看?|看下|看一下|判断|检验)\s*/u, "")
    .replace(/^(?:它|这个软件|这个工具|这款软件|这款工具)\s*/u, "")
    .replace(/^(?:真的|确实)\s*/u, "")
    .trim();
  if (!criterion || criterion.length > 80 || unsafeAction.test(criterion) || !outcomeVerb.test(criterion)) return "";

  // Keep the user-to-assistant direction. The answer commonly says “帮你”
  // because it addresses the user; the fill-in must say “帮我”.
  criterion = criterion
    .replace(/帮(?:助)?你/gu, "帮我")
    .replace(/让你/gu, "让我")
    .replace(/为你/gu, "为我");

  if (/^是否(?:真的)?能\s*/u.test(criterion)) criterion = criterion.replace(/^是否(?:真的)?能\s*/u, "能不能");
  else if (/^能否(?:真的)?能?\s*/u.test(criterion)) criterion = criterion.replace(/^能否(?:真的)?能?\s*/u, "能不能");
  else if (/^是否会\s*/u.test(criterion)) criterion = criterion.replace(/^是否会\s*/u, "会不会");
  else if (/^是否有\s*/u.test(criterion)) criterion = criterion.replace(/^是否有\s*/u, "有没有");
  else if (/^是否\s*/u.test(criterion)) criterion = criterion.replace(/^是否\s*/u, "是不是");
  else if (/^有无\s*/u.test(criterion)) criterion = criterion.replace(/^有无\s*/u, "有没有");

  return criterion.trim();
}

function parseTrial(value: string, requireCriterion = true): Trial | undefined {
  const text = withoutEnding(clean(value))
    .replace(/^(?:下一步|接下来|随后|然后|优先|现在|这时)\s*/u, "")
    .trim();
  if (!text || !safeLocal(text, true)) return undefined;

  const markers = [...text.matchAll(checkLead)];
  for (const marker of markers) {
    const index = marker.index ?? -1;
    if (index < 0) continue;
    const action = normalizeAction(text.slice(0, index).replace(/[，,：:]\s*$/u, ""));
    const criterion = normalizeCriterion(text.slice(index + marker[0].length));
    if (action && criterion && safeLocal(action) && safeLocal(criterion, true)) return { action, criterion };
  }

  if (requireCriterion) return undefined;
  const action = normalizeAction(text);
  return action && safeLocal(action) ? { action } : undefined;
}

function normalizeGapSubject(value: string) {
  return value
    .replace(/^(?:不过|但是|然而|此外|其中|但|而且|并且)\s*/u, "")
    .replace(/^决定[^，。；,]{0,18}的/u, "")
    .trim();
}

function gapFacts(value: string): ExplicitGap[] {
  const facts: ExplicitGap[] = [];
  const atoms: string[] = [];
  for (const part of value.split(/(?<=[。！？!?；;])|\n/gu)) {
    // A comma does not make a conditional fact current. Keep the whole
    // clause out so “如果换方案，服务费没有计入总额” cannot be mistaken for
    // a present omission after the comma split below.
    if (/(?:^|[，,])\s*(?:如果|若|假设|一旦|只要|除非)[^。；]{0,80}[，,]/u.test(part)) continue;
    atoms.push(...part.split(/[，,]/u).map(value => value.trim()).filter(Boolean));
  }
  for (const atom of atoms) {
    const text = withoutEnding(atom.replace(/^(?:不过|但是|然而|此外|其中|但|而且|并且)\s*/u, ""));
    if (!text || !safeLocal(text, true)) continue;
    const match = text.match(/^([^，。；,]{1,18}?)(?:还|更|仍)?没有\s*(进入|计入|算入|纳入|列入|核实|确认|验证|完成|拿到)([^，。；,]{0,18})$/u);
    if (!match) continue;
    const item = normalizeGapSubject(match[1]);
    const verb = match[2];
    const object = match[3].trim();
    if (!item || !safeLocal(item, true) || (object && !safeLocal(object, true))) continue;
    const renderedVerb = verb === "进入" && /(?:总额|总数|预算|合计)/u.test(object)
      ? "还没算进" : `还没${verb}`;
    const fact = `${item}${renderedVerb}${object}`;
    if (fact.length <= 58 && safeLocal(fact, true)) facts.push({ item, fact });
  }
  return facts;
}

function sameMention(left: string, right: string) {
  return left.includes(right) || right.includes(left);
}

function parseCheckConstraint(
  full: string,
  segment: Segment,
  parts: string[],
  from: number,
  trial: Trial,
): ExplicitGap | undefined {
  const previous = full.slice(0, segment.start).replace(/\s+$/u, "");
  const boundary = previous.lastIndexOf("\n\n");
  const priorParagraph = previous.slice(boundary >= 0 ? boundary + 2 : 0);
  const gaps = gapFacts(priorParagraph).filter(candidate => {
    const source = priorParagraph;
    const index = source.indexOf(candidate.item);
    if (index < 0) return true;
    const after = source.slice(index + candidate.item.length);
    const afterAtoms = after
      .split(/(?<=[。！？!?；;])|\n/gu)
      .flatMap(part => part.split(/[，,]/u).map(value => withoutEnding(value.trim())).filter(Boolean));
    const resolved = afterAtoms.some(atom => {
      const hasItem = atom.includes(candidate.item);
      const explicitResolution = hasItem
        && /(?:已(?:经)?|刚刚|刚才|补上|补齐|计入|纳入|列入)/u.test(atom);
      const carriedResolution = /^(?:后来|之后)?\s*(?:刚刚)?已(?:经)?补上(?:了)?$/u.test(atom);
      return explicitResolution || carriedResolution;
    });
    return !resolved;
  });
  if (!gaps.length) return undefined;

  // A later “拿不到甲或乙前” clause is only an anchor for matching the
  // already-stated omission. It is never turned into a choice of actions.
  const following = parts[from + 1] ?? "";
  const missing = withoutEnding(clean(following)).match(
    /^拿不到\s*([^，。；,]{1,40})\s*前(?=[，,。；;]|$)/u,
  );
  const anchors = missing?.[1]?.split(/\s*(?:或|和|与|、)\s*/u).filter(Boolean) ?? [];
  const criterion = trial.criterion ?? "";
  const gap = gaps.find(candidate => anchors.some(anchor => sameMention(candidate.item, anchor)))
    ?? gaps.find(candidate => sameMention(candidate.item, criterion));
  return gap;
}

function parseCriterionOnly(value: string) {
  const text = withoutEnding(clean(value)).replace(/^(?:下一步|接下来|随后|然后|之后|后面|优先|现在|这时)\s*/u, "").trim();
  if (!text || !checkOnlyLead.test(text) || !safeLocal(text, true)) return "";
  const match = text.match(checkOnlyLead);
  const criterion = normalizeCriterion(text.slice(match?.[0].length ?? 0));
  return safeLocal(criterion, true) ? criterion : "";
}

function renderPause(pause: Pause) {
  // Remove continuation words from the object before choosing the natural
  // imperative. “先不继续加功能” becomes “先别加功能”; “暂停功能扩展”
  // remains “先暂停功能扩展”.
  const target = pause.target.replace(/^(?:继续|再|还要|还得)\s*/u, "").trim();
  return pause.mode === "pause" ? `先暂停${target}` : `先别${target}`;
}

function candidateFor(full: string, segment: Segment): Candidate[] {
  const parts = clauses(clean(segment.text));
  const positions: number[] = [];
  let position = 0;
  for (const part of parts) {
    const found = clausePosition(segment, part, position);
    positions.push(found);
    position = found + part.length;
  }
  const foundCandidates: Candidate[] = [];
  for (let index = 0; index < parts.length; index++) {
    const current = parts[index];
    const pause = parsePause(current);
    if (!pause) continue;
    if (!quoteSafe(full, segment, current, positions[index])) continue;
    let trial: Trial | undefined;
    let endIndex = index;
    if (pause.tail) {
      // A comma tail belongs to the pause sentence. Only a direct trial may
      // follow it; a rationale or unrelated sentence must not be skipped.
      trial = parseTrial(pause.tail);
      if (!trial) continue;
      const tailOffset = current.indexOf(pause.tail);
      if (!quoteSafe(full, segment, pause.tail, positions[index] + Math.max(0, tailOffset))) continue;
    } else {
      trial = parseTrial(parts[index + 1] ?? "");
      if (trial) {
        endIndex = index + 1;
        if (!quoteSafe(full, segment, parts[index + 1] ?? "", positions[index + 1] ?? 0)) continue;
      }
      if (!trial) {
        const action = parseTrial(parts[index + 1] ?? "", false);
        const criterion = parseCriterionOnly(parts[index + 2] ?? "");
        if (!action?.action || !criterion) continue;
        if (!quoteSafe(full, segment, parts[index + 1] ?? "", positions[index + 1] ?? 0)
          || !quoteSafe(full, segment, parts[index + 2] ?? "", positions[index + 2] ?? 0)) continue;
        trial = { action: action.action, criterion };
        endIndex = index + 2;
      }
    }
    if (!trial?.criterion) continue;
    const pauseText = renderPause(pause);
    const baseReply = `${pauseText}。请${trial.action}，看看${trial.criterion}。`;
    const baseReason = `先核实${trial.criterion}，再决定是否继续扩展。`;
    const constraint = parseCheckConstraint(full, segment, parts, endIndex, trial);
    const constrainedReply = constraint
      ? `${pauseText}。${constraint.fact}。请${trial.action}，看看${trial.criterion}。`
      : baseReply;
    const useConstraint = constraint
      && constrainedReply.length <= MAX_REPLY_LENGTH
      && safeLocal(constrainedReply, true);
    const reply = useConstraint ? constrainedReply : baseReply;
    const reason = baseReason;
    if (!pauseText || reply.length > MAX_REPLY_LENGTH || !safeLocal(reply, true) || !safeLocal(reason, true)) continue;
    const later = parts.slice(endIndex + 1);
    if (later.some(part => laterAdvice.test(part) || isLaterReversal(part))) continue;
    const candidateEnd = segment.start + positions[endIndex] + parts[endIndex].length;
    foundCandidates.push({
      result: { next: pauseText, reply, reason },
      start: segment.start + positions[index],
      end: candidateEnd,
    });
  }
  return foundCandidates;
}

/**
 * Extract one tightly adjacent, read-only “pause expansion, then check” pair
 * from a scrubbed Codex answer. It never performs the check or turns the
 * answer into a release, mutation, authorization, or outbound command.
 */
export function pauseThenCheck(answer: string): PauseThenCheck | undefined {
  if (!safeAnswer(answer)) return undefined;
  const text = clean(answer);
  const found: Candidate[] = [];
  for (const segment of segmentsWithOffsets(text)) {
    found.push(...candidateFor(text, segment));
  }
  if (found.length !== 1) return undefined;
  const candidate = found[0];
  const later = clauses(text.slice(candidate.end));
  if (later.some(part => laterAdvice.test(part) || isLaterReversal(part))) return undefined;
  return candidate.result;
}
