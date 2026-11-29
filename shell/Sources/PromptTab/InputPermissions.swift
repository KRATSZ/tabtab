import ApplicationServices
import Foundation
import os

struct InputPermissions {
    static let firstRequestKey = "PromptTab.permissionRequestMade"

    struct Status {
        let accessibility: Bool
        let inputMonitoring: Bool
        var allGranted: Bool { accessibility && inputMonitoring }
    }

    private static let log = Logger(subsystem: "com.prompttab.app", category: "Permissions")
    var defaults: UserDefaults = .standard
    var accessibilityAllowed: () -> Bool = AXIsProcessTrusted
    var inputMonitoringAllowed: () -> Bool = CGPreflightListenEventAccess
    var requestAccessibility: () -> Void = {
        Self.log.notice("Requesting Accessibility permission")
        _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
    }
    var requestInputMonitoring: () -> Void = {
        Self.log.notice("Requesting Input Monitoring permission")
        _ = CGRequestListenEventAccess()
    }

    func check() -> Status {
        Status(accessibility: accessibilityAllowed(), inputMonitoring: inputMonitoringAllowed())
    }

    func requestOnFirstLaunch() {
        guard !defaults.bool(forKey: Self.firstRequestKey) else { return }
        defaults.set(true, forKey: Self.firstRequestKey)
        let status = check()
        if !status.accessibility { requestAccessibility() }
        if !status.inputMonitoring { requestInputMonitoring() }
    }
}
