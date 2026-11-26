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
