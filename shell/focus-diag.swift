import AppKit
import ApplicationServices

func attribute(_ element: AXUIElement, _ name: String) -> (AXError, CFTypeRef?) {
    var value: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return (status, value)
}

func read<T>(_ element: AXUIElement, _ name: String) -> T? {
    attribute(element, name).1 as? T
}

func element(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

let fields = [
    "AXRole", "AXSubrole", "AXIdentifier", "AXDescription", "AXPlaceholderValue", "AXTitle",
    "AXDOMClassList", "AXDOMIdentifier",
]

func field(_ node: AXUIElement, _ name: String) -> String {
    let (status, value) = attribute(node, name)
    guard let value else { return "-(\(status.rawValue))" }
    if let classes = value as? [String], name == "AXDOMClassList" { return classes.description }
    guard let label = value as? String, !label.isEmpty else { return "-" }
    if ["AXRole", "AXSubrole"].contains(name) { return label.debugDescription }
    if label.contains("发消息或创建任务") { return "「发消息或创建任务」" }
    return "[redacted]"
}

let bundles = ["com.deepseek.dsh", "com.openai.codex", "com.exafunction.windsurf"]
let requested = Array(CommandLine.arguments.dropFirst())
guard requested.allSatisfy(bundles.contains) else {
    fputs("Usage: swift shell/focus-diag.swift [com.deepseek.dsh|com.openai.codex|com.exafunction.windsurf ...]\n", stderr)
    exit(2)
}
let trusted = AXIsProcessTrusted()
print("AXIsProcessTrusted=\(trusted) CGPreflightPostEventAccess=\(CGPreflightPostEventAccess())")
for bundle in requested.isEmpty ? bundles : requested {
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first else {
        print("\(bundle) not running")
        continue
    }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 0.2)
    let frontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
    print("\(bundle) frontmost=\(frontmost)")
    for name in ["AXEnhancedUserInterface", "AXManualAccessibility"] {
        let (status, value) = attribute(root, name)
        print("  \(name)=\((value as? NSNumber)?.stringValue ?? "-") status=\(status.rawValue)")
    }
    let (status, focused) = attribute(root, kAXFocusedUIElementAttribute)
    print("  AXFocusedUIElement status=\(status.rawValue)")
    var current = element(focused)
    for depth in 0...8 {
        guard let node = current else { break }
        AXUIElementSetMessagingTimeout(node, 0.2)
        print("  [\(depth)] " + fields.map { "\($0)=\(field(node, $0))" }.joined(separator: " "))
        current = element(attribute(node, kAXParentAttribute).1)
    }
}
if !trusted { exit(1) }
