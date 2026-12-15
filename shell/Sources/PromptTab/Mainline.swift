import Foundation

package enum ChainState: String, Codable {
    case done, current, next

    var accessibilityKey: String {
        switch self {
        case .done: return "Completed"
        case .current: return "You are here"
        case .next: return "Upcoming"
        }
    }
}

package struct ChainStep: Codable, Equatable {
    static let maximumCount = 7
    package static let maximumLabelLength = 10
    package let label: String
    package let state: ChainState

    package init(label: String, state: ChainState) {
        self.label = label
        self.state = state
    }

    static func usable(_ steps: [Self]?) -> [Self]? {
        let clean = (steps ?? []).compactMap { step -> Self? in
            let label = step.label.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            return label.isEmpty ? nil : Self(label: label, state: step.state)
        }
        let current = clean.indices.filter { clean[$0].state == .current }
        guard current.count == 1, let index = current.first else { return nil }
        // Keep a contiguous slice and always retain the current step when an engine sends too many.
        let start = min(max(0, index - maximumCount / 2), max(0, clean.count - maximumCount))
        return Array(clean.dropFirst(start).prefix(maximumCount))
    }

    // A malformed element decodes as nil and still advances the array decoder.
    struct WireElement: Decodable {
        let step: ChainStep?

        init(from decoder: Decoder) throws {
            step = try? ChainStep(from: decoder)
        }
    }
}

package struct MainlineDraft: Equatable {
    package struct Step: Identifiable, Equatable {
        package let id = UUID()
        package var label: String
    }

    package enum Validation: String, Error {
        case label = "Enter a name on one line for each step, or delete the empty step."
    }

    package private(set) var steps: [Step]

    package init(_ labels: [String]) { steps = labels.map { Step(label: $0) } }

    package mutating func add() { steps.append(Step(label: "")) }

    package mutating func remove(_ id: Step.ID) {
        steps.removeAll { $0.id == id }
    }

    package mutating func rename(_ id: Step.ID, to label: String) {
        guard let index = steps.firstIndex(where: { $0.id == id }) else { return }
        steps[index].label = label
    }

    package mutating func move(_ id: Step.ID, by offset: Int) {
        guard let index = steps.firstIndex(where: { $0.id == id }), offset == -1 || offset == 1,
              steps.indices.contains(index + offset) else { return }
        steps.swapAt(index, index + offset)
    }

    package func stepsForSave() throws -> [String] {
        let labels = steps.map { $0.label.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard labels.allSatisfy({ label in
            !label.isEmpty && !label.contains(where: \.isNewline)
                && !label.unicodeScalars.contains { $0.properties.generalCategory == .control }
        }) else { throw Validation.label }
        return labels
    }
}

package struct ProjectMap: Codable, Equatable {
    package var original: String
    package var pinned: String?

    package init(original: String = "", pinned: String? = nil) {
        self.original = original
        self.pinned = pinned
    }

    // Keep the exact source for the diagram. Only the editable outline is normalized.
    package func outline() -> [String] {
        var seen = Set<String>()
        let separators = CharacterSet(charactersIn: " │└┌├─┘┐┴┬╭╮╰╯┃━+*#-•\\").union(.whitespaces)
        return original.components(separatedBy: .newlines).flatMap { line in
            line.replacingOccurrences(of: "->", with: "→").components(separatedBy: "→")
        }.compactMap { raw in
            let label = raw.trimmingCharacters(in: separators)
                .replacingOccurrences(of: #"^\d+[.、)]\s*"#, with: "", options: .regularExpression)
                .replacingOccurrences(of: #"\s{2,}"#, with: " · ", options: .regularExpression)
                .replacingOccurrences(of: #"\s*·?\s*↔\s*·?\s*"#, with: " ↔ ", options: .regularExpression)
            guard label.contains(where: { $0.isLetter || $0.isNumber }),
                  seen.insert(label.lowercased()).inserted else { return nil }
            return label
        }
    }

    // Match the AI's current topic locally. A parallel branch is never assumed completed.
    package func locate(in steps: [String], signals: [String]) -> String? {
        if let pinned, steps.contains(pinned) { return pinned }
        for signal in signals where !signal.isEmpty {
            if steps.contains(signal) { return signal }
            let hits = steps.filter { step in
                step.components(separatedBy: CharacterSet(charactersIn: "·↔")).contains { part in
                    let name = part.trimmingCharacters(in: .whitespaces)
                    return name.count >= 2 && signal.localizedCaseInsensitiveContains(name)
                }
            }
            if hits.count == 1 { return hits.first }
            if !hits.isEmpty { return nil }
        }
        return nil
    }
}

struct FixedRoute: Equatable {
    let map: ProjectMap
    let steps: [String]
    var current: String?

    func located(using brief: Brief?, draft: String?) -> Self {
        var route = self
        let topic = brief?.chain?.first(where: { $0.state == .current })?.label
        route.current = map.locate(in: steps, signals: [draft, topic, brief?.statusLine, brief?.recapNote].compactMap { $0 })
        return route
    }
}
