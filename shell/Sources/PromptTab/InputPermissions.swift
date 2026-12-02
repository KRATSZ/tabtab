import ApplicationServices
import Foundation

struct InputPermissions {
    struct Status: Equatable {
        let accessibility: Bool
        let inputMonitoring: Bool
        var allGranted: Bool { accessibility && inputMonitoring }
    }

    var accessibilityAllowed: () -> Bool = AXIsProcessTrusted
    var inputMonitoringAllowed: () -> Bool = CGPreflightListenEventAccess
    var requestAccessibility: () -> Void = {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true]
        _ = AXIsProcessTrustedWithOptions(options as CFDictionary)
    }
    var requestInputMonitoring: () -> Void = { _ = CGRequestListenEventAccess() }

    func check() -> Status {
        Status(accessibility: accessibilityAllowed(), inputMonitoring: inputMonitoringAllowed())
    }
}
