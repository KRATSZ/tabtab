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
}
