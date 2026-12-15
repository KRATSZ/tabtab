import ApplicationServices
import Foundation
import PromptTab

/// Injected paste path. It uses the real TextInjector and InputBridge with
/// only an in-memory clipboard and non-posted synthetic events.
@MainActor
struct AdvisorFillChecks {
    private final class RecordingClipboard: Clipboard {
        private(set) var items: [ClipboardItem]
        private(set) var replacements: [[ClipboardItem]] = []
        private(set) var changeCount = 0

        init(items: [ClipboardItem]) {
            self.items = items
        }

        func snapshot() -> [ClipboardItem]? { items }

        func replace(with items: [ClipboardItem]) -> Bool {
            self.items = items
            replacements.append(items)
            changeCount += 1
            return true
        }
    }

    func testQuickAcceptPastesSuggestionOnce() throws {
        let pid = getpid()
        let target = ActiveTarget(
            pid: pid, window: AXUIElementCreateApplication(pid), focus: nil,
            repo: "/fixture", frame: .zero, acceptsPaste: true, secureInput: false,
            terminalSession: nil, repositorySource: .session,
            appBundle: TargetPolicy.codex, windowTitle: "Codex",
            sessionTitle: "Codex", sessionKey: "codex|thread-a")
        let original = [ClipboardItem(flavors: [
            .init(type: .string, bytes: Data("用户剪贴板".utf8))
        ])]
        let expectedPaste = [ClipboardItem(flavors: [
            .init(type: .string, bytes: Data("新建议".utf8))
        ])]
        let clipboard = RecordingClipboard(items: original)
        var finishRestore: (() -> Void)?
        var pasteCalls = 0
        var pastedItems: [[ClipboardItem]] = []
        var quickAcceptCalls = 0
        let injector = TextInjector(
            clipboard: clipboard,
            paste: { pastePID in
                checkEqual(pastePID, pid)
                pasteCalls += 1
                pastedItems.append(clipboard.replacements.last ?? [])
                return true
            },
            replacePrefix: { _, _ in false },
            schedule: { finishRestore = $0 })

        let bridge = InputBridge(schedule: { _, _ in {} })
        bridge.mode = .coexist
        bridge.currentTarget = { target }
        bridge.hudVisibleForTarget = { _ in true }
        bridge.quickAccept = {
            quickAcceptCalls += 1
            return injector.insert("新建议", into: pid)
        }

        // These are passed to InputBridge.handle only. Nothing is posted to
        // the system, and no Enter event is created or sent by this path.
        let optionTab = try event(48, flags: .maskAlternate)
        let heldOptionTab = try event(48, flags: .maskAlternate, repeating: true)
        checkNil(bridge.handle(.keyDown, event: optionTab))
        checkNil(bridge.handle(.keyDown, event: heldOptionTab))
        checkNotNil(bridge.handle(.keyUp, event: optionTab))

        checkEqual(quickAcceptCalls, 1)
        checkEqual(pasteCalls, 1)
        checkEqual(pastedItems, [expectedPaste])

        // Restoration is asserted only for the successful paste transaction.
        // Expired and rejected offers are covered by AdvisorRegression and do
        // not use clipboard state as a success signal here.
        finishRestore?()
        checkEqual(clipboard.replacements, [expectedPaste, original])
        checkEqual(clipboard.items, original)
    }

    private func event(_ code: CGKeyCode, flags: CGEventFlags = [], repeating: Bool = false) throws -> CGEvent {
        let event = try unwrap(CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true))
        event.flags = flags
        event.setIntegerValueField(.keyboardEventAutorepeat, value: repeating ? 1 : 0)
        return event
    }
}
