import Foundation
#if !SELF_CHECK
import XCTest
#endif

@testable import PromptTab

@MainActor
final class CardTests: XCTestCase {
    func testSummonDefaultsToOptionTab() { XCTAssertTrue(CardRegression.summonDefaultsToOptionTab()) }
    func testCardsAndNotesStayInTheirOwnAppWithoutInputFocus() { XCTAssertTrue(CardRegression.cardsAndNotesStayInTheirOwnApp()) }
    func testCodexWorkspaceIndex() throws { XCTAssertTrue(try CardRegression.codexWorkspaceIndex()) }
    func testSessionCardDisplay() { XCTAssertTrue(CardRegression.sessionCardDisplay()) }
    func testRequestContract() { XCTAssertTrue(CardRegression.requestContract()) }
    func testSessionCardIsolation() { XCTAssertTrue(CardRegression.sessionCardIsolation()) }
    func testUnavailableKeepsMatchedNote() { XCTAssertTrue(CardRegression.unavailableKeepsMatchedNote()) }
    func testWrongSessionCannotReplaceLockedNote() { XCTAssertTrue(CardRegression.wrongSessionCannotReplaceLockedNote()) }
    func testSwitchFlushesOldNote() { XCTAssertTrue(CardRegression.switchFlushesOldNote()) }
    func testLateReadIsIgnored() { XCTAssertTrue(CardRegression.lateReadIsIgnored()) }
    func testRefreshWaitsForLatestSave() { XCTAssertTrue(CardRegression.refreshWaitsForLatestSave()) }
    func testEditWinsAfterSaveDuringRefresh() { XCTAssertTrue(CardRegression.editWinsAfterSaveDuringRefresh()) }
    func testRapidReopenKeepsNewerWrite() { XCTAssertTrue(CardRegression.rapidReopenKeepsNewerWrite()) }
    func testFailedSavePreventsRefreshAndCanRetry() { XCTAssertTrue(CardRegression.failedSavePreventsRefreshAndCanRetry()) }
    func testQuitDrainsHiddenAndVisibleWrites() { XCTAssertTrue(CardRegression.quitDrainsHiddenAndVisibleWrites()) }
    func testNoteByteLimit() { XCTAssertTrue(CardRegression.noteByteLimit()) }
    func testDebouncedNoteSave() { XCTAssertTrue(CardRegression.debouncedNoteSave()) }
    func testNoteRoundTripWithLocalEngine() throws {
        let entry = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("engine/src/index.ts")
        XCTAssertTrue(try CardRegression.noteRoundTrip(entry: entry))
    }
    func testPlacementUsesInputOrLowerRight() { XCTAssertTrue(CardRegression.placementUsesInputOrLowerRight()) }
    func testEscapeProtectsComposition() { XCTAssertTrue(CardRegression.escapeProtectsComposition()) }
}
