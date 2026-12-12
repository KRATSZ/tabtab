import AppKit
import XCTest

@testable import PromptTab

final class HUDPlacementTests: XCTestCase {
    private let primary = HUDPlacement.Display(
        frame: CGRect(x: 0, y: 0, width: 1440, height: 900),
        visibleFrame: CGRect(x: 0, y: 45, width: 1440, height: 825))

    func testSmallWindowFitsWithoutCoveringAnotherWindow() throws {
        let target = CGRect(x: 50, y: 100, width: 195, height: 220)
        let appKitTarget = CGRect(x: 50, y: 580, width: 195, height: 220)
        let placement = try XCTUnwrap(HUDPlacement.fit(for: target, primary: primary.frame, displays: [primary], rows: 3,
                                                       showsFooter: true, wrapsSuggestions: true))
        let frame = placement.frame
        XCTAssertTrue(appKitTarget.contains(frame))
        XCTAssertEqual(frame.width, 175)
        XCTAssertEqual(placement.rowHeight, HUDLayout.expandedRowHeight)
        XCTAssertEqual(frame.height, 191)
        XCTAssertNil(HUDPlacement.fit(for: target.insetBy(dx: 10, dy: 0), primary: primary.frame, displays: [primary],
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
            showsFooter: true, wrapsSuggestions: false, anchor: input, mainline: .init()))
        XCTAssertEqual(placement.frame.width, 600)
        XCTAssertEqual(placement.frame.midX, 600, accuracy: 0.5)
        XCTAssertEqual(placement.frame.minY, 308, accuracy: 0.5)
        XCTAssertEqual(placement.frame.height, 189)
        let highInput = CGRect(x: 300, y: 20, width: 600, height: 42)
        let flipped = try XCTUnwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: true, wrapsSuggestions: true, anchor: highInput, mainline: .init(), minimumSuggestionWidth: 620))
        XCTAssertEqual(flipped.frame.width, 620)
        XCTAssertEqual(flipped.rowHeight, HUDLayout.expandedRowHeight)
        XCTAssertEqual(flipped.frame.maxY, 830, accuracy: 0.5)
        XCTAssertEqual(flipped.frame.height, 240)
        let plain = try XCTUnwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: true, wrapsSuggestions: false, mainline: .init()))
        XCTAssertEqual(plain.frame.minY, 112, accuracy: 0.5)
        XCTAssertEqual(plain.frame.height, 189)
    }

    func testLayoutMeasuresLoadingContinuationAndAtMostThreeNavigationRows() {
        let brief = Brief(statusLine: "进度", nextPrompts: ["A 中文", "B", "C", "D"], compactBrief: "")
        XCTAssertEqual(HUDPlacement.rows(brief: nil, continuation: nil, library: nil), 0)
        XCTAssertEqual(HUDPlacement.rows(brief: brief, continuation: nil, library: nil), 3)
        XCTAssertEqual(HUDPlacement.rows(brief: brief, continuation: "append", library: nil), 0)
        let query = LibraryQuery("/", startsAtBoundary: true)!
        XCTAssertEqual(HUDPlacement.rows(brief: brief, continuation: nil, library: .init(query: query, entries: nil)), 0)
    }

    func testNarrowWindowKeepsTheInputClear() throws {
        let window = CGRect(x: 50, y: 100, width: 195, height: 210)
        let lowInput = CGRect(x: 60, y: 270, width: 175, height: 28)
        let placement = try XCTUnwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: false, wrapsSuggestions: true, anchor: lowInput, mainline: .init()))
        XCTAssertEqual(placement.rowHeight, HUDLayout.expandedRowHeight)
        XCTAssertEqual(placement.frame.minY, 638)
        XCTAssertEqual(placement.mainlineMode, .hidden)
        let centeredInput = CGRect(x: 60, y: 180, width: 175, height: 35)
        let below = try XCTUnwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: false, wrapsSuggestions: true, anchor: centeredInput, mainline: .init()))
        XCTAssertEqual(below.rowHeight, HUDLayout.expandedRowHeight)
        XCTAssertEqual(below.frame.maxY, 677)
        XCTAssertTrue(primary.visibleFrame.contains(below.frame))
    }
}


extension HUDPlacementTests {
    func testRecapAddsCardHeightAndSpacingToHUD() throws {
        let window = CGRect(x: 100, y: 100, width: 1000, height: 700)
        let input = CGRect(x: 300, y: 600, width: 600, height: 42)
        func fit(expanded: Bool) throws -> HUDPlacement {
            try XCTUnwrap(HUDPlacement.fit(
                for: window, primary: primary.frame, displays: [primary], rows: 3,
                showsFooter: false, wrapsSuggestions: true, anchor: input, recapExpanded: expanded,
                mainline: .init(), chainCount: 7))
        }

        let collapsed = try fit(expanded: false)
        let expanded = try fit(expanded: true)
        XCTAssertEqual(collapsed.frame.height, 221)
        XCTAssertEqual(expanded.frame.height - collapsed.frame.height, 149)
        XCTAssertEqual(expanded.progressHeight, 193)
        XCTAssertEqual(expanded.rowHeight, collapsed.rowHeight)
        XCTAssertEqual(expanded.frame.minY, collapsed.frame.minY)
        XCTAssertEqual(try fit(expanded: false).frame, collapsed.frame)
    }

