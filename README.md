# Tabtab（Prompt Tab）

macOS 上的私人项目参谋。目标是切回任意对话后，10 秒内想起当初要解决什么、做到哪了、现在最值得做什么。

## 使用

在 **DeepSeek Harness 或 Codex** 的对话窗口按 **⌥Tab**，无需先点输入框。卡片显示主题、初衷、进度和此刻提醒。再按 **⌥Tab** 或 **Esc** 收起。中文组词时，第一次按 Esc 只取消组词。

每段对话有自己的便签。停止编辑 500 毫秒后自动保存，切换对话、收起卡片或退出时立即保存。已识别但还没有用户消息的对话也能记便签。

## 技术与隐私

- [Swift 宿主](shell/Sources/PromptTab/ActiveTargetDetector.swift)识别前台窗口和工作区。能定位输入框时，卡片贴近输入框，其他情况放在窗口右下方。卡片不修改草稿或剪贴板。
- [本机引擎](engine/src/precompute.ts)按应用和项目定位对话。Codex 只读主对话，结合最新名称、数据库标题和必要的可见文字消歧。无法确认时不猜最近一条，也不展示别的对话的便签。
- 便签按对话 ID 保存在 `~/.tabtab/notes/`。配置 AI 服务后，生成卡片时会向所选模型发送脱敏后的当前对话和便签节选。脱敏无法保证清除全部敏感信息。卡片优先读取本机缓存，生成超时或失败时不缓存失败结果。

## 构建与验证

需要 macOS 13+、Git、Swift 5.9+ 和 Bun 1.3+。首次运行 `./scripts/quickstart.sh --install-bun` 可补装 Bun、准备本机签名并启动应用。按引导授权辅助功能。

日常开发用 `make run`，测试用 `make test`，打包和查看签名用 `make app && make sign-status`。仅安装 Apple 命令行工具且缺少 XCTest 时，`make test` 会改跑 `PromptTabSelfCheck`。

[人工验收](docs/MANUAL_TEST.md) · [配置示例](config.example.json) · [MIT 许可](LICENSE)
