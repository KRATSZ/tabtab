import CoreGraphics
import PromptTab

struct HUDAnchorChecks {
    private let primary = HUDPlacement.Display(
        frame: CGRect(x: 0, y: 0, width: 1440, height: 900),
        visibleFrame: CGRect(x: 0, y: 45, width: 1440, height: 825))

    func testHUDAnchorsAboveFocusedInput() throws {
        let window = CGRect(x: 100, y: 100, width: 1000, height: 700)
        let input = CGRect(x: 300, y: 600, width: 600, height: 42)
        let placement = try unwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: true, wrapsSuggestions: false, anchor: input, mainline: .init()))
        // AX is top-left based: the input top sits 300 points above the primary bottom.
        checkEqual(placement.frame.width, 600)
        checkEqual(placement.frame.midX, 600)
        checkEqual(placement.frame.minY, 308)
        checkEqual(placement.frame.height, 189)
    }

    func testHUDFlipsBelowInputWhenThereIsNoRoomAbove() throws {
        let window = CGRect(x: 100, y: 100, width: 1000, height: 700)
        let highInput = CGRect(x: 300, y: 20, width: 600, height: 42)
        let placement = try unwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: true, wrapsSuggestions: true, anchor: highInput, mainline: .init(), minimumSuggestionWidth: 620))
        checkEqual(placement.frame.width, 620)
        checkEqual(placement.rowHeight, HUDLayout.expandedRowHeight)
        checkEqual(placement.frame.maxY, 830)
        checkEqual(placement.frame.height, 240)
    }

    func testMissingAnchorKeepsWindowBottomPlacement() throws {
        let window = CGRect(x: 100, y: 100, width: 1000, height: 700)
        let placement = try unwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: true, wrapsSuggestions: false, mainline: .init()))
        checkEqual(placement.frame.minY, 112)
        checkEqual(placement.frame.width, 640)
        checkEqual(placement.frame.height, 189)
    }

    func testNarrowWindowKeepsTheInputClear() throws {
        let window = CGRect(x: 50, y: 100, width: 195, height: 210)
        let lowInput = CGRect(x: 60, y: 270, width: 175, height: 28)
        let placement = try unwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: false, wrapsSuggestions: true, anchor: lowInput, mainline: .init()))
        checkEqual(placement.rowHeight, HUDLayout.expandedRowHeight)
        checkEqual(placement.frame.minY, 638)
        checkEqual(placement.mainlineMode, .hidden)
        let centeredInput = CGRect(x: 60, y: 180, width: 175, height: 35)
        let below = try unwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: false, wrapsSuggestions: true, anchor: centeredInput, mainline: .init()))
        checkEqual(below.rowHeight, HUDLayout.expandedRowHeight)
        checkEqual(below.frame.maxY, 677)
        checkTrue(primary.visibleFrame.contains(below.frame))
    }
}
