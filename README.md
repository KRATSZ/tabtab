# Prompt Tab

Prompt Tab 是一个 macOS 菜单栏工具。切回已识别的 Git 项目时，窗口底部会显示一句当前进度和最多三条续做建议。点击建议切换选中项，聚焦 AI 输入框后用 **⌥Tab** 把建议贴入草稿。菜单里可切换为 **Tab** 独占模式。提交草稿由用户完成。

在已识别的 AI 输入框中打字并停顿 180 毫秒后，GhostBar 会显示可接在当前输入后的续写。用同一个快捷键追加这段文字。续写需要配置 API key。请求进行中或暂无续写时，快捷键在有打字前缀的情况下交还给前台应用。

## 架构

```mermaid
flowchart LR
    Git[Git 工作区] --> A[TypeScript / Bun 适配器]
    Logs[Claude Code / Codex JSONL] --> A
    Notes[progress.md / TODO.md] --> A
    A --> S[SecretScrubber]
    S --> P[后台预计算]
    P <-->|可选 BYOK| Cloud[OpenAI-compatible API]
    P --> Cache[内存缓存，按 repoPath]
    Cache <-->|JSON-RPC 2.0 / Unix Domain Socket| Shell[Swift 菜单栏宿主]
    Shell --> AX[AX / TTY 目标检测]
    Shell --> HUD[SwiftUI / NSPanel]
    Shell --> Paste[EventTap / 剪贴板回填]
```

两个进程通过 `~/Library/Application Support/PromptTab/engine.sock` 通信。socket 权限为 `0600`，每条 JSON-RPC 消息以换行分隔。宿主会连接现有引擎或按需启动 Bun，断线时在后续请求中重连。

`context.get` 立即返回 `ready` 与缓存简报，或返回 `pending` 并启动第一次计算。`context.watch` 开始监视会话、Markdown 和 Git 状态。文件变化轮询约 1.5 秒，检测后合并 3 秒的连续修改。刷新时继续使用已有缓存。简报包含 `status_line`、最多三条 `next_prompts` 和 `compact_brief`，其 UTF-8 字节上限为 300，作为常见字节级 tokenizer 的保守预算。`health` 用于连通性检测。

`complete.suggest` 接受 `repoPath` 和 `prefix`，返回 `suffix`。请求使用独立模型和流式响应，最多生成 60 tokens。缺少 API key、超过 1.5 秒或服务失败时返回空字符串。再次按键、切换焦点或应用时，宿主取消待发请求或关掉当前请求的 socket。引擎在同一个连接收到新续写请求或发现断开时中止旧请求。宿主丢弃过期回复。

## 运行

需要 macOS 13+、Swift 5.9+、Bun 1.3+ 和 Git。运行 XCTest 时，所选 Swift 工具链需要提供 XCTest。

```sh
make test
make run
```

`make test` 优先运行 XCTest。工具链没有 XCTest 时，运行无测试框架依赖的 `PromptTabSelfCheck`，也可在 `shell` 目录手动执行 `swift run PromptTabSelfCheck`。P0 的 Swift 测试在 XCTest 实际运行通过之前只算临时验收。

SwiftPM 自带的沙箱可能与外层沙箱冲突，因此 Makefile 默认设置 `SWIFT_FLAGS=--disable-sandbox`，可按环境覆盖。可通过 `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer make test` 选用完整 Xcode。

`make run` 启动菜单栏宿主，并为它指定当前源码目录的引擎脚本。如需单独启动引擎调试，使用 `make engine`。宿主退出后，单独的引擎可继续运行以保留缓存，直到该引擎进程退出。

首次运行后可以在 Prompt Tab 菜单里打开系统权限设置。

| 权限 | 用途 |
| --- | --- |
| 辅助功能 | 读取前台应用的窗口、文档、焦点和位置，并发送粘贴按键 |
| 输入监控 | 在可回填的 AI 输入框中读取按键，并在插入成功时拦截快捷键 |

