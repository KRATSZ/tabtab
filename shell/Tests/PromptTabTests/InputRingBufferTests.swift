import XCTest
@testable import PromptTab

final class InputRingBufferTests: XCTestCase {
    // Test double records calls against the P1 interface. P0 has no storage implementation.
    private struct Spy: InputRingBuffer {
        var operations: [String] = []
        mutating func append(_ text: String) { operations.append(text) }
        func recentText() -> String { "test snapshot" }
        mutating func reset() { operations.append("reset") }
    }

    func testAppendReadAndResetInterface() {
        var buffer: any InputRingBuffer = Spy()
        buffer.append("sample")
        XCTAssertEqual(buffer.recentText(), "test snapshot")
        buffer.reset()
        XCTAssertEqual((buffer as? Spy)?.operations, ["sample", "reset"])
    }
}
