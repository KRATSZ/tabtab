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
        let frame = try XCTUnwrap(HUDPlacement.frame(for: target, primary: primary.frame, displays: [primary], rows: 3))
        XCTAssertTrue(appKitTarget.contains(frame))
        XCTAssertEqual(frame.width, 175)
        XCTAssertNil(HUDPlacement.frame(for: target.insetBy(dx: 0, dy: 30), primary: primary.frame,
                                        displays: [primary], rows: 3))
    }

    func testFullScreenAndMixedDisplayPointsWithNegativeCoordinates() throws {
        let left = HUDPlacement.Display(
            frame: CGRect(x: -1920, y: -200, width: 1920, height: 1080),
            visibleFrame: CGRect(x: -1920, y: -200, width: 1920, height: 1055))
        let spanningAX = CGRect(x: -410, y: 400, width: 500, height: 600)
        let spanning = try XCTUnwrap(HUDPlacement.frame(for: spanningAX, primary: primary.frame,
                                                       displays: [primary, left], rows: 3))
        XCTAssertTrue(left.visibleFrame.contains(spanning))
        XCTAssertEqual(spanning.width, 390)
        let fullScreenAX = CGRect(x: -1920, y: 20, width: 1920, height: 1080)
        let fullScreen = try XCTUnwrap(HUDPlacement.frame(for: fullScreenAX, primary: primary.frame,
                                                         displays: [primary, left], rows: 8))
        XCTAssertTrue(left.visibleFrame.contains(fullScreen))
        XCTAssertEqual(fullScreen.width, 560)
        XCTAssertEqual(fullScreen.minY, left.visibleFrame.minY + 12)
    }
}
