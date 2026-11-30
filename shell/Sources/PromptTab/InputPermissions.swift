import ApplicationServices
import Foundation

struct InputPermissions {
    static let firstRequestKey = "PromptTab.permissionRequestMade"

    struct Status: Equatable {
        let accessibility: Bool
        let inputMonitoring: Bool
        var allGranted: Bool { accessibility && inputMonitoring }
    }

    var defaults: UserDefaults = .standard
    var accessibilityAllowed: () -> Bool = AXIsProcessTrusted
    var inputMonitoringAllowed: () -> Bool = CGPreflightListenEventAccess
    var requestAccessibility: () -> Void = {}
    var requestInputMonitoring: () -> Void = {}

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
