import PromptTab

struct SuggestionFeedbackChecks {
    func testRefreshAndHideCountEachUnansweredDisplayOnce() {
        var feedback = SuggestionFeedback()
        checkNil(feedback.show(["A"], at: 0))
        checkNil(feedback.show(["A", "B"], at: 1))
        checkNil(feedback.show(["A", "B", "C"], at: 2))
        checkEqual(feedback.dismiss(at: 3)?.event, .dismissed)
        checkNil(feedback.show([], at: 4))
        checkNil(feedback.show(["A", "B"], at: 5))
        checkEqual(feedback.adopt("B", expectedDraft: "B", at: 6).event, .adopted)
        checkNil(feedback.show(["A", "B", "C"], at: 7))
        checkNil(feedback.show([], at: 8))
        feedback = SuggestionFeedback()
        checkNil(feedback.show(["First full suggestion", "Second suggestion"], at: 0))
        checkNil(feedback.show(["First full suggestion", "Second suggestion"], at: 1))
        let replaced = feedback.show(["New suggestion"], at: 2)
        checkEqual(replaced?.event, .ignored)
        checkEqual(replaced?.text, "First full suggestion")
        checkEqual(feedback.show([], at: 3)?.text, "New suggestion")
        checkNil(feedback.show([], at: 4))
        checkNil(feedback.show(["Dismiss this"], at: 5))
        checkEqual(feedback.dismiss(at: 6)?.event, .dismissed)
        checkNil(feedback.show([], at: 7))
    }

    func testDismissalRecordsOnlyLatestDraftOnEmpty() {
        var feedback = SuggestionFeedback()
        checkNil(feedback.show(["First suggestion"], at: 0))
        checkNil(feedback.observeDraft("先跑导出测试", at: 1))
        checkEqual(feedback.dismiss(at: 2)?.text, "First suggestion")
        checkNil(feedback.show([], at: 3))
        checkNil(feedback.observeDraft("先跑导出测试\n把报错贴出来", at: 4))
        checkNil(feedback.observeDraft(nil, at: 5))
        let sent = feedback.observeDraft("  \n", at: 6)
        checkEqual(sent?.event, .corrected)
        checkEqual(sent?.text, "先跑导出测试\n把报错贴出来")
        checkNil(feedback.observeDraft("", at: 7))
        checkNil(feedback.observeDraft("This subsequent message is unrelated", at: 8))
        checkNil(feedback.observeDraft("", at: 9))
    }

    func testIgnoredCorrectionRequiresSameTargetSixCharactersAnd120Seconds() {
        var feedback = SuggestionFeedback()
        for reset in [false, true] {
            checkNil(feedback.show(["First suggestion"], at: 0))
            checkEqual(feedback.show([], at: 1)?.event, .ignored)
            checkNil(feedback.observeDraft("一二三四五", at: 2))
            checkNil(feedback.observeDraft("", at: 3))
            checkNil(feedback.observeDraft("一二三四五六", at: 120))
            if reset { feedback.discardDraft() }
            checkEqual(feedback.observeDraft("", at: 121)?.text, reset ? nil : "一二三四五六")
        }
        checkNil(feedback.show(["First suggestion"], at: 0))
        checkEqual(feedback.show([], at: 1)?.event, .ignored)
        checkNil(feedback.observeDraft("Older independent draft", at: 120))
        checkNil(feedback.observeDraft("", at: 121.1))
    }

    func testAdoptionComparesAgainstWholePastedDraftAndSurvivesRefresh() {
        var feedback = SuggestionFeedback()
        let expectation = "Existing text\nCheck the export tests"
        checkNil(feedback.show(["Check the export tests"], at: 0))
        let adopted = feedback.adopt("Check the export tests", expectedDraft: expectation, at: 1)
        checkEqual(adopted.event, .adopted)
        checkEqual(adopted.text, "Check the export tests")
        checkNil(feedback.show(["New suggestion after pasting"], at: 2))
        checkEqual(feedback.show([], at: 3)?.event, .ignored)
        checkNil(feedback.observeDraft(expectation, at: 4))
        checkNil(feedback.observeDraft("", at: 5))

        checkNil(feedback.show(["Check the export tests"], at: 6))
        let secondAdoption = feedback.adopt("Check the export tests", expectedDraft: expectation, at: 7)
        checkNil(feedback.observeDraft("Stale before adoption", at: 6.5))
        checkNil(feedback.observeDraft("", at: 8))
        checkEqual(feedback.dismiss(at: 9)?.event, .dismissed)
        checkNil(feedback.show([], at: 10))
        let edited = expectation + ", especially for empty values"
        checkNil(feedback.observeDraft(edited, at: 11))
        let correction = feedback.observeDraft("", at: 12)
        checkEqual(correction?.text, edited)
        checkEqual(correction?.adoptionID, secondAdoption.eventID)
        checkEqual(correction?.editedTimes, 1)
        checkNil(feedback.observeDraft("Check the separate report", at: 13))
        feedback.expectSubmission(at: 14)
        checkEqual(feedback.observeDraft("", at: 14.1)?.text, "Check the separate report")
    }

    func testUnverifiedPasteNeedsAnObservedBaseline() {
        var feedback = SuggestionFeedback()
        _ = feedback.adopt("Check the export tests", expectedDraft: nil, at: 0)
        checkNil(feedback.observeDraft("Unverified content", at: 1))
        checkNil(feedback.observeDraft("", at: 2))
        checkNil(feedback.observeDraft("Check the export tests", at: 3))
        checkNil(feedback.observeDraft("Check the failed export tests", at: 4))
        checkEqual(feedback.observeDraft("", at: 5)?.text, "Check the failed export tests")
    }
}
