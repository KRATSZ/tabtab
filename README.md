# Prompt Tab

Prompt Tab 是一个 macOS 菜单栏工具。在已识别的工作区里把光标放进 AI 输入框，按 **⌥Space**，项目进度和最多三条续做建议会从输入框上方滑出；回填一条后自动收起。用 **⌥↑、⌥↓** 循环选择，按 **⌥Tab** 回填高亮建议，默认回填首条，也可以按 **⌥1、⌥2、⌥3** 或点击对应建议直接回填。**Esc** 或 **×** 关闭本次提示。想在识别到输入框时自动出现，把 **设置 → 通用 → 什么时候出现** 改成「自动显示」。何时提交草稿由你决定。

## 快速上手

在 macOS 13+ 的仓库目录运行这一行。首次构建需要 Xcode 命令行工具，可用 `xcode-select --install` 安装。

```sh
./scripts/quickstart.sh --install-bun
```

脚本在缺少 Bun 时安装 Bun，然后准备本机签名、构建并打开应用。可以加 `--dry-run` 预览步骤，或加 `--no-open` 只构建。首次签名时按 macOS 提示允许信任本机证书。

1. 跟随欢迎引导，打开**辅助功能**和**输入监控**，然后重启 Prompt Tab。
2. 在受支持的 AI 应用里打开 Git 仓库，在对话输入框按 **⌥Space** 查看建议。默认可离线使用。在 **设置 → AI 服务** 填写密钥并测试连接，即可启用云端简报和续写。

| 设置与引导 | 建议 HUD |
| --- | --- |
| [![AI 服务设置](docs/screenshots/settings-service.png)](docs/screenshots/settings-service.png) | [![浅色建议](docs/screenshots/hud-light.png)](docs/screenshots/hud-light.png) |
| [![首次使用引导](docs/screenshots/onboarding-1.png)](docs/screenshots/onboarding-1.png) | [![深色建议](docs/screenshots/hud-dark.png)](docs/screenshots/hud-dark.png) |

[通用](docs/screenshots/settings-general.png) · [应用](docs/screenshots/settings-applications.png) · [项目](docs/screenshots/settings-projects.png) · [权限](docs/screenshots/settings-permissions.png) · [关于](docs/screenshots/settings-about.png) · [引导第 2 步](docs/screenshots/onboarding-2.png) · [引导第 3 步](docs/screenshots/onboarding-3.png)

按 ⌥Space 唤起后，在已识别的 AI 输入框中打字并停顿 180 毫秒，配置了 API 密钥时还可看到续写。手动模式下建议只在唤起后显示，切窗口、按 Esc、点 × 或回填一次即收起；识别不到输入框时，菜单栏图标会闪一下表示没有可用目标。用当前回填快捷键追加文字。请求进行中或暂无续写时，应用会将快捷键交给前台应用。

在 AI 输入框开头或空格之后键入 `/` 或 `$` 可打开提示词库。继续输入可筛选，按 **↑/↓** 选择，用当前回填快捷键替换触发符和查询词，或按 **Esc** 关闭。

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

