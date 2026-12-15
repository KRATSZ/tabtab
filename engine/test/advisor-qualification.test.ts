import { expect, test } from "bun:test";
import { readAdvisorTurn } from "../src/advisor-turn";

test("a completed narrow run keeps the adjacent broader-scope check", () => {
  const result = readAdvisorTurn([
    "已完成小范围运行。",
    "尚缺不同范围复核。",
  ].join("\n"), "运行结果");

  expect(result.progress).toContain("已完成小范围运行");
  expect(result.progress).toContain("尚缺不同范围复核");
  expect(result.progress.length).toBeLessThanOrEqual(68);
});

test("preliminary evidence keeps a non-generalization limit", () => {
  const result = readAdvisorTurn([
    "初步证据已形成。",
    "不能推论整体。",
  ].join("\n"), "证据结果");

  expect(result.progress).toContain("初步证据已形成");
  expect(result.progress).toContain("不能推论整体");
});

test("a short same-topic usefulness assessment stays beside its limitation", () => {
  const result = readAdvisorTurn([
    "开始对我有用了，但还没好到值得你日常依赖。",
    "当前只能证明部分功能有用，不能据此判断已适合日常依赖或替换旧版。",
  ].join("\n"), "新版参谋是否替换日用版？");

  expect(result.progress).toContain("开始对我有用了");
  expect(result.progress).toContain("不能据此判断");
  expect(result.progress).not.toContain("所以先不换");
});

test("a long limitation keeps the concrete reason instead of cutting its condition", () => {
  const result = readAdvisorTurn([
    "开始对我有用了，但还没好到值得你日常依赖。",
    "当前只能证明部分功能有用，不能据此判断已适合日常依赖或替换旧版，因为新版还没有经过真实桌面切换验证，也没有连续几天在不同项目里使用，也没有明确的复评记录。",
  ].join("\n"), "新版参谋是否替换日用版？");

  expect(result.progress).toContain("不能据此判断");
  expect(result.progress).toContain("真实桌面切换验证");
  expect(result.progress).not.toContain("连续几天在不同项目里使用");
  expect(result.progress.length).toBeLessThanOrEqual(84);
});

test("a distant qualified pair beats the generic opening without taking an unrelated tail", () => {
  const result = readAdvisorTurn([
    "开始对我有用了，但还没好到值得你日常依赖。",
    "这里的说明没有形成新的结果。",
    "新版尚未替换旧版。真实桌面切换仍未验证。",
    "另一项检查尚未核对。",
  ].join("\n"), "新版参谋是否替换日用版？");

  expect(result.progress).toContain("新版尚未替换旧版");
  expect(result.progress).toContain("真实桌面切换仍未验证");
  expect(result.progress).not.toContain("另一项检查");
});

test("a later bare success does not erase an earlier qualification", () => {
  const result = readAdvisorTurn([
    "导出仍需授权。",
    "导出已通过。",
  ].join("\n"), "导出结果");

  expect(result.progress).toContain("导出仍需授权");
  expect(result.progress).toContain("导出已通过");
});

test("only an explicit same-subject recovery can replace the limitation", () => {
  const result = readAdvisorTurn([
    "导出仍需授权。",
    "导出复测已恢复。",
  ].join("\n"), "导出结果");

  expect(result.progress).toContain("导出复测已恢复");
  expect(result.progress).not.toContain("仍需授权");
});

test("a reviewed delivery stays beside its limited verification scope", () => {
  const result = readAdvisorTurn([
    "交付文稿已经完成，审阅者已复核。",
    "测量结论只适用于一次运行，更大范围复测仍待补。",
  ].join("\n"), "交付是否可依赖？");

  expect(result.progress).toContain("交付文稿已经完成");
  expect(result.progress).toContain("更大范围复测仍待补");
});

test("a bounded one-pair conclusion stays with delivery and the pending broader recheck", () => {
  const result = readAdvisorTurn([
    "交付文稿已经完成，审阅者已复核。",
    "完整搜树的结论限定为一次配对。",
    "更大范围完整搜树和干净环境复测仍待补。",
  ].join("\n"), "论文文稿可以交付了吗？");

  expect(result.progress).toContain("交付文稿已经完成");
  expect(result.progress).toContain("结论限定为一次配对");
  expect(result.progress).toContain("干净环境复测仍待补");
});

