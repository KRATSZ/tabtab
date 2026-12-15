export type UserCheck = { reply: string; replyWhy: string };

const observationVerb = /^(?:请先|先|优先|建议先|需要先|可以先|请)?\s*(?:测试|实测|复测|测|验证|检查|核对|查看)\s*(?:一下)?\s*(.+)$/u;
const pendingMarker = /(?:尚未|还没|仍未|未(?:完成|做|测|测试|实测|验证|检查|核对)|没有(?:完成|测|测试|实测|验证|检查|核对)|待(?:测|测试|验证|检查|核对)|漏测|缺少(?:测试|实测|验证|检查|核对))/u;
const evaluationMarker = /(?:看看|看下|看一下|评估|判断|确认|验证|检查|测一下|测测|试试)/u;
const evaluationPredicate = /(?:有没有|是否|能不能|可不可以|会不会|有无|值不值得|能否|是否能|是否会)/u;
const sensitive = /(?:密码|口令|凭据|密钥|令牌|token|credential|secret|授权|权限)/iu;
const quotedOrDiscussion = /(?:```|^>\s|引用|示例|例如|讨论|授权|权限|等待授权)/imu;
const unsafeObservation = /(?:运行|执行|修改|改动|部署|发布|写入|保存|删除|提交|安装|发送|填入|输入)/u;
const suggestionSignal = /(?:建议|推荐|回复)/u;
const scopePattern = /(?:^|[在对把给及与]|打开|查看|针对|用)\s*((?:两个|两项|两套|两类|各个|每个)[^，。！？!?\n]{0,18}?(?:项目|窗口|方案|对象|场景|页面))/u;
const requirementLead = /(?:要求|希望|想要|需要|务必|重点是|目标是|希望能|要求做到)/u;
const experienceSignal = /(?:交互|操作|使用体验|使用流程|流程|界面|页面|窗口|按钮|点击|输入|导航|表单)/u;
const smoothSignal = /(?:流畅|顺畅|不卡顿|不卡|顺利)/u;
const negatedSmooth = /(?:不(?:要求|需要|希望)|无需|不用|无须)(?:[^。！？!?\n]{0,12})?(?:流畅|顺畅|不卡顿|不卡|顺利)/u;
const priorGoal = /(?:之前|先前|原来|原先|旧的|过去的)\s*(?:的\s*)?(?:目标|要求|标准)/u;
const unrelatedExperience = /(?:视频|播放|不相干|无关|不相关)/u;

function clean(value: string) {
  return value.replace(/\s+/gu, " ").trim();
}

function clauses(value: string) {
  return clean(value).split(/[。！？!?;；\n]/u).map(clean).filter(Boolean);
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function testSubject(next: string) {
  const line = clean(next).replace(/^(?:下一步|接下来)\s*[：:]\s*/u, "");
  const match = line.match(observationVerb);
  const subject = clean(match?.[1] ?? "").replace(/[。！？!?]+$/u, "");
  if (!subject || subject.length > 32 || /[，,；;。！？!?]/u.test(subject)) return "";
  if (unsafeObservation.test(subject) || /(?:以及|并且|同时|另外|还有|和|与)/u.test(subject)) return "";
  return subject;
}

function pendingFor(subject: string, progress: string) {
  const escaped = escapeRegExp(subject);
  const subjectPattern = new RegExp(escaped, "u");
  return clauses(progress).some(clause => {
    if (!subjectPattern.test(clause) || !pendingMarker.test(clause)) return false;
    return new RegExp(`${escaped}[^。！？!?，,；;]{0,28}${pendingMarker.source}`, "u").test(clause)
      || new RegExp(`${pendingMarker.source}[^。！？!?，,；;]{0,28}${escaped}`, "u").test(clause);
  });
}

function evaluationGoal(focus: string) {
  const text = clean(focus);
  if (!text || sensitive.test(text) || quotedOrDiscussion.test(text)) return;
  const parts = clauses(text);
  const candidates = parts.filter(part => evaluationPredicate.test(part)
    && (evaluationMarker.test(part) || /[？?]/u.test(part)));
  if (candidates.length !== 1) return;
  const candidate = candidates[0];
  const predicates = [...candidate.matchAll(new RegExp(evaluationPredicate.source, "gu"))];
  if (predicates.length > 1 && /(?:同时|另外|以及|并且)/u.test(candidate)) return;
  const marker = [...candidate.matchAll(new RegExp(evaluationMarker.source, "gu"))].at(-1);
  const goal = clean((marker ? candidate.slice((marker.index ?? 0) + marker[0].length) : candidate)
    .replace(/[？?。！!]+$/gu, ""));
  if (!goal || goal.length > 56 || !evaluationPredicate.test(goal) || unsafeObservation.test(goal)) return;
  // “有价值” is not enough to invent a recommendation target. The user must
  // have explicitly referred to a suggestion/recommendation/reply.
  if (valueGoal(goal) && !suggestionSignal.test(goal)) return;
  const scopes = [...text.matchAll(new RegExp(scopePattern.source, "gu"))]
    .map(match => clean(match[1])).filter(Boolean);
  if (scopes.length > 1) return;
  return { goal, scope: scopes[0] ?? "" };
}

function valueGoal(goal: string) {
  return /(?:价值|有用|有价值|帮上|帮助|决定|判断)/u.test(goal);
}

function experienceGoal(focus: string) {
  const text = clean(focus);
  if (!text || sensitive.test(text) || quotedOrDiscussion.test(text)
    || negatedSmooth.test(text) || priorGoal.test(text) || unrelatedExperience.test(text)) return;
  const parts = clauses(text);
  const candidates = parts.filter(part => requirementLead.test(part)
    && experienceSignal.test(part) && smoothSignal.test(part));
  if (candidates.length !== 1) return;
  const candidate = candidates[0];
  if (/(?:同时|另外|以及|并且|还要|也要)/u.test(candidate)
    || valueGoal(candidate) || evaluationPredicate.test(candidate)) return;
  if (parts.some(part => part !== candidate
    && (requirementLead.test(part) || smoothSignal.test(part)
      || valueGoal(part) || evaluationPredicate.test(part)))) return;
  return { goal: candidate };
}

function isExperienceSubject(subject: string) {
  return experienceSignal.test(subject) && !unrelatedExperience.test(subject);
}

function relatedToFocus(subject: string, intent: { goal: string; scope: string }, focus: string) {
  if (focus.includes(subject) || intent.goal.includes(subject)) return true;
  // A value question about an explicitly named suggestion can fill in a
  // pending UI/window check, but never an arbitrary implementation object.
  const userVisibleSubject = /(?:窗口|浮窗|界面|页面|入口|回复|建议|推荐|结果|输出|交互|点击|按钮|卡片|提示)/u;
  return Boolean(intent.scope && valueGoal(intent.goal) && suggestionSignal.test(intent.goal)
    && userVisibleSubject.test(subject));
}

/**
 * Completes a bounded observation reply from the current user's evaluation
 * criterion. It never treats the user's criterion as a passed result.
 */
export function userCheck(next: string, progress: string, focus: string): UserCheck | undefined {
  const subject = testSubject(next);
  if (!subject || !pendingFor(subject, progress)) return;
  const experience = experienceGoal(focus);
  if (experience) {
    if (!isExperienceSubject(subject)) return;
    const reply = smoothSignal.test(experience.goal) && /(?:不卡顿|不卡)/u.test(experience.goal)
      ? "先在实际窗口里走一遍，有卡顿就告诉我卡在哪一步。"
      : "先在实际窗口里走一遍，看看哪一步不顺手。";
    return {
      reply,
      replyWhy: "实际窗口还没测，得看操作时哪一步不顺。",
    };
  }
  const intent = evaluationGoal(focus);
  if (!intent) return;
  if (!intent.scope && valueGoal(intent.goal)) return;
  if (!relatedToFocus(subject, intent, clean(focus))) return;
  const location = intent.scope ? `在${intent.scope}的` : "";
  const reply = valueGoal(intent.goal)
    ? `先${location}${subject}各看一条建议，说说它帮你做了什么决定。没帮上就直说。`
    : intent.scope
      ? `先${location}${subject}看结果，确认${intent.goal}。`
      : `先看${subject}结果，确认${intent.goal}。`;
  const compiled = /(?:编译|构建)[^。！？!?]{0,12}(?:通过|成功|完成)/u.test(progress);
  const replyWhy = valueGoal(intent.goal) && compiled
    ? "窗口还没试过，光看编译结果看不出建议有没有用。"
    : `${subject}还没测，得看实际结果。`;
  return { reply, replyWhy };
}
