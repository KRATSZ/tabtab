# DeepSeek Harness 焦点诊断

## 实测焦点链

macOS 26.3.1，辅助功能和 CGEvent 投递权限有效。DeepSeek Harness 激活后，点击底部聊天框，分别读取空框及 17 字符的测试草稿。两次都从应用的 `AXFocusedUIElement` 读到同一组结构。下表保留公开的输入提示片段和 DOM class，省略了会话标题和草稿内容。

| 深度 | AXRole | AXDOMClassList |
| ---: | --- | --- |
| 0 | AXTextArea | `JZLxKW_input` |
| 1 | AXGroup | `JZLxKW_grow` |
| 2 | AXGroup | `JZLxKW_card` |
| 3 | AXGroup | `kiGsTW_composerSeat` |
| 4 | AXGroup | `kiGsTW_scrollBody` |
| 5 | AXGroup | `QwyHXq_layer` |
| 6 | AXGroup | `kiGsTW_body` |
| 7 | AXGroup | `kiGsTW_root` |
| 8 | AXGroup | `PIRFFq_frame` |

输入框的 `AXDescription` 两次都含「发消息或创建任务」。这 9 层均无非空的 `AXSubrole`、`AXIdentifier`、`AXPlaceholderValue`、`AXTitle` 或 `AXDOMIdentifier`。应用级 `AXEnhancedUserInterface=1`，`AXManualAccessibility=0`。搜索框另有 `Kjh-qa_searchInput` 类。

原版检测器在这个已打开的会话里返回 `focusPolicy=true`、`repoResolved=true`、`detectorAcceptsPaste=true`。【确定】当前样本没有出现所报告的循环提示。a、b、f 在样本里没有触发，c 是可确认的旧规则缺口。d、e 是否触发过原故障仍未知。自检用这份链构造了缺失标签、可编辑 `AXGroup` 和浮层暂时接管前台状态的回归场景。

Codex 桌面版稍后启动，两种草稿状态下均是 `AXTextArea`（`ProseMirror`、`ProseMirror-focused`）→ `AXGroup`（`ComposerLayoutBody-uBBf1A`、`ComposerSurface-kBJVbE`、`HomeDefaultSurface-TqUksh`）。`AXEnhancedUserInterface=1`，`AXManualAccessibility` 返回 `-25205`，即该属性不受支持。Devin/Windsurf 本轮未运行。两款应用的测试草稿均已清空。

## 复采与复测

1. 点击相应应用的底部聊天框。在有辅助功能权限的终端运行下列命令。空框和有短测试草稿时各运行一次，采集后清空测试草稿。

   ```sh
   swift shell/focus-diag.swift com.deepseek.dsh
   swift shell/focus-diag.swift com.openai.codex
   swift shell/focus-diag.swift com.exafunction.windsurf
   ```

   诊断会显示前台状态、属性读取状态和 8 层祖先。角色、DOM class 和已知公开提示以外的非空文本字段会脱敏。脚本不读取草稿内容，也不更改 AX 状态。

2. 使用已运行的 PromptTab 调试构建。退出其他占用同一快捷键的 PromptTab 实例，在应用窗口保持可见时，把 PID 和聊天框里的屏幕坐标传给脚本。坐标从屏幕左上角起算。脚本需要辅助功能和屏幕录制权限，用窗口 PID 与调试窗口名区分 HUD 和提示。

   ```sh
   swift shell/summon-repro.swift <调试进程PID> <输入框X> <输入框Y>
   ```

   默认空框、有字各循环 20 次，确认 HUD 窗口出现、提示未出现、焦点和测试文字仍在同一输入框。脚本只在确认草稿为空时填入测试文字，只在确认草稿仍为自己的测试文字时清理，全程不发送消息。此次使用隔离调试进程和临时引擎目录，实测两组各 20/20 显示 HUD、0/20 显示提示、20/20 保持焦点，最后清空测试草稿。

3. 手动复测时，空框点击后按 ⌥Space，等待 HUD，按 Esc 关闭，再按 ⌥Space 重开。输入一段短测试文字后重复，结束时删除文字。点击搜索框再按快捷键应当只出现一次引导，位置在窗口底部。回到输入框按快捷键应立即收起提示并显示 HUD。

## 撤销巡检的额外发现

【确定】空输入框经退格清空后，Harness 可把唯一一个空 `AXGroup` 段落暴露为一个换行，光标仍在位置 0。旧快照把该换行算作草稿正文，采纳建议后给撤销范围多算 1 个字符。中文输入法也会触发旧代码中的键盘布局限制。修订后实测采纳能立即撤销，8 秒后 ⌥Z 交回输入框处理。空段落识别只用于 Harness 的已验证 composer，并要求文本、光标和 AX 子节点形态都符合样本。

## 交互巡检

