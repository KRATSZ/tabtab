import Foundation

package enum DesktopDraft {
    package enum Attribute { case value, placeholder, role }

    static let elementLimit = 24
    static let timeLimit: TimeInterval = 0.1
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
        isPlaceholder: (Element) -> Bool = { _ in false }, allowEditableGroup: Bool = false
    ) -> String? {
        guard hasTime(), let role = attribute(composer, .role),
            DesktopInputPolicy.textRoles.contains(role) || (allowEditableGroup && role == "AXGroup"),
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
    package static func hasSignificantChange(from previous: String, to current: String) -> Bool {
        guard previous != current else { return false }
        let left = Array(previous)
        let right = Array(current)
        let length = max(left.count, right.count)
        if abs(left.count - right.count) * 5 > left.count { return true }
        let prefix = zip(left, right).prefix { $0.0 == $0.1 }.count
        let suffix = zip(left.dropFirst(prefix).reversed(), right.dropFirst(prefix).reversed())
            .prefix { $0.0 == $0.1 }.count
        let a = left.dropFirst(prefix).dropLast(suffix)
        let b = right.dropFirst(prefix).dropLast(suffix)
        let threshold = length / 2
        guard max(a.count, b.count) > threshold else { return false }
        var prior = Array(0...b.count)
        var row = prior
        for (i, first) in a.enumerated() {
            row[0] = i + 1
            for (j, second) in b.enumerated() {
                row[j + 1] = min(prior[j + 1] + 1, row[j] + 1, prior[j] + (first == second ? 0 : 1))
            }
            if row.min()! > threshold { return true }
            swap(&prior, &row)
        }
        return prior[b.count] > threshold
    }

    static func adjust(_ prompts: [String], for value: String) -> [String] {
        let punctuation = CharacterSet.punctuationCharacters.union(.whitespacesAndNewlines)
        let draft = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let tail = draft.suffix(80).trimmingCharacters(in: punctuation)
        var seen = Set<String>()
        return prompts.compactMap { prompt in
            let raw = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
            let body = raw.hasPrefix(draft) ? String(raw.dropFirst(draft.count)) : raw
            let plain = body.trimmingCharacters(in: punctuation)
            let overlap = (2...max(2, min(tail.count, plain.count))).reversed().first {
                $0 <= tail.count && $0 <= plain.count && tail.suffix($0) == plain.prefix($0)
            } ?? 0
            let remainder = overlap == 0 ? body : String(plain.dropFirst(overlap))
            let clipped = String(remainder.prefix(80)).trimmingCharacters(in: .whitespacesAndNewlines)
            let key = clipped.trimmingCharacters(in: punctuation)
            guard !key.isEmpty, seen.insert(key).inserted else { return nil }
            if let last = value.unicodeScalars.last, punctuation.contains(last) {
                return clipped.trimmingCharacters(in: punctuation)
            }
            let separator = DraftSeparator.beforeSuggestion(after: value, suggestion: clipped, terminal: false)
            return separator == .comma ? separator.rawValue + String(clipped.prefix(79)) : clipped
        }
    }
}

package struct DesktopDraftDebounce {
    private static let interval: TimeInterval = 3
    package private(set) var candidate: String?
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
