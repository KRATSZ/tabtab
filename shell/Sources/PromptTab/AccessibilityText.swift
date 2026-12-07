import ApplicationServices
import Foundation

enum AXRead {
    struct Budget {
        let deadline: TimeInterval
        let timeout: Float

        var hasTime: Bool { ProcessInfo.processInfo.systemUptime < deadline }

        func prepare(_ element: AXUIElement) -> Bool {
            guard hasTime else { return false }
            AXUIElementSetMessagingTimeout(element, timeout)
            return true
        }

        func children(of element: AXUIElement, limit: Int) -> [AXUIElement]? {
            var values: CFArray?
            switch AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, limit, &values) {
            case .success: return values as? [AXUIElement]
            case .attributeUnsupported, .noValue: return []
            case .illegalArgument:
                var count = 0
                guard hasTime, AXUIElementGetAttributeValueCount(element, kAXChildrenAttribute as CFString, &count)
                    == .success, count == 0 else { return nil }
                return []
            default: return nil
            }
        }
    }

    static func attribute<T>(_ element: AXUIElement, _ key: String) -> T? {
        read(element, key).value as? T
    }

    static func read(_ element: AXUIElement, _ key: String) -> (status: AXError, value: CFTypeRef?) {
        var value: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(element, key as CFString, &value)
        return (status, status == .success ? value : nil)
    }

    static func application(_ pid: pid_t) -> AXUIElement {
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.08)
        return root
    }

    static func selectedRange(_ element: AXUIElement) -> NSRange? {
        guard let value: CFTypeRef = attribute(element, kAXSelectedTextRangeAttribute),
            CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        var range = CFRange()
        guard AXValueGetValue(value as! AXValue, .cfRange, &range),
            range.location >= 0, range.length >= 0 else { return nil }
        return NSRange(location: range.location, length: range.length)
    }

    static func text(_ element: AXUIElement, in range: NSRange) -> String? {
        if range.length == 0 { return "" }
        guard let encoded = rangeValue(range) else { return nil }
        var value: CFTypeRef?
        guard AXUIElementCopyParameterizedAttributeValue(element, kAXStringForRangeParameterizedAttribute as CFString,
            encoded, &value) == .success, let text = value as? String,
            text.utf16.count == range.length else { return nil }
        return text
    }

    static func select(_ range: NSRange, in element: AXUIElement) -> Bool {
        guard let value = rangeValue(range) else { return false }
        return AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, value) == .success
    }

    private static func rangeValue(_ range: NSRange) -> AXValue? {
        var cfRange = CFRange(location: range.location, length: range.length)
        return AXValueCreate(.cfRange, &cfRange)
    }
}

@MainActor
final class AXFocusObserver {
    private static let notifications = [
        kAXFocusedWindowChangedNotification, kAXFocusedUIElementChangedNotification, kAXTitleChangedNotification,
    ]
    private let action: (String) -> Void
    private var observation: (pid: pid_t, observer: AXObserver)?
    private var draftFocus: AXUIElement?

    init(action: @escaping (String) -> Void) { self.action = action }

    func observe(pid: pid_t?) {
        guard observation?.pid != pid else { return }
        if let (oldPID, observer) = observation {
            observeDraft(nil)
            let app = AXUIElementCreateApplication(oldPID)
            for name in Self.notifications { AXObserverRemoveNotification(observer, app, name as CFString) }
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
            observation = nil
        }
        guard let pid else { return }
        var pending: AXObserver?
        guard AXObserverCreate(pid, { _, _, name, context in
            guard let context else { return }
            MainActor.assumeIsolated {
                Unmanaged<AXFocusObserver>.fromOpaque(context).takeUnretainedValue().action(name as String)
            }
        }, &pending) == .success, let pending else { return }
        let app = AXUIElementCreateApplication(pid)
        let context = Unmanaged.passUnretained(self).toOpaque()
        for name in Self.notifications { AXObserverAddNotification(pending, app, name as CFString, context) }
        observation = (pid, pending)
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(pending), .commonModes)
    }

    deinit {
        if let observation {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observation.observer), .commonModes)
        }
    }

    func observeDraft(_ focus: AXUIElement?) {
        guard let observer = observation?.observer else { return }
        if let focus, let draftFocus, CFEqual(focus, draftFocus) { return }
        let name = kAXValueChangedNotification as CFString
        if let draftFocus { AXObserverRemoveNotification(observer, draftFocus, name) }
        draftFocus = focus
        // Some Electron versions omit this notification, so the UI tick samples the draft too.
        if let focus {
            AXObserverAddNotification(observer, focus, name, Unmanaged.passUnretained(self).toOpaque())
        }
    }
}
