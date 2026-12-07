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
