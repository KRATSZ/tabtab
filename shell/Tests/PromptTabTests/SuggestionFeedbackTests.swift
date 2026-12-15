import XCTest

@testable import PromptTab

final class SuggestionFeedbackTests: XCTestCase {
    func testRefreshAndHideCountEachUnansweredDisplayOnce() {
        var feedback = SuggestionFeedback()
        XCTAssertNil(feedback.show(["A"], at: 0))
        XCTAssertNil(feedback.show(["A", "B"], at: 1))
        XCTAssertNil(feedback.show(["A", "B", "C"], at: 2))
        XCTAssertEqual(feedback.dismiss(at: 3)?.event, .dismissed)
        XCTAssertNil(feedback.show([], at: 4))
        XCTAssertNil(feedback.show(["A", "B"], at: 5))
        XCTAssertEqual(feedback.adopt("B", expectedDraft: "B", at: 6).event, .adopted)
        XCTAssertNil(feedback.show(["A", "B", "C"], at: 7))
        XCTAssertNil(feedback.show([], at: 8))
        feedback = SuggestionFeedback()
        XCTAssertNil(feedback.show(["First full suggestion", "Second suggestion"], at: 0))
        XCTAssertNil(feedback.show(["First full suggestion", "Second suggestion"], at: 1))
        let replaced = feedback.show(["New suggestion"], at: 2)
        XCTAssertEqual(replaced?.event, .ignored)
        XCTAssertEqual(replaced?.text, "First full suggestion")
        XCTAssertEqual(feedback.show([], at: 3)?.text, "New suggestion")
        XCTAssertNil(feedback.show([], at: 4))
        XCTAssertNil(feedback.show(["Dismiss this"], at: 5))
        XCTAssertEqual(feedback.dismiss(at: 6)?.event, .dismissed)
        XCTAssertNil(feedback.show([], at: 7))
    }

    func testDismissalRecordsOnlyLatestDraftOnEmpty() {
        var feedback = SuggestionFeedback()
        XCTAssertNil(feedback.show(["First suggestion"], at: 0))
        XCTAssertNil(feedback.observeDraft("先跑导出测试", at: 1))
        XCTAssertEqual(feedback.dismiss(at: 2)?.text, "First suggestion")
        XCTAssertNil(feedback.show([], at: 3))
        XCTAssertNil(feedback.observeDraft("先跑导出测试\n把报错贴出来", at: 4))
        XCTAssertNil(feedback.observeDraft(nil, at: 5))
        let sent = feedback.observeDraft("  \n", at: 6)
        XCTAssertEqual(sent?.event, .corrected)
        XCTAssertEqual(sent?.text, "先跑导出测试\n把报错贴出来")
        XCTAssertNil(feedback.observeDraft("", at: 7))
        XCTAssertNil(feedback.observeDraft("This subsequent message is unrelated", at: 8))
        XCTAssertNil(feedback.observeDraft("", at: 9))
    }

    func testIgnoredCorrectionRequiresSameTargetSixCharactersAnd120Seconds() {
        var feedback = SuggestionFeedback()
        for reset in [false, true] {
            XCTAssertNil(feedback.show(["First suggestion"], at: 0))
            XCTAssertEqual(feedback.show([], at: 1)?.event, .ignored)
            XCTAssertNil(feedback.observeDraft("一二三四五", at: 2))
            XCTAssertNil(feedback.observeDraft("", at: 3))
            XCTAssertNil(feedback.observeDraft("一二三四五六", at: 120))
            if reset { feedback.discardDraft() }
            XCTAssertEqual(feedback.observeDraft("", at: 121)?.text, reset ? nil : "一二三四五六")
        }
        XCTAssertNil(feedback.show(["First suggestion"], at: 0))
        XCTAssertEqual(feedback.show([], at: 1)?.event, .ignored)
        XCTAssertNil(feedback.observeDraft("Older independent draft", at: 120))
        XCTAssertNil(feedback.observeDraft("", at: 121.1))
    }

    func testAdoptionComparesAgainstWholePastedDraftAndSurvivesRefresh() {
        var feedback = SuggestionFeedback()
        let expectation = "Existing text\nCheck the export tests"
        XCTAssertNil(feedback.show(["Check the export tests"], at: 0))
        let adopted = feedback.adopt("Check the export tests", expectedDraft: expectation, at: 1)
        XCTAssertEqual(adopted.event, .adopted)
        XCTAssertEqual(adopted.text, "Check the export tests")
        XCTAssertNil(feedback.show(["New suggestion after pasting"], at: 2))
        XCTAssertEqual(feedback.show([], at: 3)?.event, .ignored)
        XCTAssertNil(feedback.observeDraft(expectation, at: 4))
        XCTAssertNil(feedback.observeDraft("", at: 5))

        XCTAssertNil(feedback.show(["Check the export tests"], at: 6))
        let secondAdoption = feedback.adopt("Check the export tests", expectedDraft: expectation, at: 7)
        XCTAssertNil(feedback.observeDraft("Stale before adoption", at: 6.5))
        XCTAssertNil(feedback.observeDraft("", at: 8))
        XCTAssertEqual(feedback.dismiss(at: 9)?.event, .dismissed)
        XCTAssertNil(feedback.show([], at: 10))
        let edited = expectation + ", especially for empty values"
        XCTAssertNil(feedback.observeDraft(edited, at: 11))
        let correction = feedback.observeDraft("", at: 12)
        XCTAssertEqual(correction?.text, edited)
        XCTAssertEqual(correction?.adoptionID, secondAdoption.eventID)
        XCTAssertEqual(correction?.editedTimes, 1)
        XCTAssertNil(feedback.observeDraft("Check the separate report", at: 13))
        feedback.expectSubmission(at: 14)
        XCTAssertEqual(feedback.observeDraft("", at: 14.1)?.text, "Check the separate report")
    }

    func testUnverifiedPasteNeedsAnObservedBaseline() {
        var feedback = SuggestionFeedback()
        _ = feedback.adopt("Check the export tests", expectedDraft: nil, at: 0)
        XCTAssertNil(feedback.observeDraft("Unverified content", at: 1))
        XCTAssertNil(feedback.observeDraft("", at: 2))
        XCTAssertNil(feedback.observeDraft("Check the export tests", at: 3))
        XCTAssertNil(feedback.observeDraft("Check the failed export tests", at: 4))
        XCTAssertEqual(feedback.observeDraft("", at: 5)?.text, "Check the failed export tests")
    }
}
