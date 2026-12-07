import ApplicationServices
import Foundation
import XCTest

@testable import PromptTab

final class LibraryTests: XCTestCase {
    private let repo = "/repo"

    func testTriggersOnlyAtStartOrAfterSpace() {
        for (typed, expected) in [
            ("/", "/"), ("$re", "$re"), ("ask /review", "/review"),
            ("a/b", ""), ("folder/sub/file", ""), ("a$ref", ""), ("/a/b", ""),
        ] {
            let harness = Harness()
            XCTAssertFalse(harness.input.receive(.text(typed), repo: repo, secure: false))
            harness.flush()
            XCTAssertEqual(harness.queries.map { $0.trigger + $0.query }, expected.isEmpty ? [] : [expected])
        }
        let harness = Harness()
        harness.input.receive(.text(String(repeating: "a", count: 512) + "/"), repo: repo, secure: false)
        harness.flush()
        XCTAssertEqual(harness.queries, [])
    }

    func testListSwallowsNavigationOnlyWhenDisplayedAndRecordsDismissal() throws {
        let harness = Harness()
        harness.input.currentTarget = { self.target() }
        var visible = true
        harness.input.libraryVisible = { visible }
        let up = try event(126)
        let down = try event(125)
        let esc = try event(53)
        for key in [up, down, esc] { XCTAssertNotNil(harness.input.handle(.keyDown, event: key)) }

        XCTAssertNotNil(harness.input.handle(.keyDown, event: try event(36)))
        XCTAssertNotNil(harness.input.handle(.keyDown, event: try event(44, text: "/")))
        harness.flush()
        let prompts = [prompt("first"), prompt("second")]
        harness.replies[0](prompts)
        XCTAssertEqual(harness.input.selectedLibraryPrompt, prompts[0])
        XCTAssertNil(harness.input.handle(.keyDown, event: down))
        XCTAssertEqual(harness.input.selectedLibraryPrompt, prompts[1])
        XCTAssertNil(harness.input.handle(.keyDown, event: up))
        XCTAssertEqual(harness.input.selectedLibraryPrompt, prompts[0])
        XCTAssertNil(harness.input.handle(.keyDown, event: esc))
        XCTAssertEqual(harness.events.map(\.kind), [.ignored])
        XCTAssertEqual(harness.events.first?.prompt, prompts[0])
        XCTAssertEqual(harness.input.prefix, "/")
        XCTAssertNotNil(harness.input.handle(.keyDown, event: try event(0, text: "a")))
        harness.flush()
        XCTAssertEqual(harness.queries.count, 1)
        for key in [up, down, esc] { XCTAssertNotNil(harness.input.handle(.keyDown, event: key)) }

        _ = harness.input.handle(.keyDown, event: try event(36))
        _ = harness.input.handle(.keyDown, event: try event(44, text: "/"))
        harness.flush()
        harness.replies[1](prompts)
        visible = false
        for key in [up, down, esc] { XCTAssertNotNil(harness.input.handle(.keyDown, event: key)) }
        XCTAssertEqual(harness.events.map(\.kind), [.ignored])
    }

    func testReplacementCountsRingCharactersAndRecordsAdoptionAndEdit() throws {
        for mode: ShortcutMode in [.coexist, .exclusive] {
            let harness = Harness()
            harness.input.mode = mode
            harness.input.currentTarget = { self.target() }
            harness.input.hudVisibleForTarget = { _ in true }
            let typed = "ask $界🙂"
            _ = harness.input.handle(.keyDown, event: try event(0, text: typed))
            _ = harness.input.handle(.keyDown, event: try event(51))
            harness.flush()
            XCTAssertEqual(harness.queries.map(\.query), ["界"])
            let entry = prompt("launch", text: "Draft")
            harness.replies[0]([entry])
            let otherTab = try event(48, flags: mode == .coexist ? [] : .maskAlternate)
            let tab = try event(48, flags: mode == .coexist ? .maskAlternate : [])
            // Coexistence preserves bare Tab. Exclusive mode consumes ⌥Tab while leaving the list unadopted.
            if mode == .coexist {
                XCTAssertNotNil(harness.input.handle(.keyDown, event: otherTab))
            } else {
                XCTAssertNil(harness.input.handle(.keyDown, event: otherTab))
            }
            XCTAssertEqual(harness.deletions, [])
            _ = harness.input.handle(.keyDown, event: try event(36))
            _ = harness.input.handle(.keyDown, event: try event(0, text: typed))
            harness.flush()
            harness.replies[1]([entry])
            XCTAssertNil(harness.input.handle(.keyDown, event: tab))
            XCTAssertEqual(harness.deletions, [3])
            XCTAssertEqual(harness.input.prefix, "ask Draft")
            XCTAssertEqual(harness.events.map(\.kind), [.ignored, .adopted])
            XCTAssertEqual(harness.events.last?.text, "Draft")
            _ = harness.input.handle(.keyDown, event: try event(51))
            _ = harness.input.handle(.keyDown, event: try event(0, text: "ts"))
            XCTAssertNotNil(harness.input.handle(.keyDown, event: try event(36)))
            XCTAssertEqual(harness.events.map(\.kind), [.ignored, .adopted, .edited])
            XCTAssertNil(harness.events.last?.text)
            XCTAssertEqual(harness.events.last?.repo, repo)
        }
    }

