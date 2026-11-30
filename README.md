# Prompt Tab

Prompt Tab 是一个 macOS 菜单栏工具。切回已识别的 Git 项目时，窗口底部会显示一句当前进度和最多三条续做建议。点击建议切换选中项，聚焦 AI 输入框后用 **⌥Tab** 把建议贴入草稿。菜单里可切换为 **Tab** 独占模式。提交草稿由用户完成。

在已识别的 AI 输入框中打字并停顿 180 毫秒后，GhostBar 会显示可接在当前输入后的续写。用同一个快捷键追加这段文字。续写需要配置 API key。请求进行中或暂无续写时，快捷键在有打字前缀的情况下交还给前台应用。

在激活的 AI 输入框开头或空格之后键入 `/` 或 `$`，GhostBar 会显示提示词库。可继续键入查询词，用 **↑/↓** 选择，用 **⌥Tab** 或独占模式下的 **Tab** 替换刚键入的触发符和查询词，用 **Esc** 关闭列表。回填通过粘贴完成，由用户决定何时提交。

## 架构

```mermaid
flowchart LR
    Git[Git 工作区] --> A[TypeScript / Bun 适配器]
    Logs[本地 AI 会话] --> A
    Notes[progress.md / TODO.md] --> A
    A --> S[SecretScrubber]
    S --> P[后台预计算]
    P <-->|可选 BYOK| Cloud[OpenAI-compatible API]
    P --> Cache[内存缓存，按 repoPath]
    Files[Skills / Commands / Templates] --> Library[提示词库]
    Habits[(SQLite 使用习惯)] --> Library
    Cache --> Complete[续写]
    Examples[内存例句] --> Complete
    Complete <-->|可选 BYOK| Cloud
    Cache <-->|JSON-RPC 2.0 / Unix Domain Socket| Shell[Swift 菜单栏宿主]
    Library --> Shell
    Shell --> Feedback[反馈]
    Feedback --> Habits
    Feedback --> Examples
    Shell --> AX[AX / TTY 目标检测]
    Shell --> HUD[SwiftUI / NSPanel]
    Shell --> Paste[EventTap / 剪贴板回填]
```

两个进程通过 `~/Library/Application Support/PromptTab/engine.sock` 通信。socket 权限为 `0600`，每条 JSON-RPC 消息以换行分隔。宿主会连接现有引擎或启动 Bun。宿主拥有的引擎崩溃后按 0.25 秒起步、最长 8 秒的退避重启。菜单退出、应用内 ⌘Q 和 SIGTERM 都会停止监督、关闭子进程，并清理失效的 socket。若子进程在 0.9 秒后仍未退出，宿主会强制结束它。

`context.get` 立即返回 `ready` 与缓存简报，或返回 `pending` 并启动第一次计算。`context.watch` 开始监视会话、Markdown 和 Git 状态。文件变化轮询约 1.5 秒，检测后合并 3 秒的连续修改。刷新时继续使用已有缓存。简报包含 `status_line`、最多三条 `next_prompts` 和 `compact_brief`，其 UTF-8 字节上限为 300，作为常见字节级 tokenizer 的保守预算。`health` 用于连通性检测。

`complete.suggest` 接受 `repoPath` 和 `prefix`，返回 `suffix`。请求使用独立模型和流式响应，最多生成 60 tokens。缺少 API key、超过 1.5 秒或服务失败时返回空字符串。再次按键、切换焦点或应用时，宿主取消待发请求或关掉当前请求的 socket。引擎在同一个连接收到新续写请求或发现断开时中止旧请求。宿主丢弃过期回复。

## 运行

