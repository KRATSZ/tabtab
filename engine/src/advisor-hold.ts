export type EvidenceHold = {
  next: string;
  reason: string;
  reply: string;
  replyWhy: string;
};

const question = /[？?]|^(?:是否|要不要|能否|可否|可不可以|哪(?:个|款|一)|谁|怎么选|值不值得|是否应该)/u;
const compareFocus = /(?:哪个|哪款|哪一个|谁|比较|对比|更(?:好|快|少|稳)|怎么选|选哪|赢家|胜出|还是)/u;
const scopeFocus = /(?:交付|通过|推广|上线|采用|依赖|整体|范围|能否|可否|可不可以|是否)/u;
const investmentFocus = /(?:投入|开发|继续做|做不做|资源|预算|成本|续费|继续投入)/u;
const sameQuestion = /(?<!不)(?<!非)(?:同题|同一组题|同样的题|同一套题)/u;
const sameCondition = /(?<!不)(?<!非)(?:同条件|同样(?:的)?条件|相同(?:的)?条件)/u;
const missingMarker = /(?:缺少|缺乏|缺失|仍缺|还缺|尚缺|没有|未有|尚未|还没|未|待|不足|不能(?:直接)?(?:比较|对比|说明|代表)|无法(?:比较|对比|说明|代表)|不具备)/u;
const measurement = /(?:实测|测试|测量)/u;
const comparisonGap = /(?:缺少|缺乏|缺失|仍缺|还缺|尚缺|没有|未有|尚未|还没|未|待|不足|不能(?:直接)?(?:比较|对比|说明|代表)|无法(?:比较|对比|说明|代表)|不具备).{0,28}(?:比较|对比)|(?:比较|对比).{0,28}(?:缺少|缺乏|缺失|仍缺|还缺|尚缺|没有|未有|尚未|还没|未|待|不足)/u;
const limitedScope = /(?:仅|只有|只).{0,24}(?:覆盖|适用|限于|限在|局部|小范围|单次|一次)|(?:限定|限于|限在|局部|小范围|单次|一次).{0,24}(?:结果|测量|样本|证据|运行|配对|可用|有效|适用|成立)|(?:不能推论|不能代表|不等于|不代表|未覆盖|其他(?:条件|范围)|更大范围|全新环境|不同负载|仍待复测|尚未复测|复测仍待补|复测待补)/u;
const pendingScope = /(?:其他|更大|全新|不同|整体|正式|目标|范围|条件|环境|负载).{0,20}(?:仍待|尚待|待补|尚未|未|还没|尚缺|还缺|缺少|缺乏|缺失).{0,12}(?:复测|复核|验证|测试|覆盖|核对|结果|证据|补)|(?:仍待|尚待|待补|尚未|未|还没|尚缺|还缺|缺少|缺乏|缺失)(?:复测|复核|验证|测试|覆盖|核对)/u;
const paymentIntent = /(?:付费|付款|购买|订阅|续费)意愿|(?:用户|客户|顾客)[^。；，,]{0,20}(?:是否|会不会|愿不愿意|愿意|不愿意)[^。；，,]{0,20}(?:付费|付款|购买|订阅|续费)/u;
const missingPayment = /(?:缺少|缺乏|缺失|仍缺|还缺|尚缺|没有|未有|尚未|还没|未|待|不足|未验证|没(?:有)?验证)[^。；]{0,24}(?:付费|付款|购买|订阅|续费)意愿|(?:付费|付款|购买|订阅|续费)意愿[^。；]{0,24}(?:缺少|缺乏|缺失|仍缺|还缺|尚缺|没有|未有|尚未|还没|未|待|不足|未验证|没(?:有)?验证)|(?:用户|客户|顾客)[^。；]{0,20}(?:是否|会不会|愿不愿意|愿意|不愿意)[^。；]{0,20}(?:付费|付款|购买|订阅|续费)[^。；]{0,12}(?:缺少|缺乏|缺失|仍缺|还缺|尚缺|没有|未有|尚未|还没|未|待|不足|未验证|没(?:有)?验证)/u;
const recurringPayment = /(?:续费|持续(?:付费|付款|购买|订阅)|(?:持续|长期|再次)[^。；，,]{0,12}(?:付费|付款|购买|订阅|续费))/u;
const historyOrHypothesis = /(?:示例|例如|假设|如果|若|一旦|上次|之前|此前|历史|过去|曾经|讨论|讨论过|计划|建议|授权|权限|等待授权)/u;
const resolvedEvidence = /(?:已补齐|已经补齐|全部(?:完成|通过)|同题(?:已|已经)完成|对比(?:已|已经)完成|已有(?:同题|同条件|充分|足够).{0,12}(?:结果|证据|比较|对比))/u;
const noCompareNeeded = /(?:不需要比较|无需比较|不用比较|不必比较|无需对比|不用对比|不必对比)/u;

