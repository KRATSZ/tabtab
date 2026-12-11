import PromptTab
import XCTest

final class SummonPresentationTests: XCTestCase {
    func testFirstPressWaitsForFocusThatArrivesAfter300Milliseconds() {
        let retry = SummonRetry(pid: 42, startedAt: 10)
        for poll in 0...2 {
            let elapsed = Double(poll) * SummonRetry.interval
            XCTAssertEqual(retry.decision(frontmostPID: 42, hasFocus: elapsed >= 0.3, now: 10 + elapsed),
                       poll < 2 ? .retry : .reveal)
        }
        let presentation = SummonPresentation(
            explicit: true, acceptsPaste: true, wasRevealed: false, hasTarget: true,
            sessionChanged: false, destinationChanged: false, hadTarget: true)
        XCTAssertTrue(presentation.revealed)
        XCTAssertFalse(presentation.showFailure)
    }

    func testPendingSummonTimesOutAndCancelsOnFrontmostChange() {
        let retry = SummonRetry(pid: 42, startedAt: 10)
        XCTAssertEqual(retry.decision(frontmostPID: 42, hasFocus: false, now: 10.89), .retry)
        XCTAssertEqual(retry.decision(frontmostPID: 42, hasFocus: false, now: 10.90), .timeout)
        XCTAssertEqual(retry.decision(frontmostPID: 43, hasFocus: true, now: 10.3), .cancel)
        XCTAssertEqual(retry.decision(frontmostPID: nil, hasFocus: false, now: 10.3), .cancel)
        let timeout = SummonPresentation(
            explicit: true, acceptsPaste: false, wasRevealed: false, hasTarget: false,
            sessionChanged: false, destinationChanged: false, hadTarget: false)
        XCTAssertTrue(timeout.showFailure)
        XCTAssertFalse(timeout.revealed)
    }

    func testFirstPressOnNewInputRevealsWithoutHidingForTheSwitch() {
        for sessionChanged in [false, true] {
            let presentation = SummonPresentation(
                explicit: true, acceptsPaste: true, wasRevealed: true, hasTarget: true,
                sessionChanged: sessionChanged, destinationChanged: true, hadTarget: true)
            XCTAssertTrue(presentation.revealed)
            XCTAssertFalse(presentation.hideForSwitch)
        }
        let automatic = SummonPresentation(
            explicit: false, acceptsPaste: true, wasRevealed: true, hasTarget: true,
            sessionChanged: false, destinationChanged: true, hadTarget: true)
        XCTAssertFalse(automatic.revealed)
        XCTAssertTrue(automatic.hideForSwitch)
    }

    func testExplicitSummonClearsDismissalAndKeepsVisibleHUDOpen() {
        for wasRevealed in [false, true] {
            let presentation = SummonPresentation(
                explicit: true, acceptsPaste: true, wasRevealed: wasRevealed, hasTarget: true,
                sessionChanged: false, destinationChanged: false, hadTarget: true)
            XCTAssertTrue(presentation.revealed)
            XCTAssertTrue(presentation.clearDismissal)
            XCTAssertFalse(presentation.hideForSwitch)
        }
    }
    func testAccessibilityGrantRetriesOnceInTheOriginalApplication() {
        var retry = AccessibilityRetry()
        XCTAssertEqual(AccessibilityRetry.interval, 2)
        XCTAssertEqual(AccessibilityRetry.settingsPane.lastPathComponent, "Security.prefPane")
        XCTAssertFalse(retry.isChecking)
        retry.opened(for: 42)
        XCTAssertTrue(retry.isChecking)
        XCTAssertFalse(retry.observed(granted: false))
        XCTAssertFalse(retry.takeRetry(for: 42))
        XCTAssertTrue(retry.observed(granted: true))
        XCTAssertFalse(retry.isChecking)
        XCTAssertFalse(retry.takeRetry(for: 43))
        XCTAssertTrue(retry.takeRetry(for: 42))
        XCTAssertFalse(retry.takeRetry(for: 42))
    }

    func testStarterCardsAppearOnlyOnTheFirstEmptyHUD() throws {
        var guide = WarmupGuide(seen: false)
        XCTAssertFalse(guide.offersCards(draft: nil))
        XCTAssertFalse(guide.offersCards(draft: "已有草稿"))
        XCTAssertTrue(guide.offersCards(draft: ""))
        XCTAssertTrue(guide.presented(cards: true))
        XCTAssertTrue(guide.isShowing)
        XCTAssertFalse(guide.presented(cards: true))
        guide.finish()
        XCTAssertFalse(guide.offersCards(draft: ""))
        XCTAssertFalse(WarmupGuide(seen: true).offersCards(draft: ""))

        let keys = IntentCopy.starters + [IntentCopy.starterTitle, IntentCopy.verify, IntentCopy.accessibility,
            IntentCopy.openAccessibility, IntentCopy.waitingForAccessibility, IntentCopy.settingsFailed,
            IntentCopy.phraseTitle, IntentCopy.phraseQuestion, IntentCopy.phraseSimilarity, IntentCopy.phraseCount]
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            for key in keys { XCTAssertTrue(strings[key]?.isEmpty == false) }
        }
    }

}
