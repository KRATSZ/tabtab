export type AdvisorFollowupContext = {
  available: boolean;
  progress?: string;
  next?: string;
  reason?: string;
  history?: string;
};

export type AdvisorFollowupResult = {
  answer: string;
  analyzed: true;
  next?: string;
  reply?: string;
  replyWhy?: string;
  reason?: string;
  nextSource?: string;
  replySource?: string;
};

const pauseAnswer = "这条建议先放一放。";
const noBasis = "我现在没有足够的本地依据说明为什么先做这个。";
const pauseCommand = /^(?:先别做了?|先别继续|先不做(?:决定)?|先不继续|暂停(?:一下|下)?|先停(?:一下|下)?|停止当前建议|(?:这|该)条建议先放一放|(?:这|该)个建议先放一放|我不同意(?:，|,)?先(?:停|暂停)(?:一下|下)?|先放一放)$/u;
const questionLead = /^(?:为什么|为何|依据(?:是什么|呢)?|理由(?:是什么|呢)?|凭什么|为什么先做这个)(?:[？?])?$/u;
const questionLike = /(?:[？?]|^(?:是否|要不要|能否|能不能|怎么|如何|为什么|为何|凭什么|如果|假如|要是|万一|除非|可能|也许))/u;
const quoted = /["'“”「」『』`]|(?:引用|引述|示例|例如|上次|之前|此前|历史|有人说|他说|她说)/u;
const projectEdit = /(?:愿景|目标|初衷|路线图|项目记忆|项目资料|README|保存|写入|更新|改成|改为|记录|设为|配置)/iu;
const subItem = /^(?:暂停|停止|先别做|先不做)\s*(?:这个|该|某个)?(?:子项|功能|步骤|任务|发布|部署|安装|测试|导出|报告|模块|按钮|文件|版本|项目|应用|软件|服务|命令)/u;
const genericLocal = /^(?:现在还不好判断|我还没(?:看到|找到)|我还看不出|上次(?:有了结果|只问了|有回复)|还没(?:找到|看出)|没有(?:明确|足够)|暂无|未知|我还不知道|项目里已经写了下一步)/u;
const resumeLead = /^(?:决定(?:[：: ]|(?=[\p{Script=Han}])|$)|我(?:决定|同意|要|想|希望|需要)|继续|恢复|重新|改(?:成|为)|更新|保存|写入|记录|采用|换成|请|帮我|先(?:做|查|核对|验证|检查|整理|看|试|确认)|直接|开始|接着)/u;
const resumeNegation = /^(?:不要|不(?:要|能|想|再)|没|未|不是|如果|假如|要是|万一|除非|可能|也许|我(?:不同意|不想|不要|不能))/u;

function normalized(text: string) {
  return text.trim().replace(/[。！!]+$/u, "").replace(/\s+/gu, " ");
}

export function isAdvisorPauseCommand(text: string) {
  const value = normalized(text);
  if (!value || value.length > 32 || questionLike.test(value) || quoted.test(value)
    || projectEdit.test(value) || subItem.test(value)) return false;
  return pauseCommand.test(value);
}

function isResumeSignal(text: string) {
  const value = normalized(text);
  if (!value || isAdvisorPauseCommand(value) || questionLike.test(value) || quoted.test(value)
    || resumeNegation.test(value) || /^(?:我)?决定[：: ]*(?:暂停|停止|先别|先不)/u.test(value)) return false;
  return resumeLead.test(value);
}

function historyWasPaused(history = "") {
  let paused = false;
  for (const line of history.split(/\n/gu)) {
    const match = line.match(/^(我|参谋)\s*[：:]\s*(.*)$/u);
    if (!match) continue;
    const value = match[2].trim();
    if (match[1] === "我") {
      if (isAdvisorPauseCommand(value)) paused = true;
      else if (isResumeSignal(value)) paused = false;
    }
    else if (value === pauseAnswer) paused = true;
  }
  return paused;
}

function concrete(value: string | undefined) {
  const clean = value?.trim() ?? "";
  return Boolean(clean && clean.length >= 3 && !genericLocal.test(clean));
}

function localWhy(context: AdvisorFollowupContext): AdvisorFollowupResult {
  const paused = historyWasPaused(context.history);
  const reason = concrete(context.reason) ? context.reason!.trim() : "";
  const progress = concrete(context.progress) ? context.progress!.trim() : "";
  const answer = paused
    ? "你刚才说先放一放，我就不接着推荐了。"
    : reason || progress || noBasis;
  if (paused) return {
    answer, analyzed: true, next: "", reply: "", replyWhy: "", reason: "",
    nextSource: "paused", replySource: "local",
  };
  if (!reason && !progress) return { answer, analyzed: true, reply: "", replyWhy: "", replySource: "local" };
  return { answer, analyzed: true };
}

export function advisorFollowup(text: string, context: AdvisorFollowupContext): AdvisorFollowupResult | undefined {
  if (isAdvisorPauseCommand(text)) return {
    answer: pauseAnswer, analyzed: true, next: "", reply: "", replyWhy: "", reason: "",
    nextSource: "paused", replySource: "local",
  };
  if (!questionLead.test(normalized(text)) || context.available) return undefined;
  return localWhy(context);
}
