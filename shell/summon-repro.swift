import AppKit
import ApplicationServices

// Run against a debug build with Screen Recording access so CGWindow can name its panels.
let args = Array(CommandLine.arguments.dropFirst())
guard (3...4).contains(args.count), let pid = pid_t(args[0]), pid > 0,
    let x = Double(args[1]), x.isFinite, let y = Double(args[2]), y.isFinite,
    let cycles = args.count == 4 ? Int(args[3]) : 20, (1...100).contains(cycles)
else {
    fputs("Usage: swift shell/summon-repro.swift <debug-PromptTab-pid> <composer-X> <composer-Y> [cycles-per-state]\n", stderr)
    exit(2)
}
guard AXIsProcessTrusted(), CGPreflightPostEventAccess(), CGPreflightScreenCaptureAccess() else {
    fputs("Accessibility, CGEvent posting and Screen Recording must be available to run this check.\n", stderr)
    exit(2)
}
guard let promptTab = NSRunningApplication(processIdentifier: pid),
      ["PromptTab", "Prompt Tab"].contains(promptTab.localizedName ?? ""),
      let harness = NSRunningApplication.runningApplications(withBundleIdentifier: "com.deepseek.dsh").first else {
    fputs("Expected a running PromptTab debug process and DeepSeek Harness.\n", stderr)
    exit(2)
}

let root = AXUIElementCreateApplication(harness.processIdentifier)
AXUIElementSetMessagingTimeout(root, 0.2)
let point = CGPoint(x: x, y: y)
let testDraft = "PromptTab AX test"

func normalized(_ draft: String?) -> String? {
    draft?.trimmingCharacters(in: .whitespacesAndNewlines)
}

func read<T>(_ node: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, name as CFString, &value) == .success else { return nil }
    return value as? T
}

func composerDraft() -> String? {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == harness.processIdentifier,
        let focus: AXUIElement = read(root, kAXFocusedUIElementAttribute),
        (read(focus, kAXRoleAttribute) as String?) == "AXTextArea" else { return nil }
    let draft: String? = read(focus, kAXValueAttribute)
    var node: AXUIElement? = focus
    for _ in 0...8 {
        guard let current = node else { break }
        let classes: [String] = read(current, "AXDOMClassList") ?? []
        if classes.contains(where: { $0.hasSuffix("_composerSeat") }) { return draft }
        node = read(current, kAXParentAttribute)
    }
    return nil
}

func clickComposer() {
    if NSWorkspace.shared.frontmostApplication?.processIdentifier != harness.processIdentifier {
        _ = harness.activate(options: [.activateAllWindows])
        Thread.sleep(forTimeInterval: 0.35)
    }
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == harness.processIdentifier else { return }
    if let window: AXUIElement = read(root, kAXFocusedWindowAttribute) {
        _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    }
    for type in [CGEventType.leftMouseDown, .leftMouseUp] {
        CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?
            .post(tap: .cghidEventTap)
    }
    Thread.sleep(forTimeInterval: 0.08)
}

func key(_ code: CGKeyCode, flags: CGEventFlags = []) {
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
        event?.flags = flags
        event?.post(tap: .cghidEventTap)
    }
}

func panels() -> (hud: Bool, notice: Bool) {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] ?? []
    let names = windows.filter { ($0[kCGWindowOwnerPID as String] as? pid_t) == pid }
        .compactMap { $0[kCGWindowName as String] as? String }
    return (names.contains("PromptTab HUD") || names.contains("PromptTab Lab HUD"),
            names.contains("PromptTab Summon Notice") || names.contains("PromptTab Lab Notice"))
}

func run(filled: Bool) -> Bool {
    var shown = 0
    var notices = 0
    var focusPreserved = 0
    for _ in 0..<cycles {
        clickComposer()
        let expected = filled ? testDraft : ""
        guard normalized(composerDraft()) == expected else {
            print("Stopped: the \(filled ? "filled" : "empty") composer could not be confirmed.")
            return false
        }
        if panels().hud {
            key(53)
            Thread.sleep(forTimeInterval: 0.22)
        }
        guard !panels().hud else { print("Stopped: Esc did not close the HUD."); return false }
        key(49, flags: .maskAlternate)
        var deadline = ProcessInfo.processInfo.systemUptime + 1.2
        var appeared = false
        var warned = false
        repeat {
            let state = panels()
            if state.hud && !appeared {
                deadline = min(deadline, ProcessInfo.processInfo.systemUptime + 0.16)
            }
            appeared = appeared || state.hud
            warned = warned || state.notice
            Thread.sleep(forTimeInterval: 0.04)
        } while ProcessInfo.processInfo.systemUptime < deadline
        if appeared { shown += 1 }
        if warned { notices += 1 }
        if normalized(composerDraft()) == expected {
            focusPreserved += 1
            // Forward Escape only when there is a HUD to dismiss.
            if appeared { key(53) }
        }
    }
    print("\(filled ? "filled" : "empty"): HUD \(shown)/\(cycles), notice \(notices)/\(cycles), focus kept \(focusPreserved)/\(cycles)")
    return shown == cycles && notices == 0 && focusPreserved == cycles
}

func check() -> Bool {
    clickComposer()
    guard normalized(composerDraft()) == "" else {
        print("Stopped: open an empty DeepSeek Harness composer at the given coordinates.")
        return false
    }
    let emptyPassed = run(filled: false)
    clickComposer()
    guard normalized(composerDraft()) == "" else { return false }
    return runFilled() && emptyPassed
}

func runFilled() -> Bool {
    var characters = Array(testDraft.utf16)
    let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
    event?.keyboardSetUnicodeString(stringLength: characters.count, unicodeString: &characters)
    event?.postToPid(harness.processIdentifier)
    CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)?.postToPid(harness.processIdentifier)
    Thread.sleep(forTimeInterval: 0.2)

    let filledPassed = run(filled: true)
    if normalized(composerDraft()) != testDraft { clickComposer() }
    if normalized(composerDraft()) == testDraft {
        key(0, flags: .maskCommand)
        key(51)
        Thread.sleep(forTimeInterval: 0.2)
    }
    let cleared = normalized(composerDraft()) == ""
    print("test draft cleared=\(cleared)")
    return filledPassed && cleared
}

exit(check() ? 0 : 1)
