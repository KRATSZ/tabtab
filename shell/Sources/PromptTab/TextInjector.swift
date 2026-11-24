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
    private let paste: (pid_t) -> Bool
    private let schedule: (@escaping () -> Void) -> Void
    private var inFlight = false

    package init(clipboard: Clipboard = SystemClipboard(),
         paste: @escaping (pid_t) -> Bool = TextInjector.postPaste,
         schedule: @escaping (@escaping () -> Void) -> Void = { finish in
             DispatchQueue.main.asyncAfter(deadline: .now() + 0.45, execute: finish)
         }) {
        self.clipboard = clipboard
        self.paste = paste
        self.schedule = schedule
    }

    package func insert(_ draft: String, into pid: pid_t, validate: () -> Bool = { true }) -> Bool {
        let forbidden = CharacterSet.controlCharacters.union(.newlines)
        guard !inFlight, !draft.trimmingCharacters(in: .whitespaces).isEmpty,
              draft.rangeOfCharacter(from: forbidden) == nil,
              let data = draft.data(using: .utf8) else { return false }
        let baseline = clipboard.changeCount
        guard let backup = clipboard.snapshot(), baseline == clipboard.changeCount, validate(),
              baseline == clipboard.changeCount else { return false }
        let item = ClipboardItem(flavors: [.init(type: .string, bytes: data)])
        guard clipboard.replace(with: [item]) else {
            _ = clipboard.replace(with: backup)
            return false
        }
        let written = clipboard.changeCount
        let restore = { [self] in
            if clipboard.changeCount == written { _ = clipboard.replace(with: backup) }
            inFlight = false
        }
        guard paste(pid) else { restore(); return false }
        inFlight = true
        schedule(restore)
        return true
    }

    package static func postPaste(_ pid: pid_t) -> Bool {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
              let source = CGEventSource(stateID: .combinedSessionState),
              let down = CGEvent(keyboardEventSource: source, virtualKey: 9, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: 9, keyDown: false) else { return false }
        down.flags = .maskCommand
        up.flags = .maskCommand
        down.postToPid(pid)
        up.postToPid(pid)
        return true
    }
}
