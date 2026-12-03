import AppKit
import XCTest

@testable import PromptTab

final class HUDPlacementTests: XCTestCase {
    private let primary = HUDPlacement.Display(
        frame: CGRect(x: 0, y: 0, width: 1440, height: 900),
        visibleFrame: CGRect(x: 0, y: 45, width: 1440, height: 825))

    func testSmallWindowFitsWithoutCoveringAnotherWindow() throws {
        let target = CGRect(x: 50, y: 100, width: 195, height: 160)
        let appKitTarget = CGRect(x: 50, y: 640, width: 195, height: 160)
        let placement = try XCTUnwrap(HUDPlacement.fit(for: target, primary: primary.frame, displays: [primary], rows: 3,
                                                       showsFooter: true, wrapsSuggestions: true))
        let frame = placement.frame
        XCTAssertTrue(appKitTarget.contains(frame))
        XCTAssertEqual(frame.width, 175)
        XCTAssertEqual(placement.rowHeight, HUDLayout.compactRowHeight)
        XCTAssertNil(HUDPlacement.fit(for: target.insetBy(dx: 0, dy: 30), primary: primary.frame, displays: [primary],
                                       rows: 3, showsFooter: true, wrapsSuggestions: true))
    }

    func testFullScreenAndMixedDisplayPointsWithNegativeCoordinates() throws {
        let left = HUDPlacement.Display(
            frame: CGRect(x: -1920, y: -200, width: 1920, height: 1080),
            visibleFrame: CGRect(x: -1920, y: -200, width: 1920, height: 1055))
        let spanningAX = CGRect(x: -410, y: 400, width: 500, height: 600)
        let spanning = try XCTUnwrap(HUDPlacement.fit(for: spanningAX, primary: primary.frame,
                                                      displays: [primary, left], rows: 3,
                                                      showsFooter: false, wrapsSuggestions: true))
        XCTAssertTrue(left.visibleFrame.contains(spanning.frame))
        XCTAssertEqual(spanning.frame.width, 390)
        XCTAssertEqual(spanning.rowHeight, HUDLayout.expandedRowHeight)
        let fullScreenAX = CGRect(x: -1920, y: 20, width: 1920, height: 1080)
        let fullScreen = try XCTUnwrap(HUDPlacement.fit(for: fullScreenAX, primary: primary.frame,
                                                        displays: [primary, left], rows: 8,
                                                        showsFooter: true, wrapsSuggestions: false)).frame
        XCTAssertTrue(left.visibleFrame.contains(fullScreen))
        XCTAssertEqual(fullScreen.width, 640)
        XCTAssertEqual(fullScreen.minY, left.visibleFrame.minY + 12)
    }
}

extension HUDPlacementTests {
    func testHUDAnchorsAboveFocusedInputAndFlipsBelowWhenThereIsNoRoom() throws {
        let window = CGRect(x: 100, y: 100, width: 1000, height: 700)
        let input = CGRect(x: 300, y: 600, width: 600, height: 42)
        let placement = try XCTUnwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: true, wrapsSuggestions: false, anchor: input))
        XCTAssertEqual(placement.frame.width, 600)
        XCTAssertEqual(placement.frame.midX, 600, accuracy: 0.5)
        XCTAssertEqual(placement.frame.minY, 308, accuracy: 0.5)
        let highInput = CGRect(x: 300, y: 20, width: 600, height: 42)
        let flipped = try XCTUnwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: true, wrapsSuggestions: true, anchor: highInput))
        XCTAssertEqual(flipped.rowHeight, HUDLayout.expandedRowHeight)
        XCTAssertEqual(flipped.frame.maxY, 830, accuracy: 0.5)
        let plain = try XCTUnwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: true, wrapsSuggestions: false))
        XCTAssertEqual(plain.frame.minY, 112, accuracy: 0.5)
    }

    func testLayoutMeasuresLoadingContinuationAndAtMostThreeNavigationRows() {
        let brief = Brief(statusLine: "进度", nextPrompts: ["A 中文", "B", "C", "D"], compactBrief: "")
        XCTAssertEqual(HUDPlacement.rows(brief: nil, continuation: nil, library: nil), 0)
        XCTAssertEqual(HUDPlacement.rows(brief: brief, continuation: nil, library: nil), 3)
        XCTAssertEqual(HUDPlacement.rows(brief: brief, continuation: "append", library: nil), 0)
        let query = LibraryQuery("/", startsAtBoundary: true)!
        XCTAssertEqual(HUDPlacement.rows(brief: brief, continuation: nil, library: .init(query: query, entries: nil)), 0)
    }
}


extension HUDPlacementTests {
    func testMouseHitsOnlyRenderedSuggestionRowsAndDismissButton() {
        let size = CGSize(width: 640, height: 160)
        func hit(_ x: CGFloat, _ fromTop: CGFloat, suggestions: Int = 3) -> HUDLayout.Hit? {
            HUDLayout.hit(at: .init(x: x, y: size.height - fromTop), size: size, suggestions: suggestions,
                          rowHeight: HUDLayout.expandedRowHeight)
        }
        XCTAssertEqual(hit(120, 39), .suggestion(0))
        XCTAssertEqual(hit(120, 109), .suggestion(1))
        XCTAssertEqual(hit(120, 147), .suggestion(2))
        XCTAssertNil(hit(120, 109, suggestions: 1))
        XCTAssertNil(hit(120, 109, suggestions: 0))
        XCTAssertNil(hit(1, 109))
        XCTAssertNil(hit(120, 73))
        XCTAssertEqual(hit(604, 32, suggestions: 0), .dismiss)
        XCTAssertNil(hit(602, 32, suggestions: 0))
    }
}