function clean(value: string) {
  return value.replace(/\s+/gu, " ").trim();
}

function explicitDecisionFocus(value: string, pattern: RegExp) {
  const text = clean(value);
  return Boolean(text && question.test(text) && pattern.test(text));
}

// A user may put the decision boundary in an inline condition, e.g. “如果只
// 看实际表现，哪款更好？”. That is still a current comparison request. The
// old whole-message history/hypothesis guard rejected it merely because it
// contained “如果”, even when the answer supplied a current comparison gap.
// Keep explicit historical/hypothetical or pause boundaries conservative, but
// do not let an incidental condition outside the actual question poison it.
const hardDecisionBoundary = /(?:示例|例如|假设|若|一旦|上次|之前|此前|历史|过去|曾经|讨论|讨论过|计划|建议|授权|权限|等待授权|只讨论|仅讨论|不做决定|不执行|暂停|停止)/u;

function blockedDecisionFocus(value: string) {
  const text = clean(value);
  // A pause boundary applies to the whole request, including when it is in a
  // sentence before a later comparison question.
  if (/(?:只讨论|仅讨论|不做决定|不执行|暂停|停止)/u.test(text)) return true;
  if (!historyOrHypothesis.test(text)) return false;
  // Keep question marks in each clause so a scoped “如果…哪款更好？” is
  // still recognized as the current decision question.
  const clauses = text.split(/[。！!；;\n]/u).map(clean).filter(Boolean);
  const questions = clauses.filter(clause => question.test(clause));
  if (!questions.length) return true;
  // A comparison question remains actionable only for the ordinary
  // “如果…哪款…” scope. Explicit past, discussion, hypothetical, or pause
  // wording anywhere in the request still blocks the hold.
  if (hardDecisionBoundary.test(text)) return true;
  return !questions.some(clause => question.test(clause)
    && compareFocus.test(clause) && !hardDecisionBoundary.test(clause));
}

function safeCurrentEvidence(progress: string) {
  const text = clean(progress);
  if (!text || historyOrHypothesis.test(text) || resolvedEvidence.test(text) || noCompareNeeded.test(text)) return "";
  return text;
}

function missingMeasurement(clause: string) {
  const testIndex = clause.search(measurement);
  if (testIndex < 0) return false;
  const basis = clause.match(new RegExp(`(?:${sameQuestion.source}|${sameCondition.source})`, "u"));
  if (!basis || basis.index === undefined) return false;
  const beforeBasis = clause.slice(0, basis.index);
  const betweenBasisAndTest = clause.slice(basis.index + basis[0].length, testIndex);
  const afterTest = clause.slice(testIndex + (clause.match(measurement)?.[0].length ?? 0));
  // Keep the gap tied to the explicit same-question/condition measurement.
  // Punctuation is already excluded by the caller's sentence clause, so an
  // unrelated deployment or page-status tail cannot satisfy this check.
  return missingMarker.test(beforeBasis)
    || missingMarker.test(betweenBasisAndTest)
    || missingMarker.test(afterTest);
}

