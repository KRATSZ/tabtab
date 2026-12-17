import AppKit
#if !SELF_CHECK
import XCTest
#endif

@testable import PromptTab

final class AppLifecycleTests: XCTestCase {
    func testPermissionPollingNeverRequestsAccess() {
        var permissions = AppPermissions()
        var checks = 0
        permissions.accessibilityAllowed = { checks += 1; return false }
        permissions.inputMonitoringAllowed = { checks += 1; return false }
        permissions.requestAccessibility = { XCTFail("Polling requested Accessibility") }
        permissions.requestInputMonitoring = { XCTFail("Polling requested Input Monitoring") }

        for _ in 0..<20 { XCTAssertFalse(permissions.check().allGranted) }
        XCTAssertEqual(checks, 40)
    }

    @MainActor
    func testOpeningSettingsRequestsOnlyTheSelectedMissingPermissionFirst() {
        var actions: [String] = []
        let permissions = AppPermissions(
            accessibilityAllowed: { actions.append("check accessibility"); return false },
            inputMonitoringAllowed: { actions.append("check input monitoring"); return false },
            requestAccessibility: { actions.append("request accessibility") },
            requestInputMonitoring: { actions.append("request input monitoring") })
        let openSettings: (URL) -> Void = { actions.append($0.absoluteString) }
        for (kind, name, page) in [
            (PermissionKind.accessibility, "accessibility", "Privacy_Accessibility"),
            (.inputMonitoring, "input monitoring", "Privacy_ListenEvent"),
        ] {
            actions.removeAll()
            kind.open(permissions: permissions, openSettings: openSettings)
            XCTAssertEqual(actions, [
                "check \(name)", "request \(name)", "x-apple.systempreferences:com.apple.preference.security?\(page)",
            ])
        }
    }

    @MainActor
    func testOpeningSettingsWithGrantedPermissionSkipsRequestAndStillOpensPane() {
        let permissions = AppPermissions(
            accessibilityAllowed: { true }, inputMonitoringAllowed: { true },
            requestAccessibility: { XCTFail("Already has Accessibility access") },
            requestInputMonitoring: { XCTFail("Already has Input Monitoring access") })
        var pages: [String] = []
        for kind in PermissionKind.allCases {
            kind.open(permissions: permissions) { pages.append($0.query ?? "") }
        }
        XCTAssertEqual(pages, ["Privacy_Accessibility", "Privacy_ListenEvent"])
    }

    @MainActor
    func testMainMenuHasAppOnlySettingsAndWindowCloseShortcuts() async throws {
        _ = NSApplication.shared
        let controller = AppController(config: ShellConfig(), text: AppText(language: "en"))
        let appMenu = try XCTUnwrap(controller.makeMainMenu().items.first?.submenu)
        XCTAssertEqual(appMenu.item(withTitle: "Settings…")?.keyEquivalent, ",")
        XCTAssertEqual(appMenu.item(withTitle: "Settings…")?.keyEquivalentModifierMask, .command)
        XCTAssertEqual(appMenu.item(withTitle: "Close Window")?.keyEquivalent, "w")
        let statusMenu = NSMenu()
        controller.menuNeedsUpdate(statusMenu)
        XCTAssertEqual(statusMenu.item(withTitle: "Settings…")?.keyEquivalent, "")
        XCTAssertTrue(statusMenu.items.contains { $0.title == "Show Welcome Guide…" })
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

extension AppLifecycleTests {
    @MainActor
    func testConfigurationSyntaxErrorAppearsInMenuWithRepairAction() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("config.json")
        XCTAssertNil(ShellConfig.load(from: file).issue)
        try Data("{}".utf8).write(to: file)
        XCTAssertNil(ShellConfig.load(from: file).issue)
        try Data("{ trailing".utf8).write(to: file)
        let controller = AppController(config: ShellConfig.load(from: file), text: AppText(language: "en"))
        let menu = NSMenu()
        controller.menuNeedsUpdate(menu)
        XCTAssertTrue(menu.items.contains { $0.title.contains("config.json") && $0.title.contains("valid JSON") })
        XCTAssertEqual(menu.item(withTitle: "Open Configuration…")?.isEnabled, true)
        XCTAssertEqual(menu.item(withTitle: "Quit Prompt Tab")?.isEnabled, true)
    }

    @MainActor
    func testChineseMenuOnlyOffersTheCardPermissionsSettingsAndQuit() async {
        let controller = AppController(config: ShellConfig(), text: AppText(language: "zh-Hans"))
        let menu = NSMenu()
        controller.menuNeedsUpdate(menu)
        XCTAssertEqual(menu.item(withTitle: "授权辅助功能…")?.isEnabled, true)
        XCTAssertEqual(menu.item(withTitle: "授权输入监控…")?.isEnabled, true)
        XCTAssertEqual(menu.item(withTitle: "退出 Prompt Tab")?.isEnabled, true)
        XCTAssertEqual(menu.items.first?.title, "打开当前对话卡片 (⌥Tab)")
        XCTAssertFalse(menu.items.contains { $0.title.contains("建议") })
        XCTAssertEqual(menu.items.filter { $0.title.contains("⌥Tab") }.count, 1)
        XCTAssertEqual(menu.items.first?.keyEquivalent, "")
    }
}
