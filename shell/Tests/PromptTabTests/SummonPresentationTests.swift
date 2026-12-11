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
}