function comparisonHold(progress: string, focus: string): EvidenceHold | undefined {
  if (!explicitDecisionFocus(focus, compareFocus)) return undefined;
  // Keep the basis local to the missing comparison clause. A completed
  // same-question test followed by an unrelated deployment blocker must not
  // become a missing-question hold, and same-condition evidence must never be
  // described as having answered the same questions.
  const clauses = progress.split(/[。！？；;，,\n]/u).map(clean).filter(Boolean);
  const basis = clauses.map(clause => {
    const hasComparisonGap = comparisonGap.test(clause) && /(?:比较|对比)/u.test(clause);
    if (!hasComparisonGap && !missingMeasurement(clause)) return undefined;
    const questionBasis = sameQuestion.test(clause);
    const conditionBasis = sameCondition.test(clause);
    if (questionBasis === conditionBasis) return undefined;
    return questionBasis ? "question" as const : "condition" as const;
  }).find(Boolean);
  if (!basis) return undefined;
  if (basis === "condition") {
    return {
      next: "先核对相同条件下的对比结果",
      reason: "缺少相同条件下的对比证据，先别选。",
      reply: "先别选。等两边都在相同条件下有结果，再看谁表现更好。",
      replyWhy: "还没有相同条件下的对比证据，先别急着选。",
    };
  }
  return {
    next: "先核对同一组题的对比结果",
    reason: "缺少同一组题的对比证据，先别选。",
    reply: "先别选。等两边都答过同一组题，再看谁表现更好。",
    replyWhy: "还没有同一组题的对比证据，先别急着选。",
  };
}

function scopeHold(progress: string, focus: string): EvidenceHold | undefined {
  if (!explicitDecisionFocus(focus, scopeFocus) && !explicitDecisionFocus(focus, compareFocus)) return undefined;
  if (!limitedScope.test(progress) || !pendingScope.test(progress)) return undefined;
  return {
    next: "先核对已验证和未复测的范围",
    reason: "只有局部结果，先别把它当成全部条件都成立。",
    reply: "先把结论限定在这次验证的范围，没复测的部分先不算通过。",
    replyWhy: "只有局部结果，先限定范围。",
  };
}

function investmentHold(progress: string, focus: string): EvidenceHold | undefined {
  if (!explicitDecisionFocus(focus, investmentFocus)
    || !paymentIntent.test(progress) || !missingPayment.test(progress)) return undefined;
  const ongoing = recurringPayment.test(progress);
  const willingness = ongoing ? "还不知道用户愿不愿意持续付费。" : "还不知道用户愿不愿意付费。";
  return {
    next: ongoing ? "先核对用户是否愿意持续付费" : "先核对用户是否愿意付费",
    reason: willingness,
    reply: ongoing ? "先确认用户愿不愿意持续付费。" : "先确认用户愿不愿意付费。",
    replyWhy: willingness,
  };
}

export function evidenceHold(progress: string, focus: string): EvidenceHold | undefined {
  const current = safeCurrentEvidence(progress);
  const decision = clean(focus);
  if (!current || !decision || noCompareNeeded.test(decision)) return undefined;
  const blocked = blockedDecisionFocus(decision);
  // The inline-condition exception is deliberately local to comparisonHold.
  // Scope and investment decisions keep the original strict history guard.
  if (!blocked) {
    const comparison = comparisonHold(current, decision);
    if (comparison) return comparison;
  }
  if (blocked || historyOrHypothesis.test(decision)) return undefined;
  return scopeHold(current, decision) || investmentHold(current, decision);
}

