import ApplicationServices
import XCTest

@testable import PromptTab

final class HUDShortcutTests: XCTestCase {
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

    func testNumberEventPassesThroughIfPasteFailsOrTargetIsInactive() throws {
        let app = AXUIElementCreateApplication(getpid())
        let bridge = InputBridge(schedule: { _, _ in {} })
        bridge.currentTarget = { ActiveTarget(pid: getpid(), window: app, focus: app, repo: "/fixture", frame: .zero,
                                             acceptsPaste: true, secureInput: false, terminalSession: nil) }
        bridge.suggestionCount = { 2 }
        var applied: [Int] = []
        bridge.applyNumber = { applied.append($0); return $0 == 1 }
        func event(_ code: CGKeyCode) throws -> CGEvent {
            let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true))
            event.flags = .maskAlternate
            return event
        }
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(18)))
        XCTAssertNil(bridge.handle(.keyDown, event: try event(19)))
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(20)))
        bridge.currentTarget = { nil }
        XCTAssertNotNil(bridge.handle(.keyDown, event: try event(19)))
        XCTAssertEqual(applied, [0, 1])
    }
}
