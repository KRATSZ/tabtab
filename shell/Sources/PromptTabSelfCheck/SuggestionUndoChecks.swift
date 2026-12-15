import Foundation
import PromptTab

struct SuggestionUndoChecks {
    func testHarnessEmptyParagraphDoesNotShiftUndoRange() {
        let zero = NSRange(location: 0, length: 0)
        let end = NSRange(location: 1, length: 0)
        let dsh = TargetPolicy.deepSeekHarness
        checkEqual(DraftSnapshot.editableText("\n", selection: zero, bundle: dsh, hasEmptyParagraph: true), "")
        checkEqual(DraftSnapshot.editableText("\n", selection: end, bundle: dsh, hasEmptyParagraph: true), "\n")
        checkEqual(DraftSnapshot.editableText("\n", selection: zero, bundle: dsh, hasEmptyParagraph: false), "\n")
        checkEqual(DraftSnapshot.editableText("\n", selection: zero, bundle: TargetPolicy.codex,
                                         hasEmptyParagraph: true), "")
        checkEqual(DraftSnapshot.editableText("\n", selection: zero, bundle: TargetPolicy.codex,
                                         hasEmptyParagraph: false), "\n")
        checkEqual(DraftSnapshot.editableText("\n", selection: end, bundle: TargetPolicy.codex,
                                         hasEmptyParagraph: true), "\n")
        checkEqual(DraftSnapshot.editableText("\n", selection: zero, bundle: "other",
                                         hasEmptyParagraph: true), "\n")
        checkEqual(DraftSnapshot.editableText("one\ntwo", selection: zero, bundle: dsh, hasEmptyParagraph: true), "one\ntwo")
    }

    func testUndoOfferExpiresEightSecondsAfterAdoption() {
        checkFalse(SuggestionUndo.isRecent(offeredAt: 10, now: 9))
        checkTrue(SuggestionUndo.isRecent(offeredAt: 10, now: 10))
        checkTrue(SuggestionUndo.isRecent(offeredAt: 10, now: 17.99))
        checkFalse(SuggestionUndo.isRecent(offeredAt: 10, now: 18))
    }

    func testUndoMatchesOnlyExactPasteAndRestoresMiddleOfDraft() throws {
        let originalCaret = NSRange(location: 3, length: 0)
        let original = DraftSnapshot(text: "前😀後", selection: originalCaret)
        let edit = try unwrap(SuggestionUndo(before: original, inserted: "\n請檢查"))
        checkEqual(edit.range, NSRange(location: 3, length: 4))
        let text = "前😀\n請檢查後"
        checkTrue(edit.matches(DraftSnapshot(text: text, selection: NSRange(location: 7, length: 0))))
        checkTrue(edit.matches(DraftSnapshot(text: text, selection: edit.range), selected: true))
        checkTrue(edit.isRestored(original))
        checkTrue(!edit.isRestored(DraftSnapshot(text: "前😀後!", selection: originalCaret)))
    }

    func testUndoRejectsNewTextMovedCursorAndPartialGrapheme() throws {
        let caret = NSRange(location: 1, length: 0)
        let before = DraftSnapshot(text: "a", selection: caret)
        let edit = try unwrap(SuggestionUndo(before: before, inserted: "é"))
        checkTrue(!edit.matches(DraftSnapshot(text: "bé", selection: NSRange(location: 2, length: 0))))
        checkTrue(!edit.matches(DraftSnapshot(text: "aé!", selection: NSRange(location: 2, length: 0))))
        checkTrue(!edit.matches(DraftSnapshot(text: "aé", selection: caret)))
        checkTrue(!edit.matches(DraftSnapshot(text: "ae\u{301}", selection: NSRange(location: 3, length: 0))))
        checkNil(SuggestionUndo(before: before, inserted: "\u{301}"))
        checkNil(SuggestionUndo(before: DraftSnapshot(text: "a", selection: NSRange(location: 0, length: 1)),
                                inserted: "b"))
    }

    func testDraftPollingDropsSamplesFromPreviousFocus() throws {
        var polling = DraftPolling()
        let previous = try unwrap(polling.beginRead())
        polling.reset()
        checkNil(polling.beginRead())
        checkTrue(!polling.finishRead(previous, text: "old session", at: 2))
        checkNil(polling.value)
        let fresh = try unwrap(polling.beginRead())
        checkTrue(polling.finishRead(fresh, text: "new session", at: 3))
        checkNil(polling.value)
        checkEqual(polling.delay(at: 6), 0)
        let confirm = try unwrap(polling.beginRead())
        checkTrue(polling.finishRead(confirm, text: "new session", at: 6))
        checkEqual(polling.value, "new session")
        checkNil(polling.delay(at: 6))
    }

    func testNarrowHUDHitsWholeRowsAndUndoWithoutStealingControls() {
        let size = CGSize(width: 160, height: 160)
        func hit(_ x: CGFloat, _ y: CGFloat) -> HUDLayout.Hit? {
            HUDLayout.hit(at: CGPoint(x: x, y: size.height - y), size: size, suggestions: 2,
                          rowHeight: HUDLayout.compactRowHeight, showsRecap: true, showsUndo: true)
        }
        for x: CGFloat in [13, 80, 147] {
            checkEqual(hit(x, 40), .undo)
            checkEqual(hit(x, 68), .suggestion(0))
            checkEqual(hit(x, 94), .suggestion(1))
            checkNil(hit(x, 64))
        }
        checkNil(hit(12, 70))
        checkEqual(hit(147, 18), .dismiss)
        checkEqual(hit(103, 18), .toggleRecap)
    }

    func testUndoCopyExistsInAllLanguages() throws {
        for locale in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: locale)
            for key in ["Undo added text", "Added text removed.", "Couldn’t undo because the draft or cursor changed.",
                        "Couldn’t undo safely in this input.", "Couldn’t undo because the AI input changed.",
                        "Check your draft to confirm the undo.", "Demo draft"] {
                checkNotNil(strings[key])
            }
        }
    }
}
