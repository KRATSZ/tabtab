import ApplicationServices
import PromptTab

struct HUDShortcutChecks {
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
        checkNotNil(bridge.handle(.keyDown, event: up))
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
        checkNotNil(bridge.handle(.keyDown, event: tab))
        checkEqual(applied, [0, 2, 0])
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

    private func makeBridge() -> InputBridge {
        let bridge = InputBridge(schedule: { _, _ in {} })
        bridge.currentTarget = { target() }
        return bridge
    }

    private func target(secure: Bool = false) -> ActiveTarget {
        let app = AXUIElementCreateApplication(getpid())
        return ActiveTarget(pid: getpid(), window: app, focus: app, repo: "/fixture", frame: .zero,
                            acceptsPaste: !secure, secureInput: secure, terminalSession: nil)
    }

    private func event(_ code: CGKeyCode, flags: CGEventFlags = .maskAlternate) throws -> CGEvent {
        let event = try unwrap(CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true))
        event.flags = flags
        return event
    }
}
