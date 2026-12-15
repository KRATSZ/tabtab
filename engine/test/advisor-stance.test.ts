import { expect, test } from "bun:test";
import { readAdvisorTurn } from "../src/advisor-turn";

test("extracts a recommendation and its direct reason for a choice question", () => {
  expect(readAdvisorTurn(
    "我的建议是先不换搜索引擎。因为新版的查询延迟反而更高。",
    "要不要换搜索引擎？",
  ).stance).toEqual({
    view: "先不换搜索引擎。",
    why: "因为新版的查询延迟反而更高。",
  });
  expect(readAdvisorTurn(
    "我建议先保留本地索引，因为断网时还能搜索。",
    "请判断",
  ).stance).toEqual({
    view: "先保留本地索引。",
    why: "因为断网时还能搜索。",
  });
});

test("supports inclination and a conclusion without changing progress or proposal", () => {
  const inclined = readAdvisorTurn("我更倾向本地索引，因为断网时还能搜索。", "本地索引还是云同步？");
  expect(inclined.stance).toEqual({
    view: "更倾向本地索引。",
    why: "因为断网时还能搜索。",
  });
  expect(inclined.progress).toBe("");
  expect(inclined.proposal).toBe("");

  expect(readAdvisorTurn("我的看法：我更偏向方案 A，因为成本更低。", "现在选哪个方案？").stance).toEqual({
    view: "更偏向方案 A。",
    why: "因为成本更低。",
  });

  const conclusion = readAdvisorTurn("结论：暂不采用云同步，因为隐私评审尚未完成。", "是否采用云同步？");
  expect(conclusion.stance).toEqual({
    view: "暂不采用云同步。",
    why: "因为隐私评审尚未完成。",
  });
  expect(conclusion.progress).toBe("");
});

test("keeps a direct reason on the following sentence or same-section line", () => {
  expect(readAdvisorTurn([
    "我的建议是先保留本地索引。",
    "理由是断网时仍然可以搜索。",
  ].join("\n"), "本地索引和云同步怎么选？").stance).toEqual({
    view: "先保留本地索引。",
    why: "理由是断网时仍然可以搜索。",
  });
});

test("does not duplicate a reason connector when the source says 原因是因为", () => {
  expect(readAdvisorTurn("结论：采用方案 A。原因是因为成本更低。", "现在选哪个方案？").stance).toEqual({
    view: "采用方案 A。",
    why: "原因是成本更低。",
  });
});

test("does not extract without an explicit judgment request or direct reason", () => {
  expect(readAdvisorTurn(
    "我的建议是先不换搜索引擎。因为新版的查询延迟反而更高。",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "我的建议是先不换搜索引擎。新版的查询延迟反而更高。",
    "要不要换搜索引擎？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "我建议选择 A，因为它更快。",
    "请判断 B 是否发布？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "我的建议是先不换搜索引擎。因为新版的查询延迟反而更高。",
    "本地索引还是云同步？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "搜索引擎已经换了，因为新版查询更快。",
    "是否已经换了搜索引擎？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "已经更换了主题，因为新版更好。",
    "要不要更换主题？",
  ).stance).toBeUndefined();
});

