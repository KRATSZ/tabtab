import PromptTab

struct InputRingBufferChecks {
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
        checkEqual(buffer.recentText(), "test snapshot")
        buffer.reset()
        checkEqual((buffer as? Spy)?.operations, ["sample", "reset"])
    }
}