test("a delivery question keeps one-run evidence and the fresh-environment hold", () => {
  const result = readAdvisorTurn(
    "新版报告已完成并审阅。目前只有一次结果可用。不同负载和全新环境尚未复测。",
    "季度报告可以交付了吗？",
  );

  expect(result.progress).toContain("新版报告已完成并审阅");
  expect(result.progress).toContain("只有一次结果可用");
  expect(result.progress).toContain("全新环境尚未复测");
});

test("an early research decision and a later unverified condition stay distinct", () => {
  const result = readAdvisorTurn([
    "应该先调研再决定。",
    "已经查了 12 份资料。",
    "是否愿意持续采用还没有验证。",
  ].join("\n"), "先调研还是直接开发？");

  expect(result.proposal).toContain("先调研再决定");
  expect(result.progress).toContain("查了 12 份资料");
  expect(result.progress).toContain("还没有验证");
});

test("the corrected F08 table failure remains attributable", () => {
  const result = readAdvisorTurn([
    "| 测试项目 | 结果 |",
    "| --- | --- |",
    "| 切回后恢复上次回答 | ❌ |",
  ].join("\n"), "切回对话后是否恢复上次回答？");

  expect(result.progress).toContain("失败");
  expect(result.progress).toContain("切回后恢复上次回答");
});

test("a cleanup result keeps the unverified rerun boundary", () => {
  const result = readAdvisorTurn([
    "旧轮次已清理，实测多出约 12 GB，现在约有 18 GB 可用。",
    "锁文件和两个下载包的版本记录已保留。",
    "以后要重跑这个工具，需要恢复固定版本，这次未能实测重新下载。",
  ].join("\n"), "清理后能否恢复？");

  expect(result.progress).toContain("旧轮次已清理");
  expect(result.progress).toContain("未能实测重新下载");
});

test("a long recovery limitation keeps the quantified cleanup result", () => {
  const result = readAdvisorTurn([
    "旧批次已清理，实测多出约 123.45 GB，现在约有 678.90 GB 可用。",
    "锁文件和下载包的版本记录已保留。",
    "以后要重跑这个工具，需要恢复固定版本，这次未能实测重新下载，另一个引擎还因无法联网取包未通过。",
  ].join("\n"), "清理后能否恢复？");

  expect(result.progress).toContain("123.45 GB");
  expect(result.progress).toContain("未能实测重新下载");
  expect([...result.progress].length).toBeLessThanOrEqual(68);
});

test("a conditional verification fact keeps its prerequisite and action together", () => {
  const result = readAdvisorTurn([
    "等 2 份交接文件生成并确认版本后，我们就可以核验 Mac 端与代理之间的连接能力是否稳定并记录异常情况。",
    "目前我还没有连接 Windows 或真机。",
  ].join("\n"), "连接能力是否已经核验？");

  expect(result.progress).toContain("等 2 份交接文件生成并确认版本后");
  expect(result.progress).toContain("核验 Mac 端与代理之间的连接能力");
  expect(result.progress).toContain("目前我还没有连接 Windows 或真机");
});

test("a limited review keeps the unverified offline recovery check", () => {
  const result = readAdvisorTurn([
    "本轮仅核查了两个软件。",
    "下载包的版本记录已列出，供离线复现时使用。",
    "离线复现会用到这份包，这次没能核实发布端是否还能下载到完全相同的版本。",
  ].join("\n"), "这轮核查是否足够？");

  expect(result.progress).toContain("本轮仅核查了两个软件");
  expect(result.progress).toContain("没能核实");
});

test("an unverified check from another topic does not attach to the current result", () => {
  const result = readAdvisorTurn([
    "本轮仅核查了两个软件。",
    "另一个项目的资料（下载内容）。",
    "这次没能核实发布端是否还能下载到完全相同的版本。",
  ].join("\n"), "这轮核查是否足够？");

  expect(result.progress).toContain("本轮仅核查了两个软件");
  expect(result.progress).not.toContain("没能核实");
});

test("a long opening example does not crowd out later evaluation limits", () => {
  const result = readAdvisorTurn([
    "现有离线接口和原有规则的对照流程已经整理完成，示例输入也能跑通，结果可以帮助我们比较两种方案的表现和后续取舍；现阶段只说明输入链路已通。",
    "正式评测尚未完成。",
    "目前还没有证明它稳定超过原来的强规则。",
  ].join("\n"), "学习模型是否该替换强规则？");

  expect(result.progress).toContain("正式评测尚未完成");
  expect(result.progress).toContain("还没有证明它稳定超过原来的强规则");
});