宿主通过 `~/Library/Application Support/PromptTab/app.sock` 连接由应用管理的引擎。独立运行的引擎使用 `engine.sock`。socket 权限为 `0600`，每条 JSON-RPC 消息以换行分隔。应用管理的引擎崩溃后按 0.25 秒起步、最长 8 秒的退避重启，也可在菜单中选择 **重新启动引擎**。菜单退出、应用内 ⌘Q 和 SIGTERM 都会停止监督、关闭子进程，并清理失效的 socket。若子进程在 0.9 秒后仍未退出，宿主会强制结束它。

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
make cert      # 只需一次：生成本机固定签名证书
make test
make app
open build/PromptTab.app
```

`make app` 生成本机架构、用本机证书签名的应用，可在 Finder 直接双击。默认使用包内编译好的引擎，可从「文稿」目录直接启动。构建时 Makefile 按 PATH、`~/.bun/bin/bun`、`/opt/homebrew/bin/bun` 查找 Bun，可用 `BUN=/path/to/bun` 覆盖。找不到时会提示安装 Bun 或设置 `BUN`。未显式设置 `DEVELOPER_DIR` 时，依次探测 `/Applications/Xcode.app` 和 `~/Downloads/Xcode.app`。Xcode 在别处时，将 `DEVELOPER_DIR` 指向应用包内的 `Contents/Developer`。

`make test` 运行 Bun 和 XCTest，包含真实跨进程 UDS 和本地 HTTP mock。工具链缺少 XCTest 时改用 `PromptTabSelfCheck` 执行功能自检。Makefile 默认将 `SWIFT_FLAGS` 设为 `--disable-sandbox`，可按环境覆盖。开发时可用 `make run` 从源码启动宿主，或用 `make engine` 启动独立引擎。独立引擎由启动它的终端管理。

首次运行时显示欢迎引导，也可以从菜单再次打开。权限状态实时更新，点 **打开系统设置** 可定位对应开关。开好两项后点 **立即重启**。权限不齐全时，Prompt Tab 将按键交给前台应用。

| 权限 | 用途 |
| --- | --- |
| 辅助功能 | 识别前台 AI 应用的窗口、项目和焦点，并在用户确认时发送粘贴按键 |
| 输入监控 | 在已识别的 AI 输入中读取按键并处理回填和列表快捷键 |

### 固定签名

macOS 按代码签名的 designated requirement 认应用。ad-hoc 签名只认整个构建的哈希，所以每次重新打包都会被当成新应用：辅助功能与输入监控授权失效，钥匙串里的密钥也会重新询问。

`make cert` 在 `~/Library/Keychains/prompttab-signing.keychain-db` 里创建一次自签名证书（`Prompt Tab Local Signing`，10 年，仅用于本机 code signing），并把它加入用户的钥匙串搜索列表。`make app` 会自动探测这个身份并签名；没有证书时回退 ad-hoc，并在构建结尾打印警告。脚本可重复执行，密钥不出钥匙串，密码随机生成并以 `0600` 保存在 `~/Library/Application Support/PromptTab/signing/`。

从 ad-hoc 换成固定签名后，请做最后一次授权：`make reset-permissions`，打开应用，重新走一遍引导。此后修改代码、重新 `make app`、覆盖同一个路径都不再影响已授予的权限。用 `make sign-status` 可以核对当前身份与 designated requirement；正常输出形如：

```
identity: Prompt Tab Local Signing
requirement: identifier "com.prompttab.app" and certificate leaf = H"…"
```

requirement 只含证书叶子哈希，重建不会改变它。应用被移动路径或修改包名时仍需重新授权，因此建议固定放在同一个位置。

## 配置

从菜单打开 **设置…**，或者在 Prompt Tab 处于前台时按 **⌘,**。菜单跟随系统语言，支持简体中文、繁体中文和英文。设置保存后即时应用，需要时会自动重启引擎。

- **通用** 可暂停、选择建议出现方式（⌥Space 唤起／自动显示）、选择快捷键模式、关闭 ⌥数字快捷键，并在系统支持时设置开机启动。
- **应用** 可单独关闭桌面客户端或终端。终端需要在前台运行 Claude Code、Codex、Aider 或 OpenCode。
- **AI 服务** 提供 DeepSeek、OpenAI、OpenRouter 和自定义兼容地址。预计算与续写模型分别设置。连接测试用固定示例检查 JSON 简报和流式续写。
- **项目** 可查看最近识别的仓库及来源、添加 Git 目录、查看数据范围并清除习惯记录。
- **权限** 展示实时状态。**关于** 可打开「控制台」查看日志，或导出只有版本和状态的诊断信息。

### 兼容现有配置

旧的 `~/Library/Application Support/PromptTab/config.json` 继续兼容。首次迁移时，先在同目录创建权限为 `0600` 的 `config.before-keychain.json`，备份除明文密钥以外的配置。密钥存入 macOS 钥匙串后，从原文件删除。密钥按服务地址的协议、主机和端口分开保存。

[配置示例](config.example.json) 仍可用于高级配置。原同名环境变量仍优先。手工编辑配置后重新打开应用。引擎为 `BASE_URL` 追加 `/chat/completions`。简报需要 JSON 输出，续写使用流式文本。独立启动 `make engine` 时可通过环境变量提供密钥。

- `desktopBundleIDs`、`terminalBundleIDs` 是对应应用的白名单。`repositories` 补充仅从窗口名称无法定位的 Git 根目录。
- `bunPath`、`engineEntry` 可覆盖启动配置，显式路径支持 `~`。只填写 `bunPath` 时用该 Bun 运行包内的引擎脚本。只填写 `engineEntry` 时从 PATH 或常见安装位置查找本机 Bun。两项均未设置时使用包内编译好的引擎。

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
| Codex | 通过 AX 定位消息输入框。优先使用窗口路径或匹配的项目名，其次从 `~/.codex/state_5.sqlite` 读取最近活跃会话的工作目录。有 Git 根时使用 Git 根，否则使用普通目录本身。`$HOME`、`/`、`/tmp` 等宽泛目录会跳过 | `~/.codex/sessions` JSONL |
| Cursor | 窗口文档、标题和候选仓库，AX 识别 AI 输入 | Git、项目 Markdown 和已有会话适配器 |
| Devin（`com.exafunction.windsurf`） | 仅明确标记的 AI 输入。通过窗口路径、项目名、`workspaceStorage` 和近期窗口记录定位 Git 根 | 通过工作区标签和全局索引关联的本地 ACP v6 文本。未关联的会话、仅在 WAL 中的更新、Cascade `.pb` 和云会话使用通用兜底 |
| DeepSeek Harness（`com.deepseek.dsh`） | 仅明确标记的对话输入。通过窗口路径、项目名和 `~/.dsh/storages/workspace.json` 中的工作区名定位 Git 根 | `~/.dsh/sessions` 的 zstd v4 JSONL。按日志中的工作目录分段，跳过 fork 继承历史和工具块 |

Devin 和 Harness 可用 `repositories` 补充通过窗口标题匹配的 Git 根。窗口只有会话名、应用名或出现重名且无法关联路径时保持静默。两个适配器从最近的可用会话各取至多八条脱敏文本，单条最多 700 个 UTF-16 码元。扫描和解码均有上限。Harness 压缩文件限 2 MiB、解压后限 8 MiB，Devin 消息库主文件限 8 MiB。遇到不支持的格式或读取超时，简报继续使用 Git、项目 Markdown 和可用的其他适配器。

上下文包括 Git 分支、工作区状态和 diff 统计，最近会话的用户／助手文本，以及两份 Markdown 的受限片段。引擎跳过 `.env*`，限定会话所属仓库，并在发送上下文前过滤已配置的 key、常见凭证格式和具有随机字符特征的长串。脱敏属于启发式过滤。启用 BYOK 后，过滤后的项目内容会发送到配置的服务，服务商的数据保留规则适用。

续写用的单行环形缓冲区最多保存 512 个字符，仅驻留在内存中。回车、焦点或应用切换会清空，列表打开时 Esc 关闭本次 HUD 并保留已键入的内容。输入法启用时，可见 HUD 的 Option 快捷键和 Esc 优先由 Prompt Tab 处理，普通候选键交给输入法。密码框和 macOS 安全输入保持原有行为。续写模型收到缓存的 `compact_brief`、当前前缀和内存中同一仓库最近至多三条采纳例句，发送前再次脱敏。

粘贴通过短暂替换系统剪贴板完成。宿主先备份全部条目和类型。提示词库回填会先模拟与缓冲区中触发符和查询词等长的退格，再模拟 ⌘V，约 450 毫秒后恢复剪贴板。期间检测到新复制操作时会保留后者。延迟读取剪贴板的应用可能错过回填，系统剪贴板历史工具也可能记录短暂出现的草稿。

## Recent improvements

- Intent reasoning with P0/P1/P2 framework。根据问题、尝试和目标生成建议，利用纠偏调整采纳权重，并在首次使用时提供可直接回填的示例。评估数据见 [32 条场景盲评](engine/eval/REPORT.md#p0-评估)。

[路线图](docs/ROADMAP.md) · [人工验收](docs/MANUAL_TEST.md) · [第 2 轮用户测试](docs/USER_TEST_REPORT.md) · [性能与冒烟](docs/PERF.md) · [MIT License](LICENSE)
