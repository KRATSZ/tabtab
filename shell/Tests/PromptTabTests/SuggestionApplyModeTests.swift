import Foundation
import XCTest
@testable import PromptTab

final class SuggestionApplyModeTests: XCTestCase {
    func testUndoRemovesOnlyTheContinuation() {
        let draft = "  第一行\n帮我看下导出"
        let suffix = "，再用中文表格验证"
        let end = draft.utf16.count
        let original = DraftSnapshot(text: draft, selection: NSRange(location: end, length: 0))
        guard let undo = SuggestionUndo(before: original, inserted: suffix) else {
            XCTAssertTrue(false)
            return
        }
        XCTAssertEqual(undo.range, NSRange(location: end, length: suffix.utf16.count))
        XCTAssertTrue(undo.matches(DraftSnapshot(text: draft + suffix, selection: undo.range), selected: true))
        XCTAssertFalse(undo.matches(DraftSnapshot(text: draft + suffix + "字", selection: undo.range), selected: true))
        XCTAssertTrue(undo.isRestored(original))
    }

    func testContextWireCarriesContinuationMetadataAndAcceptsLegacyReplies() throws {
        let draftID = "abc123"
        for (field, mode): (String, SuggestionApplyMode) in [
            ("", .append), (#","apply_mode":"continue","draft_id":"abc123""#, .continue),
            (#","apply_mode":"replace","draft_id":"abc123""#, .replace),
        ] {
            let reply = """
            {"jsonrpc":"2.0","id":1,"result":{"state":"ready","brief":{
                "status_line":"导出","next_prompts":["检查导出"],"compact_brief":"导出"\(field)
            }}}
            """
            let result = try RPCCodec.decode(SuggestionContextResult.self, data: Data(reply.utf8), id: 1)
            XCTAssertEqual(result.brief?.brief, Brief(statusLine: "导出", nextPrompts: ["检查导出"], compactBrief: "导出"))
            XCTAssertEqual(result.brief?.applyMode, mode)
            XCTAssertEqual(result.brief?.draftId, field.isEmpty ? nil : draftID)
        }
    }

    func testVerificationReplyDecodesButtons() throws {
        let reply = """
        {"jsonrpc":"2.0","id":1,"result":{"state":"ready","brief":{
            "status_line":"跟进导出","next_prompts":[],"compact_brief":"导出",
            "verification_mode":"unsure","verification":{"type":"verification","question":"先做哪一步？","options":["查编码","看字体"]}
        }}}
        """
        let result = try RPCCodec.decode(SuggestionContextResult.self, data: Data(reply.utf8), id: 1)
        XCTAssertEqual(result.brief?.brief.verification?.question, "先做哪一步？")
        XCTAssertEqual(result.brief?.brief.verification?.options, ["查编码", "看字体"])
    }

    func testSuggestionStatusAndAppendUndoAreLocalized() throws {
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            for key in ["Append after draft", "Updating…", "Undo added text", "Added text removed."] {
                XCTAssertTrue(strings[key]?.isEmpty == false)
            }
        }
    }
}
