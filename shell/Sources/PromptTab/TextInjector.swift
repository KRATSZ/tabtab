import AppKit
import ApplicationServices
import Carbon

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

package enum DraftSeparator: String {
    case none = ""
    case space = " "
    case comma = "，"

    package static func beforeSuggestion(after text: String?, suggestion: String, terminal: Bool) -> Self {
        if terminal { return text?.last?.isWhitespace == true ? .none : .space }
        guard let last = text?.last, !last.isWhitespace, !last.isPunctuation,
            suggestion.first?.isPunctuation != true else { return .none }
        // Match joinDraftContinuation in the evaluation engine.
        if let text, ["帮我", "请把", "先把", "能否", "能不能", "为什么", "是否", "如何", "怎么", "有没有",
                      "请先", "我想", "我想要", "需要", "请你"].contains(where: { text.hasSuffix($0) }) { return .none }
        return .comma
    }

    package static func matchesTypedPrefix(_ typed: String, beforeCursor text: String) -> Bool {
        text == typed || (text.first?.isWhitespace == true && text.dropFirst() == typed)
    }
}

package final class TextInjector {
    private let clipboard: Clipboard
    static let eventTag: Int64 = 0x5072_6F6D_7074_5462
    private let paste: (pid_t) -> Bool
    private let replacePrefix: (pid_t, Int) -> Bool
    private let schedule: (@escaping () -> Void) -> Void
    private var pendingRestore: (changeCount: Int, items: [ClipboardItem])?

    private static func containsVisibleBase(_ value: String) -> Bool {
        value.unicodeScalars.contains { scalar in
            switch scalar.properties.generalCategory {
            case .nonspacingMark, .spacingMark, .enclosingMark, .format,
                 .control, .lineSeparator, .paragraphSeparator, .spaceSeparator:
                return false
            default:
                return !CharacterSet.whitespacesAndNewlines.contains(scalar)
            }
        }
    }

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
        _ draft: String, into pid: pid_t, deleting count: Int = 0, separator: DraftSeparator = .none,
        validate: () -> Bool = { true }
    ) -> Bool {
        var forbidden = forbiddenInputCharacters
        if count > 0 { forbidden.remove(charactersIn: "\n\t") }
        guard (0...512).contains(count), pendingRestore == nil,
            !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            Self.containsVisibleBase(draft),
            draft.rangeOfCharacter(from: forbidden) == nil
        else { return false }
        let data = Data((separator.rawValue + draft).utf8)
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

    func moveCaretToDraftEnd(_ before: DraftSnapshot, in target: ActiveTarget) -> Bool {
        guard let focus = target.focus, canEdit(focus, pid: target.pid),
            let current = DraftSnapshot(target: target), current.matchesText(before.text),
            current.selection == before.selection else { return false }
        return AXRead.select(before.endCaret, in: focus)
    }

    func restoreCaretAfterCancelledAppend(_ before: DraftSnapshot, in target: ActiveTarget) {
        guard let focus = target.focus, canEdit(focus, pid: target.pid),
            let current = DraftSnapshot(target: target), current.matchesText(before.text),
            current.selection == before.endCaret else { return }
        _ = AXRead.select(before.selection, in: focus)
    }

    func restoreCaretAfterAppend(_ edit: SuggestionUndo, in target: ActiveTarget) -> Bool {
        guard let selection = edit.preservedSelection, let focus = target.focus,
            let draft = DraftSnapshot(target: target), canEdit(focus, pid: target.pid) else { return true }
        guard draft.matchesText(edit.expected) else { return false }
        if draft.selection != edit.caretAfter { return true }
        return AXRead.select(selection, in: focus)
    }

    func restoreCaretAfterUndo(_ edit: SuggestionUndo, in target: ActiveTarget) {
        guard let selection = edit.preservedSelection, let focus = target.focus, canEdit(focus, pid: target.pid)
        else { return }
        _ = AXRead.select(selection, in: focus)
    }

    enum UndoResult {
        case selecting, posted, changed, unavailable

        var messageKey: String {
            switch self {
            case .selecting, .posted: return "Check your draft to confirm the undo."
            case .changed: return "Couldn’t undo because the draft or cursor changed."
            case .unavailable: return "Couldn’t undo safely in this input."
            }
        }
    }

    func selectUndoRange(_ edit: SuggestionUndo, in target: ActiveTarget) -> UndoResult {
        guard let focus = target.focus, let draft = DraftSnapshot(target: target) else { return .unavailable }
        guard edit.matches(draft) else { return .changed }
        guard AXRead.text(focus, in: edit.range)?.utf16.elementsEqual(edit.inserted.utf16) == true,
            canEdit(focus, pid: target.pid), AXRead.select(edit.range, in: focus)
        else { return .unavailable }
        return .selecting
    }

    func applyUndo(_ edit: SuggestionUndo, in target: ActiveTarget) -> UndoResult {
        guard let focus = target.focus,
            let selected = DraftSnapshot(target: target), edit.matches(selected, selected: true) else { return .unavailable }
        guard let source = CGEventSource(stateID: .combinedSessionState),
            let backspace = Self.keyPair(51, flags: [], source: source),
            canEdit(focus, pid: target.pid)
        else { return .unavailable }
        for event in backspace { event.postToPid(target.pid) }
        return .posted
    }

    func cancelUndoSelection(_ edit: SuggestionUndo, in target: ActiveTarget) {
        guard let focus = target.focus, let draft = DraftSnapshot(target: target),
            edit.matches(draft, selected: true) || edit.matches(draft), canEdit(focus, pid: target.pid)
        else { return }
        _ = AXRead.select(edit.preservedSelection ?? edit.caretAfter, in: focus)
    }

    private func canEdit(_ focus: AXUIElement, pid: pid_t) -> Bool {
        let current: AXUIElement? = AXRead.attribute(AXRead.application(pid), kAXFocusedUIElementAttribute)
        return current.map { CFEqual($0, focus) } == true && !IsSecureEventInputEnabled()
            && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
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