const choiceGapQuestion = /[？?]|^(?:是否|要不要|能否|可否|可不可以|哪(?:个|款|一)|谁|怎么选|选(?:择)?哪|值不值得)/u;
const choiceGapFocus = /(?:哪个|哪款|哪一个|选(?:择)?|采用|比较|对比|还是|怎么选|要不要|能否|可否|更(?:好|快|少|稳)|决定)/u;
const choiceGapBoundary = /(?:示例|例如|假设|如果|若|一旦|上次|之前|此前|历史|过去|曾经|引用|引述|讨论|只想记下|暂不执行|不做决定|不执行|暂停|停止|不要(?:给我)?(?:下一步)?建议|不需要建议|不要替我选)/u;
const choiceGapSensitive = /(?:密码|口令|凭据|密钥|令牌|token|secret|credential|authorization|bearer|api[_ -]?key)/iu;
const choiceGapCannot = /(?:现在|目前|暂时|还)?(?:不能|无法|不宜|没法|还不能)(?:直接)?(?:定|选|选择|决定|判断)|不能(?:定|选|选择|决定)|无法(?:定|选|选择|决定)/u;
const choiceGapRequest = /(?:先|再)?(?:补(?:齐|上)?|核对|确认|查清|找(?:到)?|拿到|看(?:看)?|补充).{0,28}(?:证据|记录|资料|数据|结果|条件|信息|说明|报告)|(?:证据|记录|资料|数据|结果|条件|信息|说明|报告).{0,28}(?:缺|补|核对|确认|查清|拿到)/u;
const choiceGapImpact = /(?:这(?:些|两|几)项|这些缺口|关键证据|缺口).{0,16}(?:会|能|将)?(?:改变|影响|决定|左右|关系到).{0,16}(?:选择|取舍|方案|决定|判断)|(?:改变|影响|决定|左右|取决于).{0,24}(?:选择|取舍|方案|决定|判断)/u;
const choiceGapMissing = /(?:缺少|缺乏|缺失|仍缺|还缺|尚缺|缺(?!口|字|陷|点)|没有|未有|尚未|还没|未|待|不足|不知道|不清楚)\s*(?:[:：])?\s*([^。！？!?；;\n]{2,80})/gu;
const choiceGapBadEvidence = /(?:缺字|缺陷|缺点|缺口|测试|实测|测量|运行|执行|部署|发布|修改|改动|安装|删除|清理|发送|提交|命令|脚本|路径|token|secret|密码|密钥)/iu;
const choiceGapResolved = /(?:已补齐|已经补齐|已(?:完成|通过|核实|验证|确认)|已经(?:完成|通过|核实|验证|确认)|已有(?:充分|足够|完整).{0,12}(?:记录|结果|证据)|不再缺|缺口已)/u;

function choiceGapClean(value: string) {
  return value.replace(/\r\n?/gu, " ").replace(/\s+/gu, " ").trim();
}

function choiceGapIsDirectFocus(value: string) {
  const text = choiceGapClean(value);
  return Boolean(text && choiceGapQuestion.test(text) && choiceGapFocus.test(text)
    && !choiceGapBoundary.test(text) && !choiceGapSensitive.test(text));
}

function choiceGapEvidence(answer: string) {
  const text = choiceGapClean(answer);
  if (!text || choiceGapSensitive.test(text) || historyOrHypothesis.test(text)
    || choiceGapResolved.test(text) || /(?:测试|实测|测量|运行|执行|部署|发布|修改|改动|安装|删除|清理|发送|提交)/u.test(text)) return "";
  if (!choiceGapCannot.test(text) || !choiceGapRequest.test(text) || !choiceGapImpact.test(text)) return "";
  const clauses = text.split(/[。！？!?；;\n]/u).map(choiceGapClean).filter(Boolean);
  const evidence: string[] = [];
  for (const clause of clauses) {
    choiceGapMissing.lastIndex = 0;
    for (const match of clause.matchAll(choiceGapMissing)) {
      const value = choiceGapClean(match[1] ?? "")
        .replace(/^(?:这(?:些|两|几)项|关键证据|证据|记录)\s*(?:是|为|包括)?\s*/u, "")
        .replace(/(?:等|之类)\s*$/u, "");
      if (!value || value.length > 42 || choiceGapBadEvidence.test(value)) continue;
      if (/(?:先|再|需要|应该|建议|可以).{0,12}(?:测试|实测|测量|运行|执行|修改|部署|发布)/u.test(value)) continue;
      evidence.push(value);
    }
  }
  const unique = [...new Set(evidence)];
  if (!unique.length || unique.some(item => choiceGapBadEvidence.test(item))) return "";
  const joined = unique.join("、");
  return joined.length <= 42 ? joined : "";
}

/**
 * Hold a direct choice only when the current assistant answer names missing,
 * choice-changing evidence and explicitly asks for records. This never picks
 * a winner and never turns the evidence gap into a measurement or edit task.
 */
export function choiceGap(answer: string, focus: string): EvidenceHold | undefined {
  if (!choiceGapIsDirectFocus(focus)) return undefined;
  const evidence = choiceGapEvidence(answer);
  if (!evidence) return undefined;
  return {
    next: `先核对${evidence}的现有记录`,
    reason: "缺少会改变选择的关键证据，先别定。",
    reply: `先别定。请核对${evidence}的现有记录，缺哪项就明说。`,
    replyWhy: "关键证据还没核实，先别替你选。",
  };
}