需要 macOS 13+ 和 Git。构建需要 Swift 5.9+ 与 Bun 1.3+。如果本机还未安装 Bun，可用以下命令安装并检查版本。[Bun 安装文档](https://bun.com/docs/installation)

```sh
curl -fsSL https://bun.com/install | bash
export PATH="$HOME/.bun/bin:$PATH"
bun --version
```

```sh
make test
make app
open build/PromptTab.app
```

`make app` 生成本机架构的 ad-hoc 签名应用，可在 Finder 直接双击。默认启动包内编译好的 Bun 引擎，因此应用放在「文稿」目录时也可以直接启动。包内的 Bun 和引擎脚本供显式指定引擎入口或 Bun 的配置使用。构建时 Makefile 按 PATH、`~/.bun/bin/bun`、`/opt/homebrew/bin/bun` 查找 Bun，可用 `BUN=/path/to/bun` 覆盖。找不到时会提示安装 Bun 或设置 `BUN`。未显式设置 `DEVELOPER_DIR` 时，依次探测 `/Applications/Xcode.app` 和 `~/Downloads/Xcode.app`。Xcode 在别处时，将 `DEVELOPER_DIR` 指向应用包内的 `Contents/Developer`。

`make test` 运行 Bun 和 XCTest，包含真实跨进程 UDS 和本地 HTTP mock。工具链缺少 XCTest 时改用 `PromptTabSelfCheck` 执行功能自检。Makefile 默认将 `SWIFT_FLAGS` 设为 `--disable-sandbox`，可按环境覆盖。开发时可用 `make run` 从源码启动宿主，或用 `make engine` 启动独立引擎。独立引擎由启动它的终端管理。

首次运行时，Prompt Tab 会向 macOS 请求缺失的权限，并记录已请求状态。菜单跟随应用语言，支持英文、简体中文和繁体中文。之后可以主动从菜单授权辅助功能或输入监控。权限不齐全时，Prompt Tab 只显示菜单栏状态，所有按键交给前台应用。授权后若系统要求重启应用，请先从菜单退出再打开。重新构建或移动 ad-hoc 应用后，macOS 可能要求重新授权，可通过菜单里的 Grant 项处理。

| 权限 | 用途 |
| --- | --- |
| 辅助功能 | 识别前台 AI 应用的窗口、项目和焦点，并在用户确认时发送粘贴按键 |
| 输入监控 | 在已识别的 AI 输入中读取按键并处理回填和列表快捷键 |

## 配置

菜单中的 **打开配置…**（Open Configuration…）打开 `~/Library/Application Support/PromptTab/config.json`，首次会创建权限为 `0600` 的文件。也可使用 [config.example.json](config.example.json)。填写服务地址 `BASE_URL`、key 对应的 `API_KEY`、用于简报的 `MODEL` 和续写的 `COMPLETION_MODEL`，重启应用后生效。四个字段均可省略，同名环境变量优先。示例中的 `_help` 是字段说明。配置错误时菜单会提示检查相应字段或 JSON。无 key、服务失败或简报格式无效时，P0 使用 Git 和项目 Markdown 兜底。P1 在缺少 key 或请求失败时返回空续写。

- `BASE_URL` 填写 HTTP(S) API 根路径，由应用追加 `/chat/completions`。简报需要支持 `/chat/completions` 和 `response_format: {"type":"json_object"}`。续写使用同端点的 SSE 流。
- `desktopBundleIDs` 替换默认桌面白名单，默认包含 Codex、Cursor、Devin 和 DeepSeek Harness。可从示例复制列表并移除要停用的 bundle ID。移除 Devin 或 DeepSeek Harness 也会停用对应的会话适配器。已有自定义列表需显式加入新 bundle ID。终端仍须通过独立的进程组检查。
- `repositories` 提供候选 Git 根路径，适用于窗口标题只包含项目名的桌面客户端。宿主也会检查窗口文档路径、窗口标题和本机近期项目。候选名称重复时保持静默。
- 宿主按 `bunPath`、`PROMPT_TAB_BUN`、应用包内的 Bun、PATH、`~/.bun/bin/bun`、`/opt/homebrew/bin/bun`、`/usr/local/bin/bun` 查找。找不到时，菜单显示 “Bun not found. Install Bun or set bunPath in Prompt Tab config.”
- 宿主按 `engineEntry`、`PROMPT_TAB_ENGINE`、应用包内脚本、当前和上一级源码目录的顺序定位引擎。二进制和脚本的显式配置都支持 `~`。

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

引擎以只读方式扫描来源目录及已查询过的项目命令目录，每约 1.5 秒检查一次文件变化，只重读新增或变更的文件。每个文件最多读取前 64 KiB，格式无效的条目会跳过，警告只标明来源类别。若截断后的 JSON 或 frontmatter 无法解析，该条目也会跳过。扫描过程不执行文件中的任何内容。

`library.search` 接受 `query`、`trigger`（`/` 或 `$`）和绝对 `repoPath`，以 `{ "entries": [...] }` 返回至多八条结果。匹配不区分大小写，支持名称前缀、名称字符子序列和描述子串。先按习惯分降序排列，同分时优先名称前缀匹配，再按名称排序。

## 使用习惯和续写例句

`feedback.record` 在本机记录 `repoPath`、提示词 `source`、`id` 和 `event`。回填成功记为 `adopted`。回填后在末尾修改草稿并按回车时记为 `edited`。主动关闭或放弃有选中项的列表时记为 `ignored`。采纳请求可携带例句 `text`。反馈可携带用于重试去重的 `eventId`。

引擎在权限为 `0600` 的 `~/Library/Application Support/PromptTab/habits.sqlite` 保存事件元数据和仓库路径的 SHA-256 哈希。采纳例句经脱敏后最多保留 1024 个 UTF-16 码元，仅在引擎存活期间驻留内存，每个仓库至多三条。编辑只保存事件元数据。旧版数据库会清除已有例句文本并保留排序记录。数据库损坏或长时间被锁时，本次运行使用内存存储。

习惯分为 `(A - I) / (1 + A + I)`。其中 `A` 和 `I` 分别是采纳和忽略事件的加权总和。每个事件的权重为 `2^(-距今的天数 / 30)`，若事件发生在当前仓库则乘以 2。编辑事件不参与计分。无反馈的提示词得 0 分。

## 目标检测和数据范围

终端白名单包括 Terminal、iTerm2、Ghostty 和 WezTerm。宿主从控制 TTY 读取内核的前台进程组，要求组长和组内同 TTY 的进程均可识别为 Claude Code、Codex、Aider 或 OpenCode。普通 shell、Vim、无法确认的 TTY 和没有 Git 根的目录保持静默。若终端未通过 AX 暴露选中的 TTY，只在单窗口且仅关联一个 TTY 时启用。多标签、tmux、后台服务式终端和自定义 CLI 包装器可能无法识别。桌面应用的回填依赖 AX 暴露的 AI 输入提示，界面版本或语言差异可能影响匹配。

| 桌面应用 | 项目和输入识别 | 本地会话上下文 |
| --- | --- | --- |
| Codex | 窗口文档、标题和候选仓库，AX 识别 AI 输入 | `~/.codex/sessions` JSONL |
| Cursor | 窗口文档、标题和候选仓库，AX 识别 AI 输入 | Git、项目 Markdown 和已有会话适配器 |
| Devin（`com.exafunction.windsurf`） | 仅明确标记的 AI 输入。通过窗口路径、项目名、`workspaceStorage` 和近期窗口记录定位 Git 根 | 通过工作区标签和全局索引关联的本地 ACP v6 文本。未关联的会话、仅在 WAL 中的更新、Cascade `.pb` 和云会话使用通用兜底 |
| DeepSeek Harness（`com.deepseek.dsh`） | 仅明确标记的对话输入。通过窗口路径、项目名和 `~/.dsh/storages/workspace.json` 中的工作区名定位 Git 根 | `~/.dsh/sessions` 的 zstd v4 JSONL。按日志中的工作目录分段，跳过 fork 继承历史和工具块 |

Devin 和 Harness 可用 `repositories` 补充通过窗口标题匹配的 Git 根。窗口只有会话名、应用名或出现重名且无法关联路径时保持静默。两个适配器从最近的可用会话各取至多八条脱敏文本，单条最多 700 个 UTF-16 码元。扫描和解码均有上限。Harness 压缩文件限 2 MiB、解压后限 8 MiB，Devin 消息库主文件限 8 MiB。遇到不支持的格式或读取超时，简报继续使用 Git、项目 Markdown 和可用的其他适配器。

上下文包括 Git 分支、工作区状态和 diff 统计，最近会话的用户／助手文本，以及两份 Markdown 的受限片段。引擎跳过 `.env*`，限定会话所属仓库，并在发送上下文前过滤已配置的 key、常见凭证格式和具有随机字符特征的长串。脱敏属于启发式过滤。启用 BYOK 后，过滤后的项目内容会发送到配置的服务，服务商的数据保留规则适用。

续写用的单行环形缓冲区最多保存 512 个字符，仅驻留在内存中。回车、焦点或应用切换会清空，列表打开时 Esc 关闭列表并保留已键入的内容。密码框、macOS 安全输入和输入法候选键保持原有行为。续写模型收到缓存的 `compact_brief`、当前前缀和内存中同一仓库最近至多三条采纳例句，发送前再次脱敏。

粘贴通过短暂替换系统剪贴板完成。宿主先备份全部条目和类型。提示词库回填会先模拟与缓冲区中触发符和查询词等长的退格，再模拟 ⌘V，约 450 毫秒后恢复剪贴板。期间检测到新复制操作时会保留后者。延迟读取剪贴板的应用可能错过回填，系统剪贴板历史工具也可能记录短暂出现的草稿。

[路线图](docs/ROADMAP.md) · [人工验收](docs/MANUAL_TEST.md) · [第 2 轮用户测试](docs/USER_TEST_REPORT.md) · [性能与冒烟](docs/PERF.md) · [MIT License](LICENSE)
