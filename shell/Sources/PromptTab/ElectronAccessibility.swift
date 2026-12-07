import ApplicationServices
import Foundation

/// Keeps track of the Electron processes whose accessibility mode Prompt Tab enabled.
package struct ElectronAccessibility {
    package static let bundles = DesktopInputPolicy.chatFocusBundles
    private static let attribute = "AXEnhancedUserInterface" as CFString
    private let read: (pid_t) -> Bool?
    private let write: (pid_t, Bool) -> Void
    private let needsEnhancement: (pid_t) -> Bool
    private var enabledPIDs: Set<pid_t> = []

    package init(read: @escaping (pid_t) -> Bool?, write: @escaping (pid_t, Bool) -> Void,
                 needsEnhancement: @escaping (pid_t) -> Bool = { _ in false }) {
        self.read = read
        self.write = write
        self.needsEnhancement = needsEnhancement
    }

    init() {
        self.init(read: { pid in
            var value: CFTypeRef?
            let app = AXRead.application(pid)
            _ = AXUIElementCopyAttributeValue(app, Self.attribute, &value)
            return (value as? NSNumber)?.boolValue
        }, write: { pid, enabled in
            let app = AXRead.application(pid)
            // Electron can apply this attribute even when it returns kAXErrorNotImplemented.
            _ = AXUIElementSetAttributeValue(app, Self.attribute, enabled ? kCFBooleanTrue : kCFBooleanFalse)
        }, needsEnhancement: Self.hasEmptyTree)
    }

    package mutating func ensureEnabled(pid: pid_t, bundle: String, available: Bool, retryIfUnreadable: Bool = false) {
        guard available, pid > 0, Self.bundles.contains(bundle) else { return }
        if bundle != TargetPolicy.codex {
            // An empty draft or focus outside chat is normal in an otherwise readable tree.
            guard needsEnhancement(pid) else { return }
            if !enabledPIDs.contains(pid), read(pid) == true { return }
        }
        if enabledPIDs.insert(pid).inserted {
            write(pid, true)
        } else {
            let current = read(pid)
            if current == false || (current == nil && retryIfUnreadable) { write(pid, true) }
        }
    }

    package mutating func processExited(_ pid: pid_t) {
        enabledPIDs.remove(pid)
    }

    package mutating func restore(isRunning: (pid_t) -> Bool) {
        for pid in enabledPIDs.sorted() where isRunning(pid) { write(pid, false) }
        enabledPIDs.removeAll()
    }

    private static func hasEmptyTree(_ pid: pid_t) -> Bool {
        let app = AXRead.application(pid)
        let focus = AXRead.read(app, kAXFocusedUIElementAttribute)
        guard isMissing(focus) else { return false }
        let window = AXRead.read(app, kAXFocusedWindowAttribute)
        if let element = window.value, CFGetTypeID(element) == AXUIElementGetTypeID() {
            let window = element as! AXUIElement
            AXUIElementSetMessagingTimeout(window, 0.08)
            return hasNoElements(window, kAXChildrenAttribute)
        }
        // Check for an on-screen window before treating a windowless AX tree as a failure.
        guard isMissing(window), hasNoElements(app, kAXWindowsAttribute) else { return false }
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] ?? []
        return windows.contains {
            ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && ($0[kCGWindowLayer as String] as? Int) == 0
        }
    }

    private static func isMissing(_ result: (status: AXError, value: CFTypeRef?)) -> Bool {
        switch result.status {
        case .success: return result.value == nil
        case .noValue, .attributeUnsupported: return true
        default: return false
        }
    }

    private static func hasNoElements(_ element: AXUIElement, _ attribute: String) -> Bool {
        var count = 0
        switch AXUIElementGetAttributeValueCount(element, attribute as CFString, &count) {
        case .success: return count == 0
        case .noValue, .attributeUnsupported: return true
        default: return false
        }
    }
}

package struct CodexSummonRetry {
    package enum Decision: Equatable { case retry, reveal, timeout, cancel }

    static let interval: TimeInterval = 0.2
    private let pid: pid_t
    let deadline: TimeInterval

    package init(pid: pid_t, startedAt: TimeInterval) {
        self.pid = pid
        deadline = startedAt + 2
    }

    package func decision(frontmostPID: pid_t?, hasFocus: Bool, now: TimeInterval) -> Decision {
        guard frontmostPID == pid else { return .cancel }
        if hasFocus { return .reveal }
        return now < deadline ? .retry : .timeout
    }
}
