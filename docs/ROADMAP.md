# Prompt Tab 路线图

## P0 · 续做导航

- 双进程宿主和引擎、私有 Unix socket、JSON-RPC 2.0。
- 从 Git、Claude Code、Codex 和项目 Markdown 收集有限上下文，脱敏后生成并缓存简报。
- 可选 BYOK 生成一句进度和一到三条续做建议，使用 Git 和 TODO 提供本地兜底。
- 支持命中白名单的桌面应用和可确认的终端前台 AI，提供非激活 HUD 和快捷键回填草稿。
- 引擎集成测试已通过，Swift 目标判定和剪贴板用例已通过 XCTest 验证。真机权限、HUD 和粘贴仍待验证。
- 缺少 XCTest 时用 `PromptTabSelfCheck` 执行同一组用例。Xcode 位于非标准路径时，运行 `make test` 可通过 `DEVELOPER_DIR` 指定应用包内的 `Contents/Developer`。[运行命令示例](../README.md#运行)

## P1 · 输入补全

- 已验证的 AI 输入框使用单行内存环形缓冲区。普通 shell、Vim、密码框和 macOS 安全输入保持静默。
- `complete.suggest` 采用 180 毫秒防抖和 1.5 秒超时。续写用独立模型及脱敏后的缓存简报、前缀和至多三条同仓库的采纳例句，P2 起从 SQLite 读取。
- GhostBar 显示续写，⌥Tab 或独占模式下的 Tab 只追加后半句。
- Bun 测试覆盖模型请求范围、流式结果、超时和取消。输入缓冲区、快捷键、防抖和过期结果已通过 XCTest 验证。真机权限与实际目标应用仍待验证。

## P2 · 提示词库和使用习惯

- 只读扫描 Codex skills、Claude 全局和项目命令，以及 Markdown 和 JSON 自定义模板。按文件变化增量刷新。
- 已激活的 AI 输入框支持 `/` 和 `$` 搜索。GhostBar 列表支持方向键、Esc 和原有回填快捷键，选中项替换已键入的查询前缀。
- 采纳、编辑和忽略事件写入本机 SQLite。仓库路径哈希化，例句与编辑文本脱敏后保存。搜索按当前仓库加权的反馈和时间衰减排序。
- Bun 测试覆盖扫描、反馈持久化与排序、RPC 和续写例句。列表触发、按键、前缀长度和非激活场景已通过 XCTest 验证。
- 真机待验证辅助功能和输入监控授权、终端与桌面客户端的列表交互，以及 Unicode 和多行模板的替换。
