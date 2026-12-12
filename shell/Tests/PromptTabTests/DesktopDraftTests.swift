import ApplicationServices
import Foundation
import XCTest

@testable import PromptTab

final class DesktopDraftTests: XCTestCase {
    func testLongContinuationRetainsTheFullLastClauseAfterOverlap() {
        let draft = "分析表格导出时的中文编码"
        let ending = "，先在同一台设备上复现导出问题，随后对照出错文件和原始表格定位问题，把中文列名、空值和逗号都纳入回归样例，并列出失败样例和实际结果供核对"
        XCTAssertEqual(DesktopDraft.adjust([draft + ending], for: draft), [ending])
    }

    func testAdjustKeepsLongSuggestionsAfterRemovingOverlap() {
        let draft = "检查导出流程"
        let long = String(repeating: "核对文件字段和编码能否正确导出，", count: 6) + "并保留最后一句。"
        XCTAssertEqual(DesktopDraft.adjust(["导出流程，" + long, draft + "，" + long], for: draft), ["，" + long])
        XCTAssertEqual(DesktopDraft.adjust(["，" + long], for: draft + "。"), [long])
    }

    private let pid: pid_t = getpid() + 1

    private struct Node {
        let role: String
        var value: String? = nil
        var placeholder: String? = nil
        var focused = false
        var children: [Int] = []
    }

    private func target(
        bundle: String, title: String = "Current chat", acceptsPaste: Bool = true, secure: Bool = false,
        terminal: TTYSession? = nil
    ) -> ActiveTarget {
        let element = AXUIElementCreateApplication(pid)
        return ActiveTarget(
            pid: pid, window: element, focus: element, repo: "/repo", frame: .zero, acceptsPaste: acceptsPaste,
            secureInput: secure, terminalSession: terminal, appBundle: bundle, windowTitle: title, sessionTitle: title)
    }

    private func read(_ nodes: [Node], in target: ActiveTarget, frontmostPID: pid_t?, secureEventInput: Bool = false)
        -> String?
    {
        guard DesktopDraft.canRead(target, frontmostPID: frontmostPID, secureEventInput: secureEventInput) else { return nil }
        return DesktopDraft.read(composer: 0, elementLimit: 24, hasTime: { true }, isFocused: { nodes[$0].focused },
            attribute: { index, key in
                let node = nodes[index]
                switch key {
                case .role: return node.role
                case .value: return node.value
                case .placeholder: return node.placeholder
                }
            }, children: { index, limit in Array(nodes[index].children.prefix(limit)) })
    }

    func testSupportedDesktopComposersReadFocusedAXValueWithNewlines() {
        for (bundle, role) in [
            (TargetPolicy.deepSeekHarness, "AXTextArea"), (TargetPolicy.devin, "AXTextField"),
            ("com.todesktop.230313mzl4w4u92", "AXTextArea"),
        ] {
            let nodes = [Node(role: role, value: "  第一行\r\n\r\n第二行\n第 3 行", focused: true, children: [1]),
                         Node(role: "AXStaticText", value: "可见的一行")]
            XCTAssertEqual(read(nodes, in: target(bundle: bundle), frontmostPID: pid), "  第一行\n\n第二行\n第 3 行")
        }
    }

    func testFallbackPreservesOrderAndNewlinesAndFiltersPlaceholders() {
        let hint = "发消息或创建任务"
        for value in [nil, "", hint] as [String?] {
            let nodes = [Node(role: "AXTextArea", value: value, placeholder: hint, focused: true, children: [1, 2, 5]),
                         Node(role: "AXStaticText", value: hint),
                         Node(role: "AXGroup", children: [3, 4]),
                         Node(role: "AXStaticText", value: "第一行\n\n第二行"),
                         Node(role: "AXStaticText", value: "另一个占位符", placeholder: "另一个占位符"),
                         Node(role: "AXStaticText", value: "末行")]
            XCTAssertEqual(read(nodes, in: target(bundle: TargetPolicy.deepSeekHarness), frontmostPID: pid), "第一行\n\n第二行\n末行")
        }
    }

    func testLongDraftKeepsMultipleLinesWithinUTF16Limit() {
        let prefix = String(repeating: "字", count: 3997) + "\n😀"
        let nodes = [Node(role: "AXTextArea", value: prefix + "落在上限之外", focused: true)]
        let result = read(nodes, in: target(bundle: TargetPolicy.deepSeekHarness), frontmostPID: pid)
        XCTAssertEqual(result, prefix)
        XCTAssertEqual(result?.utf16.count, 4000)
        let nearLimit = String(repeating: "字", count: 3999)
        let fallback = [Node(role: "AXTextArea", focused: true, children: [1, 2]),
                        Node(role: "AXStaticText", value: nearLimit),
                        Node(role: "AXStaticText", value: "😀")]
        XCTAssertEqual(read(fallback, in: target(bundle: TargetPolicy.deepSeekHarness), frontmostPID: pid), nearLimit + "\n")
    }