    func testExpandedRecapKeepsAllRowsInShortWindows() throws {
        let target = CGRect(x: 50, y: 100, width: 195, height: 260)
        let appKitTarget = CGRect(x: 50, y: 540, width: 195, height: 260)
        func expandedHUD(for window: CGRect) throws -> HUDPlacement {
            try XCTUnwrap(HUDPlacement.fit(
                for: window, primary: primary.frame, displays: [primary], rows: 3,
                showsFooter: false, wrapsSuggestions: true, recapExpanded: true, mainline: .init(), chainCount: 7))
        }

        let withinWindow = try expandedHUD(for: target)
        XCTAssertEqual(withinWindow.rowHeight, HUDLayout.expandedRowHeight)
        XCTAssertEqual(withinWindow.frame.height, 240)
        XCTAssertEqual(withinWindow.progressHeight, 63)
        XCTAssertTrue(appKitTarget.contains(withinWindow.frame))

        let extraRoom = try expandedHUD(for: target.insetBy(dx: 0, dy: 25))
        XCTAssertEqual(extraRoom.frame.height, 538)
        XCTAssertEqual(extraRoom.rowHeight, HUDLayout.expandedRowHeight)
        XCTAssertTrue(primary.visibleFrame.contains(extraRoom.frame))
    }

    func testMouseHitsOnlyRenderedSuggestionRowsAndDismissButton() {
        let size = CGSize(width: 640, height: 221)
        func hit(_ x: CGFloat, _ fromTop: CGFloat, suggestions: Int = 3) -> HUDLayout.Hit? {
            HUDLayout.hit(at: .init(x: x, y: size.height - fromTop), size: size, suggestions: suggestions,
                          rowHeight: HUDLayout.expandedRowHeight, progressHeight: 44)
        }
        XCTAssertEqual(hit(120, 88), .suggestion(0))
        XCTAssertEqual(hit(120, 158), .suggestion(1))
        XCTAssertEqual(hit(120, 196), .suggestion(2))
        XCTAssertNil(hit(120, 158, suggestions: 1))
        XCTAssertNil(hit(120, 158, suggestions: 0))
        XCTAssertNil(hit(1, 158))
        XCTAssertNil(hit(120, 125))
        XCTAssertNil(hit(120, 50))
        XCTAssertEqual(hit(604, 32, suggestions: 0), .dismiss)
        XCTAssertNil(hit(602, 32, suggestions: 0))
    }

    func testRecapHitAndSuggestionRowsTrackExpansion() {
        for expanded in [false, true] {
            let size = CGSize(width: 640, height: expanded ? 370 : 221)
            func hit(_ x: CGFloat, _ fromTop: CGFloat, showsRecap: Bool = true,
                     shortcutWidth: CGFloat? = HUDLayout.shortcutWidth(for: .coexist)) -> HUDLayout.Hit? {
                HUDLayout.hit(
                    at: .init(x: x, y: size.height - fromTop), size: size, suggestions: 3,
                    rowHeight: HUDLayout.expandedRowHeight, showsRecap: showsRecap,
                    shortcutWidth: shortcutWidth, progressHeight: expanded ? 193 : 44)
            }

            XCTAssertEqual(hit(501, 16), .toggleRecap)
            XCTAssertEqual(hit(551, 32), .toggleRecap)
            XCTAssertNil(hit(552, 16))
            XCTAssertNil(hit(560, 16))
            XCTAssertNil(hit(526, 16, showsRecap: false))
            XCTAssertEqual(hit(570, 16, shortcutWidth: nil), .toggleRecap)
            XCTAssertEqual(hit(558, 16, shortcutWidth: HUDLayout.shortcutWidth(for: .exclusive)), .toggleRecap)
            XCTAssertEqual(hit(603, 16), .dismiss)

            let offset: CGFloat = expanded ? 198 : 49
            for (index, top) in [CGFloat(38), 81, 124].enumerated() {
                XCTAssertNil(hit(120, top + offset - 1))
                XCTAssertEqual(hit(120, top + offset), .suggestion(index))
                XCTAssertEqual(hit(120, top + offset + 37), .suggestion(index))
                XCTAssertNil(hit(120, top + offset + 38))
            }
            if expanded { XCTAssertNil(hit(526, 45)) }
        }
    }
}