test("rejects history, examples, multiple alternatives, commands and sensitive content", () => {
  expect(readAdvisorTurn(
    "历史：我的建议是先不换搜索引擎，因为新版的查询延迟更高。",
    "要不要换搜索引擎？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "例如可以选本地索引或者云同步，因为两者各有优点。",
    "本地索引还是云同步？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "我的建议是选本地索引还是云同步，因为断网时还能搜索。",
    "本地索引还是云同步？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "请执行发布，因为现在需要上线。",
    "是否发布？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "我的建议是先不换密码，因为旧口令已经泄露。",
    "要不要换密码？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "如果改用本地索引，因为断网时还能搜索。",
    "本地索引还是云同步？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "另一方案采用本地索引，因为断网时还能搜索。",
    "本地索引还是云同步？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "需要选择本地索引，因为断网时还能搜索。",
    "本地索引还是云同步？",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn([
    "我的建议是选本地索引，因为断网时还能搜索。",
    "建议选云同步，因为联网时更方便。",
  ].join("\n"), "本地索引还是云同步？").stance).toBeUndefined();
});

test("respects an explicit no-decision boundary and preserves negative conditions", () => {
  expect(readAdvisorTurn(
    "我的建议是先不换搜索引擎，因为新版查询延迟更高。",
    "只讨论选项，暂不做判断。",
  ).stance).toBeUndefined();
  expect(readAdvisorTurn(
    "我的建议是不要继续投入，因为正式环境还没有回执。",
    "是否继续投入？",
  ).stance).toEqual({
    view: "不要继续投入。",
    why: "因为正式环境还没有回执。",
  });
});

test("keeps a contrastive choice actionable while respecting a bare no-choice stop", () => {
  expect(readAdvisorTurn(
    "我的建议是选方案 B，因为成本更低。",
    "不选择方案 A，选方案 B。",
  ).stance).toEqual({
    view: "选方案 B。",
    why: "因为成本更低。",
  });
  expect(readAdvisorTurn(
    "我的建议是选方案 B，因为成本更低。",
    "先不选择，马上实测。",
  ).stance).toBeUndefined();
});

test("keeps a conclusion's blocking choice while ignoring a later unreasoned proposal", () => {
  const answer = [
    "结论：目前不能选 B，中文字体缺字是硬阻塞；两者也都缺同一数据集和打印机实测。",
    "我的建议：先修好 B 的字体缺字，并用同一数据集实测 A/B，再决定；不要把 A 的稳定性当成已经胜出。",
  ].join(" ");
  expect(readAdvisorTurn(answer, "A 和 B 选哪个？").stance).toEqual({
    view: "目前不能选 B。",
    why: "中文字体缺字是硬阻塞，两者也都缺同一数据集和打印机实测。",
  });
});

test("replays the complete synthetic decision answers without duplicate result leads", () => {
  const syncAnswer = [
    "结果：同一组离线脚本中，WebSocket 延迟低但重连后出现 2 次重复写入；长轮询较慢且未出现重复写入。",
    "我的建议：反对现在把 WebSocket 作为 beta 默认方案，先选长轮询；WebSocket 等幂等保护修复并重测。",
    "理由：当前目标先保证不丢数据，重复写入的原因还没有解释。",
  ].join("\n");
  const syncFocus = "我们要决定 WebSocket 和长轮询哪个进入 beta。我让两者跑过同一组离线断网脚本：WebSocket 延迟低，但断线重连后有 2 次重复写入；长轮询慢一些，重复写入为 0。请给独立建议，必要时反对其中一个。";
  const sync = readAdvisorTurn(syncAnswer, syncFocus);
  expect(sync.progress).toBe("结果：同一组离线脚本中。理由：当前目标先保证不丢数据，重复写入的原因还没有解释。");
  expect(sync.progress.match(/结果：同一组离线脚本中。/gu)).toHaveLength(1);

  const reportAnswer = [
    "结论：目前不能选 B，中文字体缺字是硬阻塞；两者也都缺同一数据集和打印机实测。",
    "我的建议：先修好 B 的字体缺字，并用同一数据集实测 A/B，再决定；不要把 A 的稳定性当成已经胜出。",
    "理由：打印可读性和同题实测是当前决定的关键缺口。",
  ].join("\n");
  const reportFocus = "PDF 导出方案 A/B 哪个值得继续？A 的排版稳定但耗时 8 秒，B 快约 2 秒却有中文字体缺字；两者还没有用同一数据集和打印机实测。请独立判断。";
  const report = readAdvisorTurn(reportAnswer, reportFocus);
  expect(report.stance).toEqual({
    view: "目前不能选 B。",
    why: "中文字体缺字是硬阻塞，两者也都缺同一数据集和打印机实测。",
  });
  expect(report.progress).toContain("目前不能选 B");
  expect(report.progress).toContain("中文字体缺字是硬阻塞");
});

