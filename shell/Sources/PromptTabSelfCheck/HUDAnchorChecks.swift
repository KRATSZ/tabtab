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
            showsFooter: true, wrapsSuggestions: false, anchor: input))
        // AX is top-left based: the input top sits 300 points above the primary bottom.
        checkEqual(placement.frame.width, 600)
        checkEqual(placement.frame.midX, 600)
        checkEqual(placement.frame.minY, 308)
        checkEqual(placement.frame.height, 140)
    }

    func testHUDFlipsBelowInputWhenThereIsNoRoomAbove() throws {
        let window = CGRect(x: 100, y: 100, width: 1000, height: 700)
        let highInput = CGRect(x: 300, y: 20, width: 600, height: 42)
        let placement = try unwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: true, wrapsSuggestions: true, anchor: highInput))
        checkEqual(placement.rowHeight, HUDLayout.expandedRowHeight)
        checkEqual(placement.frame.maxY, 830)
        checkEqual(placement.frame.height, 179)
    }

    func testMissingAnchorKeepsWindowBottomPlacement() throws {
        let window = CGRect(x: 100, y: 100, width: 1000, height: 700)
        let placement = try unwrap(HUDPlacement.fit(
            for: window, primary: primary.frame, displays: [primary], rows: 3,
            showsFooter: true, wrapsSuggestions: false))
        checkEqual(placement.frame.minY, 112)
        checkEqual(placement.frame.width, 640)
    }
}