在 **系统设置 → 隐私与安全性** 中授权系统提示列出的宿主或启动应用。开发构建的路径变化后，可能需要重新添加授权项并重启宿主。未取得所需权限时，快捷键保持原有行为。

## 配置

配置文件是 `~/Library/Application Support/PromptTab/config.json`。保存 API key 时，可用 `chmod 600` 限制该文件的访问。以下配置为示例，各字段均可省略。

```json
{
  "BASE_URL": "https://api.openai.com/v1",
  "API_KEY": "",
  "MODEL": "gpt-4o-mini",
  "COMPLETION_MODEL": "gpt-4o-mini",
  "desktopBundleIDs": ["com.openai.codex", "com.todesktop.230313mzl4w4u92"],
  "repositories": ["~/Projects/example"],
  "bunPath": "~/.bun/bin/bun",
  "engineEntry": "/absolute/path/to/PromptTab/engine/src/index.ts"
}
```

- `BASE_URL`、`API_KEY`、`MODEL` 可通过继承的同名环境变量覆盖。服务地址填写 API 根路径，需支持 `/chat/completions` 和 `response_format: {"type": "json_object"}`。无 key、请求失败或响应不符合结构时，使用 Git 和 TODO 生成本地简报。
- `COMPLETION_MODEL` 单独配置续写模型，默认 `gpt-4o-mini`，可用同名环境变量覆盖。服务需支持流式 `/chat/completions` 的 SSE 响应。
- `desktopBundleIDs` 用于替换 Codex 和 Cursor 的默认 bundle ID，例如应用的预览渠道。终端仍需通过独立的进程组检查。
- `repositories` 为只在窗口标题中暴露项目名的桌面客户端提供候选 Git 根路径。宿主也会用可访问的窗口文档路径、窗口标题和本机近期项目记录定位仓库。候选名称重复时静默。
- `bunPath` 与 `engineEntry` 可指定绝对路径。也可传入 `PROMPT_TAB_BUN` 与 `PROMPT_TAB_ENGINE`。默认会从 PATH、常见 Bun 安装目录和源码工作目录查找。

## 目标检测和数据范围

终端白名单包括 Terminal、iTerm2、Ghostty 和 WezTerm。宿主从控制 TTY 读取内核的前台进程组，要求组长和组内同 TTY 的进程均可识别为 Claude Code、Codex、Aider 或 OpenCode。普通 shell、Vim、无法确认的 TTY 和没有 Git 根的目录保持静默。若终端未通过 AX 暴露选中的 TTY，只在单窗口且仅关联一个 TTY 时启用。多标签、tmux、后台服务式终端和自定义 CLI 包装器可能无法识别。桌面应用的回填依赖 AX 暴露的 AI 输入提示，界面版本或语言差异可能影响匹配。

上下文包括 Git 分支、工作区状态和 diff 统计，最近会话的用户／助手文本，以及两份 Markdown 的受限片段。引擎跳过 `.env*`，在发送上下文前过滤常见凭证格式和高熵长串。脱敏属于启发式过滤。启用 BYOK 后，过滤后的项目内容会发送到配置的服务，服务商的数据保留规则适用。

续写用的单行环形缓冲区最多保存 512 个字符，仅驻留在内存中。回车、Esc、焦点或应用切换会清空；密码框和启用了 macOS 安全输入的应用不会记录按键。续写模型收到缓存的 `compact_brief`、当前前缀和同一仓库最近至多三条例句，所有字段先脱敏。例句来自 `feedback.record` 的有界内存队列，通过 `{ "repoPath": "/absolute/path", "prompt": "历史例句" }` 提供。按键缓冲区和例句不会写入日志或磁盘。

粘贴通过短暂替换系统剪贴板完成。宿主先备份全部条目和类型，然后只模拟 ⌘V，约 450 毫秒后恢复。期间检测到新复制操作时会保留后者。延迟读取剪贴板的应用可能错过回填，系统剪贴板历史工具也可能记录短暂出现的草稿。

[路线图](docs/ROADMAP.md) · [MIT License](LICENSE)
