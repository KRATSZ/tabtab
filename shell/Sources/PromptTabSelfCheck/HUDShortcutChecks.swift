import ApplicationServices
import PromptTab

struct HUDShortcutChecks {
    func testOutsideMouseDownDismissesWithoutSwallowingTheClick() throws {
        let bridge = makeBridge()
        let click = try unwrap(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown,
                                       mouseCursorPosition: .zero, mouseButton: .left))
        var dismissals = 0
        bridge.dismissHUD = { dismissals += 1; return true }
        bridge.hudContainsPointer = { _ in true }
        checkNotNil(bridge.handle(.leftMouseDown, event: click))
        checkEqual(dismissals, 0)
        bridge.hudContainsPointer = { _ in false }
        checkNotNil(bridge.handle(.leftMouseDown, event: click))
        checkEqual(dismissals, 1)
    }

    func testOptionArrowsCycleVisibleSuggestions() throws {
        let bridge = makeBridge()
        var selection = HUDSuggestionSelection()
        let up = try event(126, flags: [.maskAlternate, .maskNumericPad])
        let down = try event(125, flags: [.maskAlternate, .maskNumericPad])
        var count = 3
        bridge.moveSuggestionSelection = { selection.move(by: $0, count: count) }

        checkNil(bridge.handle(.keyDown, event: up))
        checkEqual(selection.index(for: count), 2)
        checkNil(bridge.handle(.keyDown, event: down))
        checkEqual(selection.index(for: count), 0)
        checkNil(bridge.handle(.keyDown, event: down))
        checkEqual(selection.index(for: count), 1)
        count = 1
        checkNil(bridge.handle(.keyDown, event: up))
        checkEqual(selection.index(for: count), 0)
    }

    func testOptionTabPrefersHighlightedSuggestion() throws {
        let bridge = makeBridge()
        let tab = try event(48)
        var count = 3
        var selection = HUDSuggestionSelection()
        var highlight = false
        var applied: [Int] = []
        bridge.suggestionCount = { count }
        bridge.selectedSuggestionIndex = { highlight ? selection.index(for: 3) : nil }
        bridge.moveSuggestionSelection = { selection.move(by: $0, count: count) }
        bridge.applySuggestion = { applied.append($0); return true }

        checkNil(bridge.handle(.keyDown, event: tab))
        checkNil(bridge.handle(.keyDown, event: try event(126)))
        highlight = true
        bridge.receive(.text("fixture"), repo: "/fixture", secure: false)
        checkNil(bridge.handle(.keyDown, event: tab))
        count = 1
        checkNil(bridge.handle(.keyDown, event: tab))
        count = 0
        bridge.hudVisibleForTarget = { _ in false }
        checkNotNil(bridge.handle(.keyDown, event: tab))
        checkEqual(applied, [0, 2, 0])
    }

    func testQuickAcceptRespectsInputMethodsAndOwnsOnlyItsPhysicalRepeat() throws {
        let bridge = makeBridge()
        let destination = target()
        var accepts = 0
        var shouldAccept = true
        bridge.currentTarget = { destination }
        bridge.updateTarget(destination)
        bridge.mode = .exclusive
        bridge.quickAccept = {
            accepts += 1
            return shouldAccept
        }

        let bare = try event(48, flags: [])
        let bareRepeat = try event(48, flags: [], repeating: true)
        let option = try event(48)
        let optionRepeat = try event(48, repeating: true)
        let optionShift = try event(48, flags: [.maskAlternate, .maskShift])

        // A successful plain-layout Tab is consumed once and for the same
        // physical hold only. A new normal key ends that repeat window.
        bridge.isPlainKeyboardLayout = { true }
        checkNil(bridge.handle(.keyDown, event: bare))
        checkEqual(accepts, 1)
        checkNil(bridge.handle(.keyDown, event: bareRepeat))
        checkNotNil(bridge.handle(.keyDown, event: try event(53, flags: [])))
        checkNotNil(bridge.handle(.keyDown, event: bareRepeat))

        // Releasing the key also ends the window; a repeat that was never
        // preceded by a successful quick accept must pass through.
        checkNil(bridge.handle(.keyDown, event: bare))
        checkNotNil(bridge.handle(.keyUp, event: bare))
        checkNotNil(bridge.handle(.keyDown, event: bareRepeat))
        shouldAccept = false
        checkNotNil(bridge.handle(.keyDown, event: bare))
        checkNotNil(bridge.handle(.keyDown, event: bareRepeat))
        bridge.currentTarget = { target(secure: true) }
        shouldAccept = true
        checkNotNil(bridge.handle(.keyDown, event: bare))
        checkEqual(accepts, 3)
        bridge.currentTarget = { destination }

        // In a non-plain layout, exclusive bare Tab belongs to the input
        // method. Explicit ⌥Tab remains an opt-in shortcut.
        shouldAccept = true
        bridge.reset()
        bridge.isPlainKeyboardLayout = { false }
        accepts = 0
        checkNotNil(bridge.handle(.keyDown, event: bare))
        checkEqual(accepts, 0)
        checkNotNil(bridge.handle(.keyDown, event: bareRepeat))
        checkNil(bridge.handle(.keyDown, event: option))
        checkEqual(accepts, 1)
        checkNil(bridge.handle(.keyDown, event: optionRepeat))
        checkNotNil(bridge.handle(.keyDown, event: optionShift))
        checkEqual(accepts, 1)

        // Coexistence keeps bare Tab available while retaining ⌥Tab under
        // the same input method.
        bridge.reset()
        bridge.mode = .coexist
        checkNotNil(bridge.handle(.keyDown, event: bare))
        checkNil(bridge.handle(.keyDown, event: option))
        checkEqual(accepts, 2)
        checkNil(bridge.handle(.keyDown, event: optionRepeat))
        // Releasing Option while Tab is still held does not turn the same
        // physical hold into an unowned bare-Tab repeat.
        checkNotNil(bridge.handle(.keyUp, event: try event(58, flags: .maskAlternate)))
        checkNil(bridge.handle(.keyDown, event: bareRepeat))
        checkNotNil(bridge.handle(.keyUp, event: bare))

        // A modifier combination that never quick-accepted remains a normal
        // key, including its own autorepeat.
        bridge.reset()
        bridge.mode = .exclusive
        checkNotNil(bridge.handle(.keyDown, event: optionShift))
        checkNotNil(bridge.handle(.keyDown, event: try event(48, flags: [.maskAlternate, .maskShift], repeating: true)))

        // A target change and an explicit reset (the pause path) both end a
        // pending repeat without granting a new input permission.
        bridge.mode = .exclusive
        bridge.isPlainKeyboardLayout = { true }
        bridge.reset()
        checkNil(bridge.handle(.keyDown, event: bare))
        bridge.currentTarget = { nil }
        checkNotNil(bridge.handle(.keyDown, event: bareRepeat))
        bridge.currentTarget = { destination }
        bridge.reset()
        checkNil(bridge.handle(.keyDown, event: bare))
        bridge.reset()
        checkNotNil(bridge.handle(.keyDown, event: bareRepeat))
    }

    func testInputMethodShortcutsAndSecureTarget() throws {
        let bridge = makeBridge()
        var applied: [Int] = []
        var dismissals = 0
        bridge.isPlainKeyboardLayout = { false }
        bridge.suggestionCount = { 3 }
        bridge.applySuggestion = { applied.append($0); return false }
        bridge.dismissHUD = { dismissals += 1; return dismissals == 1 }

        checkNotNil(bridge.handle(.keyDown, event: try event(19, flags: [])))
        checkNotNil(bridge.handle(.keyDown, event: try event(48, flags: [])))
        checkNil(bridge.handle(.keyDown, event: try event(19)))
        checkNil(bridge.handle(.keyDown, event: try event(48)))
        checkNil(bridge.handle(.keyDown, event: try event(53, flags: [])))
        checkNotNil(bridge.handle(.keyDown, event: try event(53, flags: [])))
        bridge.currentTarget = { target(secure: true) }
        checkNotNil(bridge.handle(.keyDown, event: try event(19)))
        checkNotNil(bridge.handle(.keyDown, event: try event(48)))
        checkNotNil(bridge.handle(.keyDown, event: try event(53, flags: [])))
        checkEqual(applied, [1, 0])
        checkEqual(dismissals, 2)
    }

    func testEmptyHUDOwnsOnlyTheCurrentTargetsOptionChords() throws {
        let bridge = makeBridge()
        let destination = target()
        var visible = true
        var attempts = 0
        bridge.hudVisibleForTarget = { visible && $0.sameDestination(as: destination) }
        bridge.applySuggestion = { _ in attempts += 1; return true }
        bridge.apply = { _ in attempts += 1; return true }
        let chords = try [18, 19, 20, 48, 123, 124, 125, 126].map { try event($0) }
        for mode in [ShortcutMode.coexist, .exclusive] {
            bridge.mode = mode
            for chord in chords { checkNil(bridge.handle(.keyDown, event: chord)) }
        }
        let repeatNumber = try event(18)
        repeatNumber.setIntegerValueField(.keyboardEventAutorepeat, value: 1)
        checkNil(bridge.handle(.keyDown, event: repeatNumber))
        bridge.mode = .coexist
        bridge.isPlainKeyboardLayout = { false }
        for chord in chords { checkNotNil(bridge.handle(.keyDown, event: chord)) }
        bridge.isPlainKeyboardLayout = { true }
        visible = false
        for chord in chords { checkNotNil(bridge.handle(.keyDown, event: chord)) }
        visible = true
        bridge.currentTarget = { target(repo: "/other") }
        for chord in chords { checkNotNil(bridge.handle(.keyDown, event: chord)) }
        checkEqual(attempts, 0)
    }

    func testOptionZActsOnceAndPassesThroughOutsideTheUndoHUD() throws {
        let bridge = makeBridge()
        let destination = target()
        var visible = true
        var hasUndo = true
        var calls = 0
        bridge.hudVisibleForTarget = { visible && $0.sameDestination(as: destination) }
        bridge.undoSuggestion = {
            guard hasUndo else { return false }
            hasUndo = false
            calls += 1
            return true
        }

        let undo = try event(6)
        let held = try event(6)
        held.setIntegerValueField(.keyboardEventAutorepeat, value: 1)
        checkNotNil(bridge.handle(.keyDown, event: held))
        checkNil(bridge.handle(.keyDown, event: undo))
        checkNil(bridge.handle(.keyDown, event: held))
        checkNotNil(bridge.handle(.keyDown, event: undo))
        hasUndo = true
        visible = false
        checkNotNil(bridge.handle(.keyDown, event: undo))
        visible = true
        bridge.currentTarget = { target(repo: "/other") }
        checkNotNil(bridge.handle(.keyDown, event: undo))
        bridge.currentTarget = { target(secure: true) }
        checkNotNil(bridge.handle(.keyDown, event: undo))
        bridge.isPlainKeyboardLayout = { false }
        checkNotNil(bridge.handle(.keyDown, event: undo))
        bridge.currentTarget = { destination }
        checkNil(bridge.handle(.keyDown, event: undo))
        checkNotNil(bridge.handle(.keyDown, event: undo))
        checkEqual(calls, 2)
    }

    private func makeBridge() -> InputBridge {
        let bridge = InputBridge(schedule: { _, _ in {} })
        bridge.currentTarget = { target() }
        bridge.hudVisibleForTarget = { _ in true }
        return bridge
    }

    private func target(secure: Bool = false, repo: String = "/fixture") -> ActiveTarget {
        let app = AXUIElementCreateApplication(getpid())
        return ActiveTarget(pid: getpid(), window: app, focus: app, repo: repo, frame: .zero,
                            acceptsPaste: !secure, secureInput: secure, terminalSession: nil)
    }

    private func event(_ code: CGKeyCode, flags: CGEventFlags = .maskAlternate, repeating: Bool = false) throws -> CGEvent {
        let event = try unwrap(CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true))
        event.flags = flags
        event.setIntegerValueField(.keyboardEventAutorepeat, value: repeating ? 1 : 0)
        return event
    }
}
