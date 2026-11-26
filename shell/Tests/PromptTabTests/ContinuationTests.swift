import ApplicationServices
import XCTest

@testable import PromptTab

final class ContinuationTests: XCTestCase {
    private let repo = "/repo"

    private final class Scheduler {
        private(set) var delays: [Int] = []
        private(set) var cancelled: [Int] = []
        private(set) var actions: [() -> Void] = []

        func schedule(_ milliseconds: Int, _ action: @escaping () -> Void) -> () -> Void {
            let index = delays.count
            delays.append(milliseconds)
            actions.append(action)
            return { self.cancelled.append(index) }
        }
    }

    func testRingBufferWrapsDeletesAndClearsSingleLine() {
        var buffer = RecentInput(capacity: 3)
        buffer.backspace()
        buffer.append("ab界🙂")
        XCTAssertEqual(buffer.recentText(), "b界🙂")
        buffer.backspace()
        buffer.append("skip\nline")
        buffer.append("skip\u{001B}")
        XCTAssertEqual(buffer.recentText(), "b界")
        buffer.append("ç")
        XCTAssertEqual(buffer.recentText(), "b界ç")
        buffer.reset()
        buffer.backspace()
        XCTAssertEqual(buffer.recentText(), "")
        buffer.append("again")
        XCTAssertEqual(buffer.recentText(), "ain")
    }

    func testSilentShellsAndSecureFocusNeverRecordOrInterceptTab() throws {
        let scheduler = Scheduler()
        let input = InputBridge(schedule: scheduler.schedule)
        let policy = TargetPolicy(desktopBundles: TargetPolicy.desktopDefaults)
        var applications = 0
        input.apply = { _ in
            applications += 1
            return true
        }
        let letter = try event(0)
        for mode: ShortcutMode in [.coexist, .exclusive] {
            input.mode = mode
            let tab = try event(48, flags: mode == .coexist ? .maskAlternate : [])
            for bundle in TargetPolicy.terminalBundles {
                for command in ["zsh", "bash", "fish", "vim"] {
                    input.currentTarget = {
                        policy.kind(bundle: bundle, foregroundCommand: command) == .terminal ? self.target(101) : nil
                    }
                    XCTAssertNotNil(input.handle(.keyDown, event: letter))
                    XCTAssertNotNil(input.handle(.keyDown, event: tab))
                    XCTAssertEqual(input.prefix, "")
                }
            }

            input.currentTarget = { self.target(101) }
            XCTAssertFalse(input.handle(.keyDown, event: letter) == nil)
            input.currentTarget = { self.target(101, secure: true) }
            XCTAssertNotNil(input.handle(.keyDown, event: letter))
            XCTAssertNotNil(input.handle(.keyDown, event: tab))
            XCTAssertEqual(input.prefix, "")
            XCTAssertNil(input.suffix)
        }
        XCTAssertEqual(scheduler.delays, [180, 180])
        XCTAssertEqual(scheduler.cancelled, [0, 1])
        XCTAssertEqual(applications, 0)
    }

    func testReturnEscapeBackspaceAndDestinationChanges() throws {
        let scheduler = Scheduler()
        let input = InputBridge(schedule: scheduler.schedule)
        var destination = target(101)
        input.currentTarget = { destination }
        let letter = try event(0)
        for key: CGKeyCode in [36, 53, 76] {
            _ = input.handle(.keyDown, event: letter)
            _ = input.handle(.keyDown, event: letter)
            _ = input.handle(.keyDown, event: try event(51))
            XCTAssertEqual(input.prefix, "a")
            _ = input.handle(.keyDown, event: try event(key))
            XCTAssertEqual(input.prefix, "")
        }
        _ = input.handle(.keyDown, event: letter)
        XCTAssertEqual(input.prefix, "a")
        destination = target(101, focus: 102)
        _ = input.handle(.keyDown, event: letter)
        XCTAssertEqual(input.prefix, "a")
        destination = target(103)
        _ = input.handle(.keyDown, event: letter)
        XCTAssertEqual(input.prefix, "a")
        input.updateTarget(nil)
        XCTAssertEqual(input.prefix, "")
    }

