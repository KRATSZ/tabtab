import XCTest

@testable import PromptTab

final class InputRingBufferTests: XCTestCase {
    func testJoinedGraphemesAreTrackedAndDeletedAsOneCharacter() {
        var buffer = RecentInput(capacity: 2)
        buffer.append("e")
        buffer.append("\u{301}")
        buffer.append("👩\u{200D}💻")
        XCTAssertEqual(buffer.recentText(), "e\u{301}👩\u{200D}💻")
        buffer.backspace()
        XCTAssertEqual(buffer.recentText(), "e\u{301}")
        buffer.backspace()
        XCTAssertEqual(buffer.recentText(), "")
    }
}
