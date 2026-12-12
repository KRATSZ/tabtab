import ApplicationServices
import XCTest

@testable import PromptTab

final class HUDShortcutTests: XCTestCase {
    func testOutsideMouseDownDismissesWithoutSwallowingTheClick() throws {
        let bridge = makeBridge()
        let click = try XCTUnwrap(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown,
                                       mouseCursorPosition: .zero, mouseButton: .left))
        var dismissals = 0
        bridge.dismissHUD = { dismissals += 1; return true }
        bridge.hudContainsPointer = { _ in true }
        XCTAssertNotNil(bridge.handle(.leftMouseDown, event: click))
        XCTAssertEqual(dismissals, 0)
        bridge.hudContainsPointer = { _ in false }
        XCTAssertNotNil(bridge.handle(.leftMouseDown, event: click))
        XCTAssertEqual(dismissals, 1)
    }

    func testNumberShortcutOnlyMatchesVisibleRowsAndExactModifiers() {
        func row(_ code: Int64, _ flags: CGEventFlags = .maskAlternate, repeatKey: Bool = false,
                 count: Int = 3, enabled: Bool = true, active: Bool = true) -> Int? {
            NumberShortcut.index(code: code, flags: flags, repeating: repeatKey, count: count, enabled: enabled, targetActive: active)
        }
        XCTAssertEqual(row(18), 0)
        XCTAssertEqual(row(19), 1)
        XCTAssertEqual(row(20), 2)
        XCTAssertNil(row(21))
        XCTAssertNil(row(18, []))
        XCTAssertNil(row(18, [.maskAlternate, .maskCommand]))
        XCTAssertNil(row(19, repeatKey: true))
        XCTAssertNil(row(20, count: 2))
        XCTAssertNil(row(19, count: 0))
        XCTAssertNil(row(18, enabled: false))
        XCTAssertNil(row(18, active: false))
    }

    func testNumberEventIsOwnedByVisibleHUDAndPassesThroughForInactiveTarget() throws {
        let bridge = makeBridge()
        bridge.suggestionCount = { 2 }
        var applied: [Int] = []
        bridge.applySuggestion = { applied.append($0); return $0 == 1 }
        XCTAssertNil(bridge.handle(.keyDown, event: try event(18)))
        XCTAssertNil(bridge.handle(.keyDown, event: try event(19)))
        XCTAssertNil(bridge.handle(.keyDown, event: try event(20)))
        bridge.currentTarget = { nil }
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(19)))
        XCTAssertEqual(applied, [0, 1])
    }

    func testOptionArrowsCycleVisibleSuggestionsInBothDirections() throws {
        let bridge = makeBridge()
        let up = try event(126, flags: [.maskAlternate, .maskNumericPad])
        let down = try event(125, flags: [.maskAlternate, .maskNumericPad])
        var count = 3
        var selection = HUDSuggestionSelection()
        bridge.moveSuggestionSelection = { selection.move(by: $0, count: count) }

        XCTAssertEqual(selection.index(for: count), 0)
        XCTAssertNil(bridge.handle(.keyDown, event: up))
        XCTAssertEqual(selection.index(for: count), 2)
        XCTAssertNil(bridge.handle(.keyDown, event: down))
        XCTAssertEqual(selection.index(for: count), 0)
        XCTAssertNil(bridge.handle(.keyDown, event: down))
        XCTAssertEqual(selection.index(for: count), 1)
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(125, flags: [.maskAlternate, .maskShift])))
        XCTAssertEqual(selection.index(for: count), 1)

        count = 1
        XCTAssertNil(bridge.handle(.keyDown, event: up))
        XCTAssertEqual(selection.index(for: count), 0)
        count = 0
        bridge.hudVisibleForTarget = { _ in false }
        XCTAssertNotNil(bridge.handle(.keyDown, event: down))
        XCTAssertNil(selection.index(for: count))
    }

    func testOptionTabUsesVisibleSelectionThenFallsBackToFirstSuggestion() throws {
        let bridge = makeBridge()
        let tab = try event(48)
        var rows = ["First fixture", "Second fixture", "Third fixture"]
        var selection = HUDSuggestionSelection()
        var hasHighlight = false
        var pasted: [String] = []
        bridge.suggestionCount = { rows.count }
        bridge.moveSuggestionSelection = { selection.move(by: $0, count: rows.count) }
        bridge.selectedSuggestionIndex = { hasHighlight ? selection.index(for: 3) : nil }
        bridge.applySuggestion = { index in
            guard rows.indices.contains(index) else { return false }
            pasted.append(rows[index])
            return true
        }

        XCTAssertNil(bridge.handle(.keyDown, event: tab))
        XCTAssertNil(bridge.handle(.keyDown, event: try event(126)))
        hasHighlight = true
        bridge.receive(.text("fixture"), repo: "/fixture", secure: false)
        XCTAssertNil(bridge.handle(.keyDown, event: tab))
        rows = ["Only fixture"]
        XCTAssertNil(bridge.handle(.keyDown, event: tab))
        rows = []
        bridge.hudVisibleForTarget = { _ in false }
        XCTAssertNotNil(bridge.handle(.keyDown, event: tab))
        XCTAssertEqual(pasted, ["First fixture", "Third fixture", "Only fixture"])
    }

    func testInputMethodShortcutsUsePhysicalKeysAndLeaveCandidateKeysAlone() throws {
        let bridge = makeBridge()
        bridge.isPlainKeyboardLayout = { false }
        bridge.suggestionCount = { 3 }
        var selection = HUDSuggestionSelection()
        var pasted: [Int] = []
        var dismissals = 0
        bridge.moveSuggestionSelection = { selection.move(by: $0, count: 3) }
        bridge.selectedSuggestionIndex = { selection.index(for: 3) }
        bridge.applySuggestion = { index in
            pasted.append(index)
            return pasted.count == 2
        }
        bridge.dismissHUD = { dismissals += 1; return dismissals == 1 }

        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(0, flags: [])))
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(18, flags: [])))
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(125, flags: [])))
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(48, flags: [])))
        XCTAssertEqual(bridge.prefix, "")
        XCTAssertNil(bridge.handle(.keyDown, event: try event(20)))
        XCTAssertNil(bridge.handle(.keyDown, event: try event(125)))
        XCTAssertNil(bridge.handle(.keyDown, event: try event(48)))
        XCTAssertNil(bridge.handle(.keyDown, event: try event(48)))
        XCTAssertNil(bridge.handle(.keyDown, event: try event(53, flags: [])))
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(53, flags: [])))

        bridge.currentTarget = { self.target(secure: true) }
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(19)))
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(48)))
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(53, flags: [])))
        XCTAssertEqual(pasted, [2, 1, 1])
        XCTAssertEqual(dismissals, 2)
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
            for chord in chords { XCTAssertNil(bridge.handle(.keyDown, event: chord)) }
        }
        let repeatNumber = try event(18)
        repeatNumber.setIntegerValueField(.keyboardEventAutorepeat, value: 1)
        XCTAssertNil(bridge.handle(.keyDown, event: repeatNumber))
        bridge.mode = .coexist
        bridge.isPlainKeyboardLayout = { false }
        for chord in chords { XCTAssertNotNil(bridge.handle(.keyDown, event: chord)) }
        bridge.isPlainKeyboardLayout = { true }
        visible = false
        for chord in chords { XCTAssertNotNil(bridge.handle(.keyDown, event: chord)) }
        visible = true
        bridge.currentTarget = { self.target(repo: "/other") }
        for chord in chords { XCTAssertNotNil(bridge.handle(.keyDown, event: chord)) }
        XCTAssertEqual(attempts, 0)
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
        XCTAssertNotNil(bridge.handle(.keyDown, event: held))
        XCTAssertNil(bridge.handle(.keyDown, event: undo))
        XCTAssertNil(bridge.handle(.keyDown, event: held))
        XCTAssertNotNil(bridge.handle(.keyDown, event: undo))
        hasUndo = true
        visible = false
        XCTAssertNotNil(bridge.handle(.keyDown, event: undo))
        visible = true
        bridge.currentTarget = { self.target(repo: "/other") }
        XCTAssertNotNil(bridge.handle(.keyDown, event: undo))
        bridge.currentTarget = { self.target(secure: true) }
        XCTAssertNotNil(bridge.handle(.keyDown, event: undo))
        bridge.isPlainKeyboardLayout = { false }
        XCTAssertNotNil(bridge.handle(.keyDown, event: undo))
        bridge.currentTarget = { destination }
        XCTAssertNil(bridge.handle(.keyDown, event: undo))
        XCTAssertNotNil(bridge.handle(.keyDown, event: undo))
        XCTAssertEqual(calls, 2)
    }

    private func makeBridge() -> InputBridge {
        let bridge = InputBridge(schedule: { _, _ in {} })
        bridge.currentTarget = { self.target() }
        bridge.hudVisibleForTarget = { _ in true }
        return bridge
    }

    private func target(secure: Bool = false, repo: String = "/fixture") -> ActiveTarget {
        let app = AXUIElementCreateApplication(getpid())
        return ActiveTarget(pid: getpid(), window: app, focus: app, repo: repo, frame: .zero,
                            acceptsPaste: !secure, secureInput: secure, terminalSession: nil)
    }

    private func event(_ code: CGKeyCode, flags: CGEventFlags = .maskAlternate) throws -> CGEvent {
        let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true))
        event.flags = flags
        return event
    }
}
