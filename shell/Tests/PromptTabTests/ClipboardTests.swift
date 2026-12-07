import AppKit
import XCTest

@testable import PromptTab

private final class MockClipboard: Clipboard {
    var changeCount = 0
    var items: [ClipboardItem]
    var readable = true
    init(_ items: [ClipboardItem]) { self.items = items }
    func snapshot() -> [ClipboardItem]? { readable ? items : nil }
    func replace(with items: [ClipboardItem]) -> Bool {
        self.items = items
        changeCount += 1
        return true
    }
}

final class ClipboardTests: XCTestCase {
    private let original = [
        ClipboardItem(flavors: [
            .init(type: .string, bytes: Data("Original".utf8)),
            .init(type: .rtf, bytes: Data([0, 2, 5])),
        ]),
        ClipboardItem(flavors: [.init(type: .png, bytes: Data([2, 4, 8]))]),
    ]

    func testRestoresAllItemsAndTypesAfterPaste() {
        let board = MockClipboard(original)
        var finish: (() -> Void)?
        var targets: [pid_t] = []
        let injector = TextInjector(
            clipboard: board,
            paste: {
                targets.append($0)
                return true
            },
            schedule: { finish = $0 })
        XCTAssertTrue(injector.insert("Continue", into: 42))
        XCTAssertEqual(board.items, [.init(flavors: [.init(type: .string, bytes: Data("Continue".utf8))])])
        XCTAssertFalse(injector.insert("Other", into: 42))
        XCTAssertEqual(targets, [42])
        finish?()
        XCTAssertEqual(board.items, original)
    }

    func testRevalidatesDestinationAfterWritingClipboardForPlainPaste() {
        let board = MockClipboard(original)
        var posted = false
        let injector = TextInjector(
            clipboard: board,
            paste: { _ in
                posted = true
                return true
            }, schedule: { _ in })
        XCTAssertFalse(injector.insert("Continue", into: 42) { board.items == self.original })
        XCTAssertFalse(posted)
        XCTAssertEqual(board.items, original)
    }

    func testDoesNotOverwriteClipboardChangedByAnotherApp() {
        let board = MockClipboard(original)
        var finish: (() -> Void)?
        let injector = TextInjector(clipboard: board, paste: { _ in true }, schedule: { finish = $0 })
        XCTAssertTrue(injector.insert("Continue", into: 42))
        _ = board.replace(with: [])
        finish?()
        XCTAssertEqual(board.items, [])
    }

    func testRejectsControlCharactersOrUnreadableClipboardAndRestoresWhenPasteFails() {
        let board = MockClipboard(original)
        var attempted = false
        let injector = TextInjector(
            clipboard: board,
            paste: { _ in
                attempted = true
                return false
            },
            schedule: { _ in XCTFail("Unexpected scheduled restore") })
        XCTAssertFalse(injector.insert("Run\n", into: 42))
        XCTAssertFalse(injector.insert("Escape\u{1B}", into: 42))
        XCTAssertFalse(injector.insert("Continue", into: 42, validate: { false }))
        XCTAssertEqual(board.changeCount, 0)
        board.readable = false
        XCTAssertFalse(injector.insert("Continue", into: 42))
        XCTAssertFalse(attempted)
        board.readable = true
        XCTAssertFalse(injector.insert("Continue", into: 42))
        XCTAssertTrue(attempted)
        XCTAssertEqual(board.items, original)
    }

    func testSeparatesSuggestionsOnlyAfterReadableNonWhitespace() {
        for before in [nil, "", "PTUX_END ", "PTUX_END\n", "PTUX_END\t"] {
            XCTAssertEqual(DraftSeparator.beforeSuggestion(after: before, terminal: false), .none)
            XCTAssertEqual(DraftSeparator.beforeSuggestion(after: before, terminal: true), .none)
        }
        XCTAssertEqual(DraftSeparator.beforeSuggestion(after: "PTUX_END", terminal: false), .newline)
        XCTAssertEqual(DraftSeparator.beforeSuggestion(after: "末👍🏽", terminal: false), .newline)
        XCTAssertEqual(DraftSeparator.beforeSuggestion(after: "PTUX_END", terminal: true), .space)
    }

    func testPastesOnlyTheSuggestionAndSeparatorAfterValidatingTheCursor() {
        for (separator, terminal, expected): (DraftSeparator, Bool, String) in [
            (.newline, false, "\nContinue"), (.space, true, " Continue"), (.none, false, "Continue"),
        ] {
            let board = MockClipboard(original)
            var posted: [ClipboardItem] = []
            var validations = 0
            var restore: (() -> Void)?
            let injector = TextInjector(clipboard: board, paste: { _ in
                posted = board.items
                return true
            }, schedule: { restore = $0 })
            let priorText = separator == .none ? "PTUX_END\n" : "PTUX_END"
            XCTAssertTrue(injector.insert("Continue", into: 42, separator: separator) {
                validations += 1
                return separator.matchesPosition((priorText, false), terminal: terminal)
            })
            XCTAssertEqual(validations, 2)
            XCTAssertEqual(posted, [.init(flavors: [.init(type: .string, bytes: Data(expected.utf8))])])
            restore?()
            XCTAssertEqual(board.items, original)
        }
        XCTAssertTrue(DraftSeparator.none.matchesPosition(nil, terminal: false))
        XCTAssertFalse(DraftSeparator.newline.matchesPosition(nil, terminal: false))
        XCTAssertFalse(DraftSeparator.newline.matchesPosition(("PTUX_END", true), terminal: false))
        XCTAssertFalse(DraftSeparator.newline.matchesPosition(("PTUX_END ", false), terminal: false))
        for prefix in ["", " ", "\n"] {
            XCTAssertTrue(DraftSeparator.matchesTypedPrefix("/review", beforeCursor: prefix + "/review"))
        }
        XCTAssertFalse(DraftSeparator.matchesTypedPrefix("/review", beforeCursor: "x/review"))
        XCTAssertFalse(DraftSeparator.matchesTypedPrefix("/review", beforeCursor: "\n/other"))
    }
}
