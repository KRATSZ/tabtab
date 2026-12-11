import Foundation

package struct LibraryPrompt: Decodable, Equatable {
    package let source: String
    package let id: String
    package let name: String
    package let description: String
    package let text: String

    package init(source: String, id: String, name: String, description: String, text: String) {
        self.source = source
        self.id = id
        self.name = name
        self.description = description
        self.text = text
    }
}

package struct LibraryQuery: Equatable {
    package let trigger: String
    package let query: String
    package var backspaces: Int { query.count + 1 }

    init?(_ prefix: String, startsAtBoundary: Bool) {
        let space = prefix.lastIndex(of: " ")
        guard space != nil || startsAtBoundary else { return nil }
        let token = space.map { prefix[prefix.index(after: $0)...] } ?? prefix[...]
        guard let first = token.first, first == "/" || first == "$" else { return nil }
        let query = token.dropFirst()
        guard !query.contains(where: { $0.isWhitespace || $0 == "/" || $0 == "$" }) else { return nil }
        self.trigger = String(first)
        self.query = String(query)
    }
}

struct LibraryList: Equatable {
    let query: LibraryQuery
    var entries: [LibraryPrompt]?
    var selection = 0

    var selected: LibraryPrompt? {
        guard let entries, entries.indices.contains(selection) else { return nil }
        return entries[selection]
    }
}

package enum FeedbackEvent: String, Encodable { case adopted, edited, ignored, dismissed, corrected }