    func testRejectsNonChatUnfocusedBackgroundAndSecureInput() {
        let dsh = TargetPolicy.deepSeekHarness
        let input = [Node(role: "AXTextArea", value: "draft", focused: true)]
        XCTAssertNil(read(input, in: target(bundle: dsh), frontmostPID: pid + 1))
        XCTAssertNil(read(input, in: target(bundle: dsh), frontmostPID: nil))
        XCTAssertNil(read(input, in: target(bundle: dsh, secure: true), frontmostPID: pid))
        XCTAssertNil(read(input, in: target(bundle: dsh), frontmostPID: pid, secureEventInput: true))
        XCTAssertNil(read(input, in: target(bundle: "com.apple.Terminal", terminal: .init(device: 1, processGroup: 2)),
                         frontmostPID: pid))
        XCTAssertNil(read([Node(role: "AXTextField", value: "Search", focused: true)],
                         in: target(bundle: dsh, acceptsPaste: false), frontmostPID: pid))
        XCTAssertNil(read([Node(role: "AXSearchField", value: "Search", focused: true)],
                         in: target(bundle: dsh), frontmostPID: pid))
        XCTAssertNil(read([Node(role: "AXTextArea", value: "old focus")], in: target(bundle: dsh), frontmostPID: pid))
    }

    func testDebouncedChangesBypassPollAndRefreshOnce() throws {
        XCTAssertFalse(DesktopDraft.hasSignificantChange(from: "abcdefghij", to: "abcdefghik"))
        XCTAssertTrue(DesktopDraft.hasSignificantChange(from: "abcdefghij", to: "abc"))
        XCTAssertTrue(DesktopDraft.hasSignificantChange(from: "abcdefghij", to: "abc1234567"))
        var draft = DraftPolling()
        var context = ContextPolling()
        let beforePoll = Date.distantPast.addingTimeInterval(-1)
        let first = try XCTUnwrap(draft.beginRead())
        XCTAssertTrue(draft.finishRead(first, text: "第一行\n第二行", at: 10))
        let beforeDeadline = try XCTUnwrap(draft.beginRead())
        XCTAssertTrue(draft.finishRead(beforeDeadline, text: "第一行\n第二行", at: 12.99))
        XCTAssertNil(context.beginFetch(draft: draft.value, draftOnly: false, now: beforePoll))
        let atDeadline = try XCTUnwrap(draft.beginRead())
        XCTAssertTrue(draft.finishRead(atDeadline, text: "第一行\n第二行", at: 13))
        XCTAssertEqual(context.beginFetch(draft: draft.value, draftOnly: true, now: beforePoll), .draftChanged)
        XCTAssertNil(context.beginFetch(draft: draft.value, draftOnly: true))
        context.finishFetch()
        let unchanged = try XCTUnwrap(draft.beginRead())
        XCTAssertTrue(draft.finishRead(unchanged, text: "第一行\n第二行", at: 14))
        XCTAssertNil(context.beginFetch(draft: draft.value, draftOnly: true))
    }

    func testSessionAndAppSwitchDropDraftAndInFlightSamples() throws {
        let first = target(bundle: TargetPolicy.deepSeekHarness, title: "First chat")
        let second = target(bundle: TargetPolicy.deepSeekHarness, title: "Second chat")
        let otherApp = target(bundle: TargetPolicy.devin, title: "Second chat")
        for (previous, current) in [(first, second), (second, otherApp)] {
            var draft = DraftPolling()
            var context = ContextPolling()
            let initial = try XCTUnwrap(draft.beginRead())
            XCTAssertTrue(draft.finishRead(initial, text: "Old draft", at: 1))
            let confirm = try XCTUnwrap(draft.beginRead())
            XCTAssertTrue(draft.finishRead(confirm, text: "Old draft", at: 4))
            XCTAssertEqual(context.beginFetch(draft: draft.value, draftOnly: true), .draftChanged)
            context.finishFetch()
            let late = try XCTUnwrap(draft.beginRead())
            XCTAssertTrue(SessionSwitch.isSwitch(from: previous, to: current))
            context.switchTarget(hasTarget: true)
            draft.reset()
            XCTAssertNil(draft.value)
            XCTAssertFalse(draft.finishRead(late, text: "Old draft", at: 5))
            XCTAssertNil(context.beginFetch(draft: draft.value, draftOnly: true))
            XCTAssertEqual(context.beginFetch(draft: "Old draft", draftOnly: true), .draftChanged)
        }
    }

    func testOptionalEnhancedAccessibilityNeedsAnEmptyTreeAndRestoresOnlyOwnedPIDs() {
        var emptyTrees: Set<pid_t> = [20, 21]
        var flags: [pid_t: Bool] = [21: true]
        var writes: [String] = []
        var mode = ElectronAccessibility(read: { flags[$0] }, write: { pid, enabled in
            flags[pid] = enabled
            writes.append("\(pid):\(enabled)")
        }, needsEnhancement: { emptyTrees.contains($0) })

        mode.ensureEnabled(pid: 10, bundle: TargetPolicy.deepSeekHarness, available: true)
        mode.ensureEnabled(pid: 20, bundle: TargetPolicy.devin, available: false)
        mode.ensureEnabled(pid: 21, bundle: TargetPolicy.devin, available: true)
        XCTAssertTrue(writes.isEmpty)

        mode.ensureEnabled(pid: 20, bundle: TargetPolicy.devin, available: true)
        emptyTrees.insert(10)
        mode.ensureEnabled(pid: 10, bundle: TargetPolicy.deepSeekHarness, available: true)
        flags[10] = nil
        emptyTrees.remove(10)
        mode.ensureEnabled(pid: 10, bundle: TargetPolicy.deepSeekHarness, available: true, retryIfUnreadable: true)
        XCTAssertEqual(writes, ["20:true", "10:true"])

        mode.processExited(20)
        mode.restore { _ in true }
        XCTAssertEqual(writes, ["20:true", "10:true", "10:false"])
        XCTAssertEqual(flags[21], true)
    }
}
