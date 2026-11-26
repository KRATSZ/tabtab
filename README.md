# Prompt Tab

Prompt Tab 是一个 macOS 菜单栏工具。切回已识别的 Git 项目时，窗口底部会显示一句当前进度和最多三条续做建议。点击建议切换选中项，聚焦 AI 输入框后用 **⌥Tab** 把建议贴入草稿。菜单里可切换为 **Tab** 独占模式。提交草稿由用户完成。

在已识别的 AI 输入框中打字并停顿 180 毫秒后，GhostBar 会显示可接在当前输入后的续写。用同一个快捷键追加这段文字。续写需要配置 API key。请求进行中或暂无续写时，快捷键在有打字前缀的情况下交还给前台应用。

在激活的 AI 输入框开头或空格之后键入 `/` 或 `$`，GhostBar 会显示提示词库。可继续键入查询词，用 **↑/↓** 选择，用 **⌥Tab** 或独占模式下的 **Tab** 替换刚键入的触发符和查询词，用 **Esc** 关闭列表。回填通过粘贴完成，由用户决定何时提交。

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
    Files[Skills / Commands / Templates] --> Library[提示词库]
    Habits[(SQLite 使用习惯)] --> Library
    Habits --> Complete[续写例句]
    Cache <-->|JSON-RPC 2.0 / Unix Domain Socket| Shell[Swift 菜单栏宿主]
    Library --> Shell
    Shell --> Habits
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

P0–P2 的 Swift 用例已通过 XCTest 验证。`make test` 运行 Bun 测试，并在检测到 XCTest 时运行 `swift test`。任一测试失败时，`make test` 返回非零。只有工具链缺少 XCTest 时，才使用覆盖同一组用例的 `PromptTabSelfCheck`。也可在 `shell` 目录手动执行 `swift run PromptTabSelfCheck`。

SwiftPM 自带的沙箱可能与外层沙箱冲突，因此 Makefile 默认设置 `SWIFT_FLAGS=--disable-sandbox`，可按环境覆盖。Xcode 装在非标准位置时，将 `DEVELOPER_DIR` 设为该应用包内的 `Contents/Developer`。此设置只对这次命令及其子进程生效。

```sh
DEVELOPER_DIR="$HOME/Downloads/Xcode.app/Contents/Developer" make test
```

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

## 提示词库

| 来源 | 触发符 | 回填内容 |
| --- | --- | --- |
| `~/.codex/skills/<skill>/SKILL.md` | `$` | `$name`，从 YAML frontmatter 读取 `name` 和 `description` |
| `~/.claude/commands/*.md` 和 `<repo>/.claude/commands/*.md` | `/` | `/文件名`，省略 `.md`。可用 YAML frontmatter 提供 `description`，同名项目命令优先 |
| `~/Library/Application Support/PromptTab/templates/` 下的 `*.md` 和 `*.json` | 默认 `/`，可配置为 `$` | 模板正文 |

Markdown 模板支持可选的 YAML frontmatter，省略 `name` 时用文件名（不含扩展名）。正文去掉首尾空白后粘贴，保留内部换行。

```markdown
---
name: Release checklist
description: Prepare a release
trigger: "/"
---
Summarize the changes.
List the checks to run.
```

JSON 模板需要字符串 `text`，可另设 `name`、`description` 和 `trigger`。

```json
{"name":"Triage","description":"Review failed jobs","trigger":"$","text":"Summarize the failed jobs and suggest next steps."}
```

引擎以只读方式扫描来源目录及已查询过的项目命令目录，每约 1.5 秒检查一次文件变化，只重读新增或变更的文件。每个文件最多读取前 64 KiB，格式无效的条目会跳过，警告只标明来源和文件名。若截断后的 JSON 或 frontmatter 无法解析，该条目也会跳过。扫描过程不执行文件中的任何内容。

`library.search` 接受 `query`、`trigger`（`/` 或 `$`）和绝对 `repoPath`，以 `{ "entries": [...] }` 返回至多八条结果。匹配不区分大小写，支持名称前缀、名称字符子序列和描述子串。先按习惯分降序排列，同分时优先名称前缀匹配，再按名称排序。

## 使用习惯和续写例句

`feedback.record` 在本机记录 `repoPath`、提示词 `source`、`id` 和 `event`。回填成功记为 `adopted`。回填后在末尾修改草稿并按回车时记为 `edited`。主动关闭或放弃有选中项的列表时记为 `ignored`。请求可携带 `text` 和用于重试去重的 `eventId`。

引擎在 `~/Library/Application Support/PromptTab/habits.sqlite` 保存事件时间和仓库路径的 SHA-256 哈希，数据库权限为 `0600`。采纳例句和编辑文本先经过 SecretScrubber，再截到 1024 个 UTF-16 码元。忽略事件仅保存元数据。事件保留在本机数据库，当前没有自动清理。

习惯分为 `(A - I) / (1 + A + I)`。其中 `A` 和 `I` 分别是采纳和忽略事件的加权总和。每个事件的权重为 `2^(-距今的天数 / 30)`，若事件发生在当前仓库则乘以 2。编辑仅记录文本。无反馈的提示词得 0 分。

## 目标检测和数据范围

终端白名单包括 Terminal、iTerm2、Ghostty 和 WezTerm。宿主从控制 TTY 读取内核的前台进程组，要求组长和组内同 TTY 的进程均可识别为 Claude Code、Codex、Aider 或 OpenCode。普通 shell、Vim、无法确认的 TTY 和没有 Git 根的目录保持静默。若终端未通过 AX 暴露选中的 TTY，只在单窗口且仅关联一个 TTY 时启用。多标签、tmux、后台服务式终端和自定义 CLI 包装器可能无法识别。桌面应用的回填依赖 AX 暴露的 AI 输入提示，界面版本或语言差异可能影响匹配。

上下文包括 Git 分支、工作区状态和 diff 统计，最近会话的用户／助手文本，以及两份 Markdown 的受限片段。引擎跳过 `.env*`，在发送上下文前过滤常见凭证格式和高熵长串。脱敏属于启发式过滤。启用 BYOK 后，过滤后的项目内容会发送到配置的服务，服务商的数据保留规则适用。

续写用的单行环形缓冲区最多保存 512 个字符，仅驻留在内存中。回车、焦点或应用切换会清空，列表打开时 Esc 关闭列表并保留已键入的内容。密码框和启用了 macOS 安全输入的应用不会记录按键。续写模型收到缓存的 `compact_brief`、当前前缀和从 SQLite 读取的同一仓库最近至多三条采纳例句，发送前所有字段再次脱敏。

粘贴通过短暂替换系统剪贴板完成。宿主先备份全部条目和类型。提示词库回填会先模拟与缓冲区中触发符和查询词等长的退格，再模拟 ⌘V，约 450 毫秒后恢复剪贴板。期间检测到新复制操作时会保留后者。延迟读取剪贴板的应用可能错过回填，系统剪贴板历史工具也可能记录短暂出现的草稿。

[路线图](docs/ROADMAP.md) · [MIT License](LICENSE)