    func testInactiveTerminalsAndSecureFieldsStaySilentEvenWithAStaleReply() throws {
        let harness = Harness()
        let policy = TargetPolicy(desktopBundles: TargetPolicy.desktopDefaults)
        harness.input.currentTarget = { self.target() }
        _ = harness.input.handle(.keyDown, event: try event(44, text: "/"))
        harness.flush()
        let keys = try [
            event(44, text: "/"), event(21, text: "$"), event(126), event(125), event(53),
            event(48), event(48, flags: .maskAlternate),
        ]
        for mode: ShortcutMode in [.coexist, .exclusive] {
            harness.input.mode = mode
            for bundle in TargetPolicy.terminalBundles {
                for command in ["zsh", "bash", "fish", "vim", "nvim", "tmux"] {
                    harness.input.currentTarget = {
                        policy.kind(bundle: bundle, foregroundCommand: command) == .terminal ? self.target() : nil
                    }
                    for key in keys { XCTAssertNotNil(harness.input.handle(.keyDown, event: key)) }
                }
            }
            harness.input.currentTarget = { self.target(secure: true) }
            for key in keys { XCTAssertNotNil(harness.input.handle(.keyDown, event: key)) }
        }
        harness.replies[0]([prompt("stale")])
        XCTAssertNil(harness.input.selectedLibraryPrompt)
        XCTAssertEqual(harness.input.prefix, "")
        XCTAssertEqual(harness.queries.count, 1)
        XCTAssertEqual(harness.deletions, [])
        XCTAssertEqual(harness.events.count, 0)
    }

    func testReplacementWritesClipboardBeforeDeletingAndRejectsStaleDestination() {
        let clipboard = Board()
        var validations = 0
        var deleted: [Int] = []
        var finish: (() -> Void)?
        let injector = TextInjector(
            clipboard: clipboard,
            paste: { _ in
                XCTFail("Replacement should use the combined backspace and paste operation")
                return false
            },
            replacePrefix: { pid, count in
                XCTAssertEqual(pid, 42)
                XCTAssertEqual(clipboard.items, [.init(flavors: [.init(type: .string, bytes: Data("a\nb".utf8))])])
                deleted.append(count)
                return true
            }, schedule: { finish = $0 })

        XCTAssertFalse(
            injector.insert("a\nb", into: 42, deleting: 3) {
                validations += 1
                return validations == 1
            })
        XCTAssertEqual(deleted, [])
        XCTAssertEqual(clipboard.items, [])
        XCTAssertTrue(injector.insert("a\nb", into: 42, deleting: 3))
        XCTAssertEqual(deleted, [3])
        finish?()
        XCTAssertEqual(clipboard.items, [])
    }

    private final class Board: Clipboard {
        private(set) var changeCount = 0
        private(set) var items: [ClipboardItem] = []
        func snapshot() -> [ClipboardItem]? { items }
        func replace(with items: [ClipboardItem]) -> Bool {
            self.items = items
            changeCount += 1
            return true
        }
    }

    private final class Harness {
        lazy var input = InputBridge { [weak self] _, action in
            self?.actions.append(action)
            return {}
        }
        private var actions: [() -> Void] = []
        private(set) var queries: [LibraryQuery] = []
        private(set) var replies: [([LibraryPrompt]) -> Void] = []
        private(set) var deletions: [Int] = []
        private(set) var events: [(prompt: LibraryPrompt, kind: FeedbackEvent, repo: String, text: String?)] = []

        init() {
            input.search = { [weak self] query, _, reply in
                self?.queries.append(query)
                self?.replies.append(reply)
                return {}
            }
            input.replacePrefix = { [weak self] _, backspaces in
                self?.deletions.append(backspaces)
                return true
            }
            input.feedback = { [weak self] in self?.events.append(($0, $1, $2, $3)) }
        }

        func flush() {
            let pending = actions
            actions.removeAll()
            for action in pending { action() }
        }
    }

    private func prompt(_ name: String, text: String = "Draft") -> LibraryPrompt {
        LibraryPrompt(source: "template", id: name + ".md", name: name, description: "", text: text)
    }

    private func target(secure: Bool = false) -> ActiveTarget {
        let app = AXUIElementCreateApplication(101)
        return ActiveTarget(
            pid: 101, window: app, focus: app, repo: repo, frame: .zero,
            acceptsPaste: !secure, secureInput: secure, terminalSession: nil)
    }

    private func event(_ key: CGKeyCode, text: String? = nil, flags: CGEventFlags = []) throws -> CGEvent {
        let source = CGEventSource(stateID: .privateState)
        let event = try XCTUnwrap(CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: true))
        event.flags = flags
        if let text {
            var characters = Array(text.utf16)
            event.keyboardSetUnicodeString(stringLength: characters.count, unicodeString: &characters)
        }
        return event
    }
}
