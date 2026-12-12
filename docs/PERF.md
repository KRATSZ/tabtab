# Prompt Tab 性能与进程冒烟

2026-11-26 在 Apple M5（Mac17,3）、macOS 26.3.1（25D2128）、Bun 1.4.5 上实测。启动 `make app` 的本地 ad-hoc 构建，使用隔离的空配置和模板目录，且未激活项目监视。

| 指标 | 样本 | 结果 |
| --- | --- | --- |
| 引擎空闲 CPU | 启动稳定 5 秒后，每秒用 `ps` 采一次，共 10 次 | 中位数 0.1%，范围 0.1–0.2% |
| 引擎空闲 RSS | 与 CPU 同批采样 | 中位数 30.25 MiB，范围 29.53–30.91 MiB |
| `health` socket 往返 | 同一连接，预热 50 次后测 1,000 次，包含编码与解码 | 中位数 0.0256 ms，p95 0.0568 ms |
| 缓存命中的 `context.get` | Swift `EngineClient` 连续测 200 次，包含回调调度与解码 | 两轮 p95 为 0.083 / 0.148 ms，XCTest 门限为 5 ms |

`make test` 会运行 `EngineIntegrationTests.testHealthContextContinuationLibraryFeedbackAndCachedLatency` 并输出该次的缓存命中 p95。CPU 与 RSS 采样期间没有发送 RPC。监视实际仓库时，Git、会话和提示词库扫描的成本取决于目录规模和更新频率。

`open` 启动签名应用后，确认宿主和包内 Bun 子进程存活，`health` 响应正常，socket 与 SQLite 的权限均为 `0600`。无 key 时，测试仓库获得本地简报，续写为空。向 Bun 发送 `SIGKILL` 后，宿主约 0.34 秒内拉起新进程并恢复 `health`。向宿主发送 `SIGKILL`，以及重新启动后发送系统退出请求，两种情况下宿主、子进程和 socket 均消失。HUD、实际键盘拦截、授权引导和粘贴需要按 [MANUAL_TEST.md](MANUAL_TEST.md) 验收。

## 2026-12-07 应用包瘦身

在 Apple Silicon、macOS 26.3.1、Bun 1.4.5 上，用 `du -sh build/PromptTab.app` 测得原包 **173M**，重新构建后 **89M**。按 `du -sk` 计算，从 176,708 KiB 降到 90,124 KiB，减少 49.0%。应用默认直接启动 `PromptTabEngine`，只配置 `bunPath` 时仍可使用约 208 KiB 的包内引擎脚本。

| 验收 | 实测结果 |
| --- | --- |
| `make test` | 退出码 0。Bun 190 项通过。当前工具链无 XCTest，`PromptTabSelfCheck` 119 项通过。 |
| `make app` 和 `codesign --verify --deep --strict build/PromptTab.app` | 两项均退出 0，使用本机签名证书。 |
| 引擎进程冒烟 | 编译引擎及 `bunPath`、`engineEntry` 覆盖方式均通过。实测健康检查、提示词库、流式续写、取消和退出清理。 |
| `scripts/quickstart.sh` | 语法检查、`--dry-run` 和 `--no-open` 均通过。缺少 Bun 的提示和按需安装流程通过模拟测试。 |

生产源码（`engine/src` 和 `shell/Sources` 中的 TS、Swift、C 和头文件）从 14,317 行、665,190 字节降到 14,304 行、664,574 字节，测试源码为 7,605 行、399,587 字节。
