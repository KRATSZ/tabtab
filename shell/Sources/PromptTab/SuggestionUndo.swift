import ApplicationServices
import Foundation

package struct DraftSnapshot {
    let text: String
    let selection: NSRange

    package init(text: String, selection: NSRange) {
        self.text = text
        self.selection = selection
    }

    init?(target: ActiveTarget) {
        // A bounded, exact AX value is needed. The short preview used for context is lossy.
        guard target.terminalSession == nil, let focus = target.focus, let selection = AXRead.selectedRange(focus),
            let text = Self.readText(focus)
        else { return nil }
        let editable = Self.editableText(text, selection: selection, bundle: target.appBundle,
                                         hasEmptyParagraph: Self.hasEmptyParagraph(focus))
        guard AXRead.selectedRange(focus) == selection else { return nil }
        self.init(text: editable, selection: selection)
    }

    package static func editableText(
        _ text: String, selection: NSRange, bundle: String, hasEmptyParagraph: @autoclosure () -> Bool
    ) -> String {
        // Codex and Harness expose a lone empty contenteditable paragraph as one newline at caret zero.
        guard (bundle == TargetPolicy.deepSeekHarness || bundle == TargetPolicy.codex), text == "\n", selection == NSRange(location: 0, length: 0),
            hasEmptyParagraph() else { return text }
        return ""
    }

    private static func hasEmptyParagraph(_ focus: AXUIElement) -> Bool {
        guard let children: [AXUIElement] = AXRead.attribute(focus, kAXChildrenAttribute), children.count == 1,
            AXRead.attribute(children[0], kAXRoleAttribute) == kAXGroupRole else { return false }
        var count = 0
        return AXUIElementGetAttributeValueCount(children[0], kAXChildrenAttribute as CFString, &count) == .success
            && count == 0
    }

    func matchesText(_ other: String) -> Bool { text.utf16.elementsEqual(other.utf16) }

    var endCaret: NSRange { NSRange(location: text.utf16.count, length: 0) }

    private static func readText(_ element: AXUIElement) -> String? {
        let limit = 16_384
        if let length: Int = AXRead.attribute(element, kAXNumberOfCharactersAttribute) {
            guard (0...limit).contains(length) else { return nil }
            if let text = AXRead.text(element, in: NSRange(location: 0, length: length)) { return text }
        }
        guard let value: String = AXRead.attribute(element, kAXValueAttribute), value.utf16.count <= limit else { return nil }
        return value
    }
}

package struct SuggestionUndo {
    package static let offerDuration: TimeInterval = 8

    package static func isRecent(offeredAt: TimeInterval, now: TimeInterval) -> Bool {
        now >= offeredAt && now - offeredAt < offerDuration
    }

    let expected: String
    package let range: NSRange
    let inserted: String
    let preservedSelection: NSRange?
    package init?(before: DraftSnapshot, inserted: String, preserving selection: NSRange? = nil) {
        let caret = before.selection
        guard caret.length == 0, !inserted.isEmpty,
            let index = Self.graphemeRange(caret, in: before.text)?.lowerBound else { return nil }
        expected = String(before.text[..<index]) + inserted + before.text[index...]
        range = NSRange(location: caret.location, length: inserted.utf16.count)
        self.inserted = inserted
        preservedSelection = selection
        // A deletion must never split a grapheme that now includes original draft text.
        guard Self.graphemeRange(range, in: expected) != nil else { return nil }
    }

    private static func graphemeRange(_ range: NSRange, in text: String) -> Range<String.Index>? {
        guard let indices = Range(range, in: text),
            indices.lowerBound == text.endIndex || text.indices.contains(indices.lowerBound),
            indices.upperBound == text.endIndex || text.indices.contains(indices.upperBound)
        else { return nil }
        return indices
    }

    var caretAfter: NSRange { NSRange(location: NSMaxRange(range), length: 0) }

    package func matches(_ draft: DraftSnapshot, selected: Bool = false) -> Bool {
        let matchesSelection = selected ? draft.selection == range
            : draft.selection == caretAfter || draft.selection == preservedSelection
        return matchesSelection && draft.text.utf16.elementsEqual(expected.utf16)
    }

    package func isRestored(_ draft: DraftSnapshot) -> Bool {
        guard draft.selection == NSRange(location: range.location, length: 0),
            let removed = Range(range, in: expected) else { return false }
        let original = expected[..<removed.lowerBound] + expected[removed.upperBound...]
        return draft.text.utf16.elementsEqual(original.utf16)
    }
}
