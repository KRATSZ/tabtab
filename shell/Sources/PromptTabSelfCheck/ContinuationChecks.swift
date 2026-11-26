import ApplicationServices
import PromptTab

final class ContinuationChecks {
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
        checkEqual(buffer.recentText(), "b界🙂")
        buffer.backspace()
        buffer.append("skip\nline")
        buffer.append("skip\u{001B}")
        checkEqual(buffer.recentText(), "b界")
        buffer.append("ç")
        checkEqual(buffer.recentText(), "b界ç")
        buffer.reset()
        buffer.backspace()
        checkEqual(buffer.recentText(), "")
        buffer.append("again")
        checkEqual(buffer.recentText(), "ain")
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
                    checkNotNil(input.handle(.keyDown, event: letter))
                    checkNotNil(input.handle(.keyDown, event: tab))
                    checkEqual(input.prefix, "")
                }
            }

            input.currentTarget = { self.target(101) }
            checkFalse(input.handle(.keyDown, event: letter) == nil)
            input.currentTarget = { self.target(101, secure: true) }
            checkNotNil(input.handle(.keyDown, event: letter))
            checkNotNil(input.handle(.keyDown, event: tab))
            checkEqual(input.prefix, "")
            checkNil(input.suffix)
        }
        checkEqual(scheduler.delays, [180, 180])
        checkEqual(scheduler.cancelled, [0, 1])
        checkEqual(applications, 0)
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
            checkEqual(input.prefix, "a")
            _ = input.handle(.keyDown, event: try event(key))
            checkEqual(input.prefix, "")
        }
        _ = input.handle(.keyDown, event: letter)
        checkEqual(input.prefix, "a")
        destination = target(101, focus: 102)
        _ = input.handle(.keyDown, event: letter)
        checkEqual(input.prefix, "a")
        destination = target(103)
        _ = input.handle(.keyDown, event: letter)
        checkEqual(input.prefix, "a")
        input.updateTarget(nil)
        checkEqual(input.prefix, "")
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

        checkFalse(input.receive(.text("r"), repo: repo, secure: false))
        checkFalse(input.receive(.text("un"), repo: repo, secure: false))
        checkEqual(scheduler.delays, [180, 180])
        checkEqual(scheduler.cancelled, [0])
        checkEqual(sent, [])
        scheduler.actions[0]()
        checkEqual(sent, [])
        scheduler.actions[1]()
        checkEqual(sent, ["run"])
        checkEqual(repos, [repo])
        input.receive(.text(" the"), repo: repo, secure: false)
        checkEqual(cancelled, [0])
        callbacks[0](" stale")
        checkNil(input.suffix)
        scheduler.actions[2]()
        checkEqual(sent, ["run", "run the"])
        callbacks[1](" tests")
        checkEqual(input.suffix, " tests")
        checkTrue(input.receive(.shortcut(repeating: false), repo: repo, secure: false))
        checkEqual(applied, [" tests"])
        checkEqual(input.prefix, "run the tests")
        checkNil(input.suffix)
        checkFalse(input.receive(.shortcut(repeating: true), repo: repo, secure: false))
        checkFalse(input.receive(.shortcut(repeating: false), repo: repo, secure: false))
        checkEqual(applied, [" tests"])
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
        checkEqual(input.prefix, "a")

        input.isPlainKeyboardLayout = { false }
        checkNotNil(input.handle(.keyDown, event: physicalTab))
        checkFalse(applied)
        checkEqual(input.prefix, "")
        input.isPlainKeyboardLayout = { true }

        for type: CGEventType in [.tapDisabledByTimeout, .tapDisabledByUserInput] {
            _ = input.handle(.keyDown, event: letter)
            checkEqual(input.prefix, "a")
            checkNotNil(input.handle(type, event: physicalTab))
            checkEqual(input.prefix, "")
        }
        checkTrue(input.handle(.keyDown, event: physicalTab) == nil)
        checkTrue(applied)
    }

    private func event(_ key: CGKeyCode, flags: CGEventFlags = []) throws -> CGEvent {
        let source = CGEventSource(stateID: .privateState)
        let event = try unwrap(CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: true))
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