    func testDebouncesCancelsAndIgnoresStaleReplies() {
        let scheduler = Scheduler()
        let input = InputBridge(schedule: scheduler.schedule)
        var sent: [String] = []
        var repos: [String] = []
        var callbacks: [(String) -> Void] = []
        var cancelled: [Int] = []
        var applied: [String?] = []
        input.suggest = { prefix, repo, reply in
            let index = sent.count
            sent.append(prefix)
            repos.append(repo)
            callbacks.append(reply)
            return { cancelled.append(index) }
        }
        input.apply = { suffix in
            applied.append(suffix)
            return true
        }

        XCTAssertFalse(input.receive(.text("r"), repo: repo, secure: false))
        XCTAssertFalse(input.receive(.text("un"), repo: repo, secure: false))
        XCTAssertEqual(scheduler.delays, [180, 180])
        XCTAssertEqual(scheduler.cancelled, [0])
        XCTAssertEqual(sent, [])
        scheduler.actions[0]()
        XCTAssertEqual(sent, [])
        scheduler.actions[1]()
        XCTAssertEqual(sent, ["run"])
        XCTAssertEqual(repos, [repo])
        input.receive(.text(" the"), repo: repo, secure: false)
        XCTAssertEqual(cancelled, [0])
        callbacks[0](" stale")
        XCTAssertNil(input.suffix)
        scheduler.actions[2]()
        XCTAssertEqual(sent, ["run", "run the"])
        callbacks[1](" tests")
        XCTAssertEqual(input.suffix, " tests")
        XCTAssertTrue(input.receive(.shortcut(repeating: false), repo: repo, secure: false))
        XCTAssertEqual(applied, [" tests"])
        XCTAssertEqual(input.prefix, "run the tests")
        XCTAssertNil(input.suffix)
        XCTAssertFalse(input.receive(.shortcut(repeating: true), repo: repo, secure: false))
        XCTAssertFalse(input.receive(.shortcut(repeating: false), repo: repo, secure: false))
        XCTAssertEqual(applied, [" tests"])
    }

    func testInputMethodAndDisabledTapsPassThroughAndDiscardTrackedInput() throws {
        let input = InputBridge { _, _ in {} }
        input.mode = .exclusive
        input.currentTarget = { self.target(101) }
        var applied = false
        input.apply = { _ in
            applied = true
            return true
        }
        let physicalTab = try event(48)
        let letter = try event(0)
        _ = input.handle(.keyDown, event: letter)
        XCTAssertEqual(input.prefix, "a")

        input.isPlainKeyboardLayout = { false }
        XCTAssertNotNil(input.handle(.keyDown, event: physicalTab))
        XCTAssertFalse(applied)
        XCTAssertEqual(input.prefix, "")
        input.isPlainKeyboardLayout = { true }

        for type: CGEventType in [.tapDisabledByTimeout, .tapDisabledByUserInput] {
            _ = input.handle(.keyDown, event: letter)
            XCTAssertEqual(input.prefix, "a")
            XCTAssertNotNil(input.handle(type, event: physicalTab))
            XCTAssertEqual(input.prefix, "")
        }
        XCTAssertTrue(input.handle(.keyDown, event: physicalTab) == nil)
        XCTAssertTrue(applied)
    }

    private func event(_ key: CGKeyCode, flags: CGEventFlags = []) throws -> CGEvent {
        let source = CGEventSource(stateID: .privateState)
        let event = try XCTUnwrap(CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: true))
        event.flags = flags
        if key == 0 {
            var letter: [UniChar] = [97]
            event.keyboardSetUnicodeString(stringLength: letter.count, unicodeString: &letter)
        }
        return event
    }

    private func target(_ pid: pid_t, focus: pid_t? = nil, secure: Bool = false) -> ActiveTarget {
        ActiveTarget(
            pid: pid, window: AXUIElementCreateApplication(pid), focus: AXUIElementCreateApplication(focus ?? pid),
            repo: repo, frame: .zero, acceptsPaste: !secure, secureInput: secure, terminalSession: nil)
    }
}
