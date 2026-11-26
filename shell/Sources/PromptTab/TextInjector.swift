import AppKit
import ApplicationServices

package struct ClipboardItem: Equatable {
    package struct Flavor: Equatable {
        let type: NSPasteboard.PasteboardType
        let bytes: Data

        package init(type: NSPasteboard.PasteboardType, bytes: Data) {
            self.type = type
            self.bytes = bytes
        }
    }
    let flavors: [Flavor]

    package init(flavors: [Flavor]) { self.flavors = flavors }
}

package protocol Clipboard: AnyObject {
    var changeCount: Int { get }
    func snapshot() -> [ClipboardItem]?
    func replace(with items: [ClipboardItem]) -> Bool
}

package final class SystemClipboard: Clipboard {
    private let board = NSPasteboard.general

    package init() {}
    package var changeCount: Int { board.changeCount }

    package func snapshot() -> [ClipboardItem]? {
        let start = board.changeCount
        var items: [ClipboardItem] = []
        for item in board.pasteboardItems ?? [] {
            var flavors: [ClipboardItem.Flavor] = []
            for type in item.types {
                guard let bytes = item.data(forType: type) else { return nil }
                flavors.append(.init(type: type, bytes: bytes))
            }
            items.append(ClipboardItem(flavors: flavors))
        }
        return start == board.changeCount ? items : nil
    }

    package func replace(with items: [ClipboardItem]) -> Bool {
        var objects: [NSPasteboardItem] = []
        for item in items {
            let object = NSPasteboardItem()
            for flavor in item.flavors {
                guard object.setData(flavor.bytes, forType: flavor.type) else { return false }
            }
            objects.append(object)
        }
        board.clearContents()
        return objects.isEmpty || board.writeObjects(objects)
    }
}

package final class TextInjector {
    private let clipboard: Clipboard
    static let eventTag: Int64 = 0x5072_6F6D_7074_5462
    private let paste: (pid_t) -> Bool
    private let replacePrefix: (pid_t, Int) -> Bool
    private let schedule: (@escaping () -> Void) -> Void
    private var pendingRestore: (changeCount: Int, items: [ClipboardItem])?

    package init(
        clipboard: Clipboard = SystemClipboard(),
        paste: @escaping (pid_t) -> Bool = TextInjector.postPaste,
        replacePrefix: @escaping (pid_t, Int) -> Bool = TextInjector.postReplacement,
        schedule: @escaping (@escaping () -> Void) -> Void = { finish in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.45, execute: finish)
        }
    ) {
        self.clipboard = clipboard
        self.paste = paste
        self.replacePrefix = replacePrefix
        self.schedule = schedule
    }

    package func insert(
        _ draft: String, into pid: pid_t, deleting count: Int = 0,
        validate: () -> Bool = { true }
    ) -> Bool {
        var forbidden = forbiddenInputCharacters
        if count > 0 { forbidden.remove(charactersIn: "\n\t") }
        guard (0...512).contains(count), pendingRestore == nil,
            !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            draft.rangeOfCharacter(from: forbidden) == nil,
            let data = draft.data(using: .utf8)
        else { return false }
        let baseline = clipboard.changeCount
        guard let backup = clipboard.snapshot(), baseline == clipboard.changeCount, validate(),
            baseline == clipboard.changeCount
        else { return false }
        let item = ClipboardItem(flavors: [.init(type: .string, bytes: data)])
        guard clipboard.replace(with: [item]) else {
            _ = clipboard.replace(with: backup)
            return false
        }
        let written = clipboard.changeCount
        pendingRestore = (written, backup)
        guard validate(), clipboard.changeCount == written,
            count == 0 ? paste(pid) : replacePrefix(pid, count)
        else {
            restoreClipboard()
            return false
        }
        schedule { [weak self] in
            guard self?.pendingRestore?.changeCount == written else { return }
            self?.restoreClipboard()
        }
        return true
    }

    func restoreClipboard() {
        guard let pendingRestore else { return }
        self.pendingRestore = nil
        if clipboard.changeCount == pendingRestore.changeCount {
            _ = clipboard.replace(with: pendingRestore.items)
        }
    }

    package static func postPaste(_ pid: pid_t) -> Bool {
        postReplacement(pid, 0)
    }

    package static func postReplacement(_ pid: pid_t, _ count: Int) -> Bool {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
            let source = CGEventSource(stateID: .combinedSessionState),
            let paste = keyPair(9, flags: .maskCommand, source: source)
        else { return false }
        if count > 0 {
            guard let backspace = keyPair(51, flags: [], source: source) else { return false }
            for _ in 0..<count {
                for event in backspace { event.postToPid(pid) }
            }
        }
        for event in paste { event.postToPid(pid) }
        return true
    }

    private static func keyPair(_ code: CGKeyCode, flags: CGEventFlags, source: CGEventSource) -> [CGEvent]? {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
            let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
        else { return nil }
        for event in [down, up] {
            event.flags = flags
            event.setIntegerValueField(.eventSourceUserData, value: eventTag)
        }
        return [down, up]
    }
}
