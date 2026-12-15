import Foundation
import XCTest

@testable import PromptTab

final class SuggestionUndoTests: XCTestCase {
    func testHarnessEmptyParagraphDoesNotShiftUndoRange() {
        let zero = NSRange(location: 0, length: 0)
        let end = NSRange(location: 1, length: 0)
        let dsh = TargetPolicy.deepSeekHarness
        XCTAssertEqual(DraftSnapshot.editableText("\n", selection: zero, bundle: dsh, hasEmptyParagraph: true), "")
        XCTAssertEqual(DraftSnapshot.editableText("\n", selection: end, bundle: dsh, hasEmptyParagraph: true), "\n")
        XCTAssertEqual(DraftSnapshot.editableText("\n", selection: zero, bundle: dsh, hasEmptyParagraph: false), "\n")
        XCTAssertEqual(DraftSnapshot.editableText("\n", selection: zero, bundle: TargetPolicy.codex,
                                         hasEmptyParagraph: true), "")
        XCTAssertEqual(DraftSnapshot.editableText("\n", selection: zero, bundle: TargetPolicy.codex,
                                         hasEmptyParagraph: false), "\n")
        XCTAssertEqual(DraftSnapshot.editableText("\n", selection: end, bundle: TargetPolicy.codex,
                                         hasEmptyParagraph: true), "\n")
        XCTAssertEqual(DraftSnapshot.editableText("\n", selection: zero, bundle: "other",
                                         hasEmptyParagraph: true), "\n")
        XCTAssertEqual(DraftSnapshot.editableText("one\ntwo", selection: zero, bundle: dsh, hasEmptyParagraph: true), "one\ntwo")
    }

    func testUndoOfferExpiresEightSecondsAfterAdoption() {
        XCTAssertFalse(SuggestionUndo.isRecent(offeredAt: 10, now: 9))
        XCTAssertTrue(SuggestionUndo.isRecent(offeredAt: 10, now: 10))
        XCTAssertTrue(SuggestionUndo.isRecent(offeredAt: 10, now: 17.99))
        XCTAssertFalse(SuggestionUndo.isRecent(offeredAt: 10, now: 18))
    }

    func testUndoMatchesOnlyExactPasteAndRestoresMiddleOfDraft() throws {
        let originalCaret = NSRange(location: 3, length: 0)
        let original = DraftSnapshot(text: "前😀後", selection: originalCaret)
        let edit = try XCTUnwrap(SuggestionUndo(before: original, inserted: "\n請檢查"))
        XCTAssertEqual(edit.range, NSRange(location: 3, length: 4))
        let text = "前😀\n請檢查後"
        XCTAssertTrue(edit.matches(DraftSnapshot(text: text, selection: NSRange(location: 7, length: 0))))
        XCTAssertTrue(edit.matches(DraftSnapshot(text: text, selection: edit.range), selected: true))
        XCTAssertTrue(edit.isRestored(original))
        XCTAssertTrue(!edit.isRestored(DraftSnapshot(text: "前😀後!", selection: originalCaret)))
    }

    func testUndoRejectsNewTextMovedCursorAndPartialGrapheme() throws {
        let caret = NSRange(location: 1, length: 0)
        let before = DraftSnapshot(text: "a", selection: caret)
        let edit = try XCTUnwrap(SuggestionUndo(before: before, inserted: "é"))
        XCTAssertTrue(!edit.matches(DraftSnapshot(text: "bé", selection: NSRange(location: 2, length: 0))))
        XCTAssertTrue(!edit.matches(DraftSnapshot(text: "aé!", selection: NSRange(location: 2, length: 0))))
        XCTAssertTrue(!edit.matches(DraftSnapshot(text: "aé", selection: caret)))
        XCTAssertTrue(!edit.matches(DraftSnapshot(text: "ae\u{301}", selection: NSRange(location: 3, length: 0))))
        XCTAssertNil(SuggestionUndo(before: before, inserted: "\u{301}"))
        XCTAssertNil(SuggestionUndo(before: DraftSnapshot(text: "a", selection: NSRange(location: 0, length: 1)),
                                inserted: "b"))
    }

    func testDraftPollingDropsSamplesFromPreviousFocus() throws {
        var polling = DraftPolling()
        let previous = try XCTUnwrap(polling.beginRead())
        polling.reset()
        XCTAssertNil(polling.beginRead())
        XCTAssertTrue(!polling.finishRead(previous, text: "old session", at: 2))
        XCTAssertNil(polling.value)
        let fresh = try XCTUnwrap(polling.beginRead())
        XCTAssertTrue(polling.finishRead(fresh, text: "new session", at: 3))
        XCTAssertNil(polling.value)
        XCTAssertEqual(polling.delay(at: 6), 0)
        let confirm = try XCTUnwrap(polling.beginRead())
        XCTAssertTrue(polling.finishRead(confirm, text: "new session", at: 6))
        XCTAssertEqual(polling.value, "new session")
        XCTAssertNil(polling.delay(at: 6))
    }

    func testNarrowHUDHitsWholeRowsAndUndoWithoutStealingControls() {
        let size = CGSize(width: 160, height: 160)
        func hit(_ x: CGFloat, _ y: CGFloat) -> HUDLayout.Hit? {
            HUDLayout.hit(at: CGPoint(x: x, y: size.height - y), size: size, suggestions: 2,
                          rowHeight: HUDLayout.compactRowHeight, showsRecap: true, showsUndo: true)
        }
        for x: CGFloat in [13, 80, 147] {
            XCTAssertEqual(hit(x, 40), .undo)
            XCTAssertEqual(hit(x, 68), .suggestion(0))
            XCTAssertEqual(hit(x, 94), .suggestion(1))
            XCTAssertNil(hit(x, 64))
        }
        XCTAssertNil(hit(12, 70))
        XCTAssertEqual(hit(147, 18), .dismiss)
        XCTAssertEqual(hit(103, 18), .toggleRecap)
    }

    func testUndoCopyExistsInAllLanguages() throws {
        for locale in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: locale)
            for key in ["Undo added text", "Added text removed.", "Couldn’t undo because the draft or cursor changed.",
                        "Couldn’t undo safely in this input.", "Couldn’t undo because the AI input changed.",
                        "Check your draft to confirm the undo.", "Demo draft"] {
                XCTAssertNotNil(strings[key])
            }
        }
    }
}
