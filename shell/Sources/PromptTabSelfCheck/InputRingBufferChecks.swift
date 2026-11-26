import PromptTab

struct InputRingBufferChecks {
    func testJoinedGraphemesAreTrackedAndDeletedAsOneCharacter() {
        var buffer = RecentInput(capacity: 2)
        buffer.append("e")
        buffer.append("\u{301}")
        buffer.append("👩\u{200D}💻")
        checkEqual(buffer.recentText(), "e\u{301}👩\u{200D}💻")
        buffer.backspace()
        checkEqual(buffer.recentText(), "e\u{301}")
        buffer.backspace()
        checkEqual(buffer.recentText(), "")
    }
}
