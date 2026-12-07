import ApplicationServices
import Foundation
import XCTest

@testable import PromptTab

final class CodexComposerTests: XCTestCase {
    func testEnhancedAccessibilityTracksLaunchResetExitAndRestore() {
        var flags: [Int32: Bool] = [:]
        var writes: [String] = []
        var mode = ElectronAccessibility(read: { flags[$0] }, write: { pid, enabled in
            writes.append("\(pid):\(enabled)")
            flags[pid] = enabled
        })
        let codex = TargetPolicy.codex
        mode.ensureEnabled(pid: 10, bundle: codex, available: false)
        mode.ensureEnabled(pid: 11, bundle: TargetPolicy.devin, available: true)
        XCTAssertTrue(writes.isEmpty)

        mode.ensureEnabled(pid: 10, bundle: codex, available: true)
        mode.ensureEnabled(pid: 10, bundle: codex, available: true)
        flags[10] = nil
        mode.ensureEnabled(pid: 10, bundle: codex, available: true)
        XCTAssertEqual(writes, ["10:true"])
        mode.ensureEnabled(pid: 10, bundle: codex, available: true, retryIfUnreadable: true)
        flags[10] = false
        mode.ensureEnabled(pid: 10, bundle: codex, available: true)
        mode.processExited(10)
        // A new process can reuse the PID, even if its mock readback still says true.
        mode.ensureEnabled(pid: 10, bundle: codex, available: true)
        mode.ensureEnabled(pid: 12, bundle: codex, available: true)
        mode.processExited(12)
        mode.ensureEnabled(pid: 13, bundle: codex, available: true)
        mode.restore { $0 != 13 }
        mode.restore { _ in true }
        XCTAssertEqual(writes, ["10:true", "10:true", "10:true", "10:true", "12:true", "13:true", "10:false"])
        XCTAssertEqual(flags[10], false)
    }

    func testSummonWaitsForFocusAndCancelsOnFrontmostChange() {
        let retry = CodexSummonRetry(pid: 42, startedAt: 10)
        XCTAssertEqual(retry.decision(frontmostPID: 42, hasFocus: false, now: 10), .retry)
        XCTAssertEqual(retry.decision(frontmostPID: 42, hasFocus: false, now: 11.99), .retry)
        XCTAssertEqual(retry.decision(frontmostPID: 42, hasFocus: true, now: 11.8), .reveal)
        XCTAssertEqual(retry.decision(frontmostPID: 42, hasFocus: false, now: 12), .timeout)
        XCTAssertEqual(retry.decision(frontmostPID: 43, hasFocus: true, now: 11), .cancel)
        XCTAssertEqual(retry.decision(frontmostPID: nil, hasFocus: false, now: 12), .cancel)
    }

    func testDraftPrefersValueAndFallsBackToOrderedStaticText() {
        let hint = "怎么开始？"
        let values = [3: "第一行", 4: hint, 5: "第二行", 6: "另一个占位符", 8: "段落占位符"]
        func read(value: String?, limit: Int = 24, hasTime: () -> Bool = { true }) -> String? {
            DesktopDraft.read(composer: 0, elementLimit: limit, hasTime: hasTime, isFocused: { $0 == 0 }, attribute: { node, key in
                switch key {
                case .value: return node == 0 ? value : values[node]
                case .placeholder: return node == 0 ? hint : (node == 6 ? values[node] : nil)
                case .role:
                    if node == 0 { return "AXTextArea" }
                    return [1, 2, 7].contains(node) ? "AXGroup" : "AXStaticText"
                }
            }, children: { node, _ in
                [0: [1, 4, 2, 6, 7], 1: [3], 2: [5], 7: [8]][node] ?? []
            }, isPlaceholder: { DesktopDraft.hasPlaceholderClass($0 == 7 ? ["is-editor-empty"] : ["message"]) })
        }
        XCTAssertEqual(read(value: "  已上屏\n第二段"), "  已上屏\n第二段")
        XCTAssertEqual(read(value: nil), "第一行\n第二行")
        XCTAssertEqual(read(value: hint), "第一行\n第二行")
        XCTAssertEqual(read(value: nil, limit: 2), "第一行")
        XCTAssertNil(read(value: nil, hasTime: { false }))
    }

    func testEmptyComposerIsExcludedFromViewportAlongWithItsAncestors() {
        let hint = "Ask Codex"
        let empty = DesktopDraft.read(composer: 0, elementLimit: 24, hasTime: { true }, isFocused: { $0 == 0 }, attribute: { node, key in
            switch key {
            case .value: return node == 0 ? "" : hint
            case .placeholder: return node == 0 ? hint : nil
            case .role: return node == 0 ? "AXTextArea" : "AXStaticText"
            }
        }, children: { _, _ in [1] })
        XCTAssertEqual(empty, "")

        let textByElement = [1: "未发送文字", 2: "包含未发送文字的父节点", 3: "可见的消息", 4: "同样的未发送文字"]
        let otherElements = DesktopDraft.excludingComposer(from: [1, 2, 3, 4], chain: [1, 2], equal: ==)
        XCTAssertEqual(otherElements.compactMap { textByElement[$0] }, ["可见的消息", "同样的未发送文字"])
    }

    func testDebounceWaitsForTheLatestAXValueAndReportsClearOnce() {
        var draft = DesktopDraftDebounce()
        draft.observe("", at: 0)
        draft.observe("", at: 0.7)
        XCTAssertEqual(draft.value, "")
        XCTAssertNil(draft.deadline)

        draft.observe("测", at: 1.0)
        draft.observe("测试", at: 1.5)
        draft.observe("测试", at: 1.9)
        XCTAssertEqual(draft.value, "")
        XCTAssertEqual(draft.deadline, 2.1)
        draft.observe("测试", at: 2.11)
        draft.observe("测试", at: 2.5)
        XCTAssertEqual(draft.value, "测试")
        XCTAssertNil(draft.deadline)

        draft.observe("测试多", at: 3)
        draft.observe("测试", at: 3.1)
        XCTAssertNil(draft.deadline)
        draft.observe("", at: 4)
        draft.observe("", at: 4.61)
        XCTAssertEqual(draft.value, "")
        XCTAssertNil(draft.deadline)
    }

    func testUnlocatedCodexDraftKeepsItsOwnContextKey() {
        let window = AXUIElementCreateApplication(getpid())
        func key(title: String, bundle: String = TargetPolicy.codex, source: RepositorySource = .sessionUnlocated)
            -> String?
        {
            ActiveTarget(
                pid: getpid(), window: window, focus: nil, repo: "/repo", frame: .zero, acceptsPaste: false,
                secureInput: false, terminalSession: nil, repositorySource: source, appBundle: bundle,
                windowTitle: title, sessionTitle: title).contextSessionKey
        }
        XCTAssertNotEqual(key(title: "First"), nil)
        XCTAssertEqual(key(title: "First"), key(title: "First"))
        XCTAssertNotEqual(key(title: "First"), key(title: "Second"))
        XCTAssertNotEqual(key(title: "First"), key(title: "First", source: .window))
        XCTAssertNil(key(title: "First", bundle: TargetPolicy.deepSeekHarness))
    }
}