| 项目 | 结论 | 真机或自检依据 |
| --- | --- | --- |
| 关闭 | 已修 | Esc、点击外部、切换应用和会话均关闭旧 HUD，同一输入框可以重开。隔离引擎看到关闭时的忽略反馈，自检确认关闭不会记为采纳。 |
| 快捷键 | 已修 | 连续按两下保持同一个 HUD 窗口，已打开时仍会刷新。暂停时用 AX 读到了暂停提示。 |
| 提示浮层 | 已修 | 搜索框触发的提示出现在窗口底部，重复按键保留同一条提示，随后自动隐藏。回到 composer 成功唤出时提示消失。 |
| 确认与更新 | 已修 | 点选后旧确认选项消失，能观测到「更新中…」，原 composer 保持焦点，后续建议信息正常出现。 |
| ⌥Z | 已修 | 采纳后立即撤销能恢复空框，8 秒后再按键由应用处理。其他输入框、不安全输入和无有效撤销状态由自检覆盖。 |

接受验收的本地命令均退出 0。独立 Bun 测试为 `259 pass`、`0 fail`，`make test` 中的 Swift 自检为 `143 passed, 0 failed`，Release 构建以 `Build of product 'PromptTab' complete! (11.00s)` 结束。此机的 XCTest 探测返回 `-e:1:8: error: no such module 'XCTest'`，所以 `make test` 按仓库配置走 Swift 自检。

## 改动文件

| 文件 | 改动 |
| --- | --- |
| `shell/Sources/PromptTab/TargetPolicy.swift` | 用焦点与 8 层祖先的 AX 和 DOM 标记识别聊天框，先排除搜索、编辑器、终端和密码框。 |
| `shell/Sources/PromptTab/ActiveTargetDetector.swift` | 在真实 AX 读取路径接入 DOM 标记及可编辑的 `AXGroup`。 |
| `shell/Sources/PromptTab/PromptTabApp.swift` | 暂时保留浮层前的目标应用，接通提示跟随、暂停反馈、准确确认和撤销期限。 |
| `shell/Sources/PromptTab/SummonPresentation.swift` | 管理临时浮层焦点、重试结果、提示去重和底部定位。 |
| `shell/Sources/PromptTab/GhostBarHUD.swift` | 复用非激活面板，按窗口底部定位提示，并提供窗口名给调试脚本识别。 |
| `shell/Sources/PromptTab/InputBridge.swift` | 外部点击关闭 HUD 并放行鼠标事件，仅在当前输入框持有有效撤销时接管 ⌥Z。 |
| `shell/Sources/PromptTab/DesktopDraft.swift` | 允许已通过识别的可编辑 `AXGroup` 读取草稿。 |
| `shell/Sources/PromptTab/AppPolling.swift` | 在草稿变化和刷新期间移除旧确认选项。 |
| `shell/Sources/PromptTab/SuggestionUndo.swift` | 定义 8 秒撤销期限，并把 Harness 的空段落还原为实际可编辑文本。 |
| `shell/Sources/PromptTab/TextInjector.swift` | 在选取、恢复光标和撤销时使用同一份带应用信息的草稿快照。 |
| `shell/Sources/PromptTab/Resources/en.lproj/Localizable.strings` | 加入英文暂停提示。 |
| `shell/Sources/PromptTab/Resources/zh-Hans.lproj/Localizable.strings` | 加入简体中文暂停提示。 |
| `shell/Sources/PromptTab/Resources/zh-Hant.lproj/Localizable.strings` | 加入繁体中文暂停提示。 |
| `shell/Sources/PromptTabSelfCheck/TargetPolicyChecks.swift` | 用脱敏真机链和 AXGroup 变体检查 composer 的接受与排除。 |
| `shell/Sources/PromptTabSelfCheck/SummonPresentationChecks.swift` | 检查浮层焦点、提示位置与去重，以及确认和刷新状态。 |
| `shell/Sources/PromptTabSelfCheck/HUDShortcutChecks.swift` | 检查外部点击关闭和 ⌥Z 的输入法及目的地限制。 |
| `shell/Sources/PromptTabSelfCheck/SuggestionUndoChecks.swift` | 检查撤销期限和 Harness 空段落的边界。 |
| `shell/Sources/PromptTabSelfCheck/SelfCheck.swift` | 注册新增的七项自检。 |
| `shell/Tests/PromptTabTests/TargetPolicyTests.swift` | 加入与真机焦点链对应的 XCTest。 |
| `shell/Tests/PromptTabTests/SummonPresentationTests.swift` | 加入浮层、提示去重、定位和确认的 XCTest。 |
| `shell/Tests/PromptTabTests/HUDShortcutTests.swift` | 加入外部点击和输入法下撤销快捷键的 XCTest。 |
| `shell/Tests/PromptTabTests/SuggestionUndoTests.swift` | 加入撤销期限与空段落的 XCTest。 |
| `shell/focus-diag.swift` | 只读采集并脱敏焦点链和 Electron AX 状态。 |
| `shell/summon-repro.swift` | 运行空框与有字的 CGEvent/CGWindow 循环并清理测试草稿。 |
| `docs/FOCUS-DIAG.md` | 记录采集证据、复测命令和改动清单。 |
