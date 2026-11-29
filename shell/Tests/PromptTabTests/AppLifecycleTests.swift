import AppKit
import XCTest

@testable import PromptTab

final class AppLifecycleTests: XCTestCase {
    func testPermissionPollingNeverRequestsAccess() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var permissions = InputPermissions(defaults: defaults)
        var checks = 0
        permissions.accessibilityAllowed = { checks += 1; return false }
        permissions.inputMonitoringAllowed = { checks += 1; return false }
        permissions.requestAccessibility = { XCTFail("Polling requested Accessibility") }
        permissions.requestInputMonitoring = { XCTFail("Polling requested Input Monitoring") }

        for _ in 0..<20 { XCTAssertFalse(permissions.check().allGranted) }
        XCTAssertEqual(checks, 40)
        XCTAssertFalse(defaults.bool(forKey: InputPermissions.firstRequestKey))
    }

    func testFirstLaunchRequestsEachMissingPermissionOnlyOnceAcrossInstances() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var axRequests = 0
        var inputRequests = 0
        for _ in 0..<6 {
            let permissions = InputPermissions(
                defaults: try XCTUnwrap(UserDefaults(suiteName: suite)),
                accessibilityAllowed: { false }, inputMonitoringAllowed: { false },
                requestAccessibility: {
                    XCTAssertTrue(defaults.bool(forKey: InputPermissions.firstRequestKey))
                    axRequests += 1
                },
                requestInputMonitoring: { inputRequests += 1 })
            permissions.requestOnFirstLaunch()
        }
        XCTAssertEqual(axRequests, 1)
        XCTAssertEqual(inputRequests, 1)
    }

    func testFirstLaunchRequestsOnlyMissingPermissions() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var requests = 0
        let permissions = InputPermissions(
            defaults: defaults, accessibilityAllowed: { true }, inputMonitoringAllowed: { false },
            requestAccessibility: { XCTFail("Already has Accessibility access") },
            requestInputMonitoring: { requests += 1 })
        permissions.requestOnFirstLaunch()
        XCTAssertEqual(requests, 1)
    }

    @MainActor
    func testMainMenuHandlesCommandQ() async throws {
        _ = NSApplication.shared
        var quits = 0
        let controller = AppController(config: ShellConfig()) { _ in quits += 1 }
        let menu = controller.makeMainMenu()
        let event = try XCTUnwrap(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0,
            windowNumber: 0, context: nil, characters: "q", charactersIgnoringModifiers: "q",
            isARepeat: false, keyCode: 12))
        XCTAssertTrue(menu.performKeyEquivalent(with: event))
        XCTAssertEqual(quits, 1)
    }
}
