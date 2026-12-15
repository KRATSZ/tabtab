# Tabtab（Prompt Tab）

macOS 上的私人项目参谋。目标是切回任意对话后，10 秒内想起当初要解决什么、做到哪了、现在最值得做什么。

**目前的难点**　用户反馈找不到初衷、同项目不同对话容易混淆、建议太抽象。只有其他对话里的证据能改变眼前的判断时，才值得提起。没有新行动时可以不建议。最终由用户判断是否更省心、决定是否更好。

## 使用

在 Codex 或 DeepSeek Harness 的空白输入框按 **⌥ 空格**。0.8.2 起，认出当前对话后，顶部固定显示主题、为什么做和做到哪了。下方建议可独立使用。可查看依据或点「聊一聊」。需要回复时，点击建议或按 **⌥ Tab** 填入，由你发送。**Esc** 收起。已有草稿时优先续写。

## 技术与隐私

- Swift 宿主负责识别窗口、显示浮窗和填入。入口在 [Advisor.swift](shell/Sources/PromptTab/Advisor.swift)。填入会短暂使用系统剪贴板。
- Bun / TypeScript 引擎通过本机套接字接收请求。[advisor.ts](engine/src/advisor.ts) 组织判断，[advisor-purpose.ts](engine/src/advisor-purpose.ts) 提取初衷，[portfolio-history.ts](engine/src/portfolio-history.ts) 和 [portfolio.ts](engine/src/portfolio.ts) 读取并筛选跨对话记录。本地靠规则和关键词，不运行本地大模型。
- 云端可选。会话卡片优先读本机缓存，内容或提示词版本变化时，已配置的模型会收到脱敏后的当前对话节选。生成限时 8 秒，失败不缓存。在「设置 → AI 服务」配置后，讨论和续写可能发送脱敏的对话、项目或草稿片段。「云端判断时参考其他对话」默认关闭，开启后可能额外发送最多四条历史摘录并产生费用。脱敏无法保证清除全部敏感信息。

## 构建与验证

需要 macOS 13+、Git、Swift 5.9+ 和 Bun 1.3+。首次运行 `./scripts/quickstart.sh --install-bun` 可补装 Bun、准备本机签名并启动应用。按引导授权辅助功能和输入监控后重启。

日常开发用 `make run`，测试用 `make test`，打包用 `make app`。0.8.2 的 `card.read` 按项目、应用和已匹配的会话标识查找对话。仅安装 Apple 命令行工具且缺少 XCTest 时，`make test` 会改跑 `PromptTabSelfCheck`。实际切换、读懂所需时间、填入安全和建议采纳率仍需用户验证。

[人工验收](docs/MANUAL_TEST.md) · [配置示例](config.example.json) · [MIT 许可](LICENSE)
