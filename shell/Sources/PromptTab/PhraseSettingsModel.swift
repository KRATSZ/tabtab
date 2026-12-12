import Foundation

package enum PhraseOrigin: String, Decodable {
    case preset, user, discovered

    package var title: String {
        switch self {
        case .preset: return "Preset phrase"
        case .user: return "Added by you"
        case .discovered: return "Discovered phrase"
        }
    }
}

package struct PhraseEntry: Decodable, Equatable, Identifiable {
    package let id: String
    package let name: String
    package let text: String
    package let origin: PhraseOrigin

    package init(id: String, name: String, text: String, origin: PhraseOrigin) {
        self.id = id
        self.name = name
        self.text = text
        self.origin = origin
    }

    package var preview: String {
        text.split(separator: "\n", maxSplits: 2, omittingEmptySubsequences: false).prefix(2).joined(separator: "\n")
    }
}

package struct PhraseCandidate: Decodable, Equatable, Identifiable {
    package let id: String
    package let name: String
    package let text: String
    package let count: Int?
    package let similarity: Double?

    package init(id: String, name: String, text: String, count: Int? = nil, similarity: Double? = nil) {
        self.id = id
        self.name = name
        self.text = text
        self.count = count
        self.similarity = similarity
    }
}

package struct PhraseDraft: Identifiable {
    package let id = UUID()
    package let entryID: String?
    package var name: String
    package var text: String

    package init(_ entry: PhraseEntry? = nil) {
        entryID = entry?.id
        name = entry?.name ?? ""
        text = entry?.text ?? ""
    }

    package var canSave: Bool {
        let body = text.replacingOccurrences(of: "\r\n", with: "\n")
        return !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            name.unicodeScalars.count <= 80 && text.unicodeScalars.count <= 1000 &&
            !name.unicodeScalars.contains(where: Self.isControl) &&
            !body.unicodeScalars.contains { $0 != "\n" && $0 != "\t" && Self.isControl($0) }
    }

    private static func isControl(_ scalar: Unicode.Scalar) -> Bool {
        scalar.properties.generalCategory == .control || scalar == "\u{2028}" || scalar == "\u{2029}"
    }
}

package struct PhraseSettingsState {
    package private(set) var entries: [PhraseEntry] = []
    package private(set) var candidates: [PhraseCandidate] = []
    package private(set) var repo = ""
    private var hiddenCandidates: Set<String> = []

    package init() {}

    package mutating func setEntries(_ values: [PhraseEntry]) { entries = values }

    package mutating func selectRepo(_ path: String) {
        repo = path
        candidates = []
        hiddenCandidates = []
    }

    package mutating func setCandidates(_ values: [PhraseCandidate], repo path: String) {
        guard path == repo else { return }
        candidates = Array(values.filter { !hiddenCandidates.contains($0.id) }.prefix(3))
    }

    package mutating func saved(_ entry: PhraseEntry, replacing id: String? = nil) {
        entries.removeAll { $0.id == entry.id || $0.id == id }
        entries.insert(entry, at: 0)
    }

    package mutating func deleted(_ id: String) {
        entries.removeAll { $0.id == id }
    }

    package mutating func hideCandidate(_ id: String, repo path: String) {
        guard path == repo else { return }
        hiddenCandidates.insert(id)
        candidates.removeAll { $0.id == id }
    }
}
