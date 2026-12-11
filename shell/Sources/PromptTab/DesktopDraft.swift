import Foundation

package enum DesktopDraft {
    package enum Attribute { case value, placeholder, role }

    static let elementLimit = 24
    static let timeLimit: TimeInterval = 0.5
    static let messagingTimeout: Float = 0.05

    static func isTarget(_ target: ActiveTarget) -> Bool {
        // The target detector already verified a desktop AI composer before enabling paste.
        target.acceptsPaste && target.terminalSession == nil && !target.secureInput && target.focus != nil
    }

    package static func canRead(_ target: ActiveTarget, frontmostPID: pid_t?, secureEventInput: Bool) -> Bool {
        isTarget(target) && isForeground(pid: target.pid, frontmostPID: frontmostPID, secureEventInput: secureEventInput)
    }

    static func isForeground(pid: pid_t, frontmostPID: pid_t?, secureEventInput: Bool) -> Bool {
        pid > 0 && pid != getpid() && pid == frontmostPID && !secureEventInput
    }

    /// Nil means the tree could not be read. An empty string is a successfully read empty draft.
    package static func read<Element>(
        composer: Element, elementLimit: Int, hasTime: () -> Bool, isFocused: (Element) -> Bool,
        attribute: (Element, Attribute) -> String?, children: (Element, Int) -> [Element]?,
        isPlaceholder: (Element) -> Bool = { _ in false }
    ) -> String? {
        guard hasTime(), let role = attribute(composer, .role), ["AXTextArea", "AXTextField"].contains(role),
            isFocused(composer), hasTime() else { return nil }
        let value = attribute(composer, .value) ?? ""
        let placeholder = attribute(composer, .placeholder)
        let draft = text(value, excluding: placeholder)
        if !draft.isEmpty { return draft }
        guard hasTime(), let first = children(composer, elementLimit) else { return nil }

        var stack = Array(first.prefix(elementLimit).reversed())
        var remaining = elementLimit
        var pieces: [String] = []
        while remaining > 0, let element = stack.popLast() {
            guard hasTime(), let role = attribute(element, .role) else { return nil }
            remaining -= 1
            if isPlaceholder(element) { continue }
            if role == "AXStaticText" {
                let piece = text(attribute(element, .value) ?? "", excluding: placeholder)
                if !piece.isEmpty, !text(piece, excluding: attribute(element, .placeholder)).isEmpty {
                    pieces.append(piece)
                }
            } else if remaining > 0 {
                guard hasTime(), let descendants = children(element, remaining) else { return nil }
                let prefix = descendants.prefix(remaining)
                // Descendants come before later siblings in document order.
                stack.removeFirst(max(0, stack.count + prefix.count - remaining))
                stack.append(contentsOf: prefix.reversed())
            }
        }
        return boundedText(pieces.joined(separator: "\n"))
    }

    package static func hasPlaceholderClass(_ classes: [String]) -> Bool {
        classes.contains {
            ["placeholder", "ProseMirror-placeholder", "tiptap-placeholder", "is-editor-empty"].contains($0)
        }
    }

    package static func excludingComposer<Element>(
        from elements: [Element], chain: [Element], equal: (Element, Element) -> Bool
    ) -> [Element] {
        elements.filter { element in !chain.contains { equal(element, $0) } }
    }

    /// Match the engine's UTF-16 string length limit without splitting a grapheme.
    static func boundedText(_ text: String) -> String {
        var result = ""
        var length = 0
        for character in text {
            let clean: String
            if character.isNewline {
                clean = "\n"
            } else if character == "\t" || !character.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) {
                clean = String(character)
            } else {
                continue
            }
            length += clean.utf16.count
            if length > 4000 { break }
            result.append(contentsOf: clean)
        }
        return result
    }

    private static func text(_ value: String, excluding placeholder: String?) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != placeholder?.trimmingCharacters(in: .whitespacesAndNewlines) else {
            return ""
        }
        return boundedText(value)
    }
}

package struct DesktopDraftDebounce {
    private static let interval: TimeInterval = 0.6
    private var candidate: String?
    private var changedAt: TimeInterval = 0
    package private(set) var value: String?

    package init() {}

    init(captured text: String?) {
        candidate = text
        value = text
    }

    package var deadline: TimeInterval? {
        candidate == value ? nil : changedAt + Self.interval
    }

    package mutating func observe(_ text: String, at now: TimeInterval) {
        if text != candidate {
            candidate = text
            changedAt = now
        } else if let deadline, now >= deadline {
            value = text
        }
    }
}
