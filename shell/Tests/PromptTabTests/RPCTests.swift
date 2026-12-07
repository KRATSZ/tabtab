import Foundation
import XCTest

@testable import PromptTab

final class RPCTests: XCTestCase {
    func testRequestIsAJSONRPCLine() throws {
        let request = RPCRequest(id: 42, method: "context.get", params: .init(repoPath: "/test/with\nnewline"))
        let bytes = try RPCCodec.encode(request)
        XCTAssertEqual(bytes.filter { $0 == 10 }.count, 1)
        XCTAssertEqual(bytes.last, 10)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        XCTAssertEqual(object["jsonrpc"] as? String, "2.0")
        XCTAssertEqual(object["id"] as? Int, 42)
        XCTAssertEqual(object["method"] as? String, "context.get")
        XCTAssertEqual((object["params"] as? [String: String])?["repoPath"], "/test/with\nnewline")
    }

    func testDecodesEngineBriefAndRejectsWrongID() throws {
        let wire = Data(
            #"{"jsonrpc":"2.0","id":2,"result":{"state":"ready","brief":{"status_line":"Ready","next_prompts":["Continue"],"compact_brief":"Scope"}}}"#
                .utf8)
        let result = try RPCCodec.decode(ContextResult.self, data: wire, id: 2)
        XCTAssertEqual(result.brief, Brief(statusLine: "Ready", nextPrompts: ["Continue"], compactBrief: "Scope"))
        XCTAssertThrowsError(try RPCCodec.decode(ContextResult.self, data: wire, id: 3))
    }

    func testDecodesErrorEnvelope() {
        let wire = Data(#"{"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"Method not found"}}"#.utf8)
        XCTAssertThrowsError(try RPCCodec.decode(ContextResult.self, data: wire, id: 3)) {
            XCTAssertEqual($0 as? RPCFault, RPCFault(code: -32601, message: "Method not found"))
        }
    }

    func testLibrarySearchAndFeedbackWireFields() throws {
        let search = RPCRequest(
            id: 5, method: "library.search", params: .init(repoPath: "/repo", query: "fix", trigger: "/"))
        let feedback = RPCRequest(
            id: 6, method: "feedback.record",
            params: .init(
                repoPath: "/repo", source: "template", id: "fix.md", event: .edited,
                text: "Revised draft", eventId: "unique-event"))
        let searchObject = try XCTUnwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(search)) as? [String: Any])
        let feedbackObject = try XCTUnwrap(
            JSONSerialization.jsonObject(with: RPCCodec.encode(feedback)) as? [String: Any])
        XCTAssertEqual(searchObject["method"] as? String, "library.search")
        XCTAssertEqual(
            searchObject["params"] as? [String: String], ["repoPath": "/repo", "query": "fix", "trigger": "/"])
        XCTAssertEqual(feedbackObject["method"] as? String, "feedback.record")
        XCTAssertEqual(
            feedbackObject["params"] as? [String: String],
            [
                "repoPath": "/repo", "source": "template", "id": "fix.md", "event": "edited",
                "text": "Revised draft", "eventId": "unique-event",
            ])
    }

    func testFramerHandlesFragmentedAndBatchedResponses() throws {
        var framer = RPCFramer()
        framer.append(Data("one".utf8))
        XCTAssertNil(try framer.next())
        framer.append(Data("\ntwo\npartial".utf8))
        XCTAssertEqual(try framer.next(), Data("one".utf8))
        XCTAssertEqual(try framer.next(), Data("two".utf8))
        XCTAssertNil(try framer.next())
        framer.append(Data(repeating: 65, count: RPCFramer.maxLine + 1))
        XCTAssertThrowsError(try framer.next())
    }
}

extension RPCTests {
    func testContextParamsCarrySessionFieldsAndStayBackwardCompatible() throws {
        let request = RPCRequest(
            id: 7, method: "context.refresh",
            params: .init(
                repoPath: "/repo", sessionKey: "com.deepseek.dsh|Fix parser", sessionTitle: "Fix parser",
                appBundle: "com.deepseek.dsh", viewportText: "assistant: next I will run the tests",
                force: true))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(request)) as? [String: Any])
        let params = try XCTUnwrap(object["params"] as? [String: Any])
        XCTAssertEqual(params["repoPath"] as? String, "/repo")
        XCTAssertEqual(params["sessionKey"] as? String, "com.deepseek.dsh|Fix parser")
        XCTAssertEqual(params["sessionTitle"] as? String, "Fix parser")
        XCTAssertEqual(params["appBundle"] as? String, "com.deepseek.dsh")
        XCTAssertEqual(params["viewportText"] as? String, "assistant: next I will run the tests")
        XCTAssertEqual(params["force"] as? Bool, true)

        // A pre-existing call must not grow any of the new keys on the wire.
        let legacy = RPCRequest(id: 8, method: "context.get", params: .init(repoPath: "/repo"))
        let legacyObject = try XCTUnwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(legacy)) as? [String: Any])
        let legacyParams = try XCTUnwrap(legacyObject["params"] as? [String: Any])
        XCTAssertEqual(Set(legacyParams.keys), ["repoPath"])
        XCTAssertNil(legacyParams["sessionKey"])
        XCTAssertNil(legacyParams["force"])

        // `context.unwatch` and `complete.suggest` only need the session key.
        let unwatch = RPCRequest(
            id: 9, method: "context.unwatch", params: .init(repoPath: "/repo", sessionKey: "com.openai.codex|Task"))
        let unwatchObject = try XCTUnwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(unwatch)) as? [String: Any])
        XCTAssertEqual(unwatchObject["method"] as? String, "context.unwatch")
        XCTAssertEqual(
            (unwatchObject["params"] as? [String: Any])?["sessionKey"] as? String, "com.openai.codex|Task")
        let suggest = RPCRequest(
            id: 10, method: "complete.suggest",
            params: .init(repoPath: "/repo", prefix: "Run", sessionKey: "com.openai.codex|Task"))
        let suggestObject = try XCTUnwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(suggest)) as? [String: Any])
        let suggestParams = try XCTUnwrap(suggestObject["params"] as? [String: Any])
        XCTAssertEqual(suggestParams["prefix"] as? String, "Run")
        XCTAssertEqual(suggestParams["sessionKey"] as? String, "com.openai.codex|Task")
    }

    func testForcedParamsAddForceWithoutDroppingFields() throws {
        let base = RPCRequest.Params(
            repoPath: "/repo", sessionKey: "com.openai.codex|Task", sessionTitle: "Task",
            appBundle: "com.openai.codex", viewportText: "tail")
        let forced = RPCRequest(
            id: 11, method: "context.refresh", params: base.forced())
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(forced)) as? [String: Any])
        let params = try XCTUnwrap(object["params"] as? [String: Any])
        XCTAssertEqual(params["force"] as? Bool, true)
        XCTAssertEqual(params["sessionKey"] as? String, "com.openai.codex|Task")
        XCTAssertEqual(params["viewportText"] as? String, "tail")
        XCTAssertEqual(params["repoPath"] as? String, "/repo")
    }

    func testDraftTextEncodingPreservesNewlinesAndBoundsUTF16Length() throws {
        let prefix = "中文\n"
        let payload = prefix + String(repeating: "🙂", count: 2100)
        let params = RPCRequest.Params(repoPath: "/repo", viewportText: "last answer", draftText: payload)
        let request = RPCRequest(id: 16, method: "context.watch", params: params.forced())
        let bytes = try RPCCodec.encode(request)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        let encoded = try XCTUnwrap(object["params"] as? [String: Any])
        let draft = try XCTUnwrap(encoded["draftText"] as? String)
        XCTAssertEqual(bytes.filter { $0 == 10 }.count, 1)
        XCTAssertEqual(draft, prefix + String(repeating: "🙂", count: 1998))
        XCTAssertEqual(draft.utf16.count, 3999)
        XCTAssertEqual(encoded["viewportText"] as? String, "last answer")
        XCTAssertEqual(encoded["force"] as? Bool, true)

        let clear = RPCRequest(id: 17, method: "context.refresh", params: .init(repoPath: "/repo", draftText: ""))
        let clearObject = try XCTUnwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(clear)) as? [String: Any])
        XCTAssertEqual((clearObject["params"] as? [String: Any])?["draftText"] as? String, "")
    }

    func testDecodesBriefFreshnessAndSessionKey() throws {
        let wire = Data(
            #"{"jsonrpc":"2.0","id":12,"result":{"state":"ready","brief":{"status_line":"Ready","next_prompts":["Continue (run tests)"],"compact_brief":"Scope","updated_at":1700000000000,"session_key":"com.openai.codex|Fix parser"}}}"#
                .utf8)
        let result = try RPCCodec.decode(ContextResult.self, data: wire, id: 12)
        XCTAssertEqual(result.brief?.updatedAt, 1_700_000_000_000)
        XCTAssertEqual(result.brief?.sessionKey, "com.openai.codex|Fix parser")
        XCTAssertEqual(result.brief?.nextPrompts, ["Continue (run tests)"])

        // Older engines omit both fields; the brief still decodes and the HUD simply shows no age.
        let legacy = Data(
            #"{"jsonrpc":"2.0","id":13,"result":{"state":"ready","brief":{"status_line":"Ready","next_prompts":[],"compact_brief":"Scope"}}}"#
                .utf8)
        let old = try RPCCodec.decode(ContextResult.self, data: legacy, id: 13)
        XCTAssertNil(old.brief?.updatedAt)
        XCTAssertNil(old.brief?.sessionKey)

        // A numeric string is still a usable freshness value instead of a decode failure.
        let text = Data(
            #"{"jsonrpc":"2.0","id":14,"result":{"state":"ready","brief":{"status_line":"R","next_prompts":[],"compact_brief":"S","updated_at":"1700000000000"}}}"#
                .utf8)
        XCTAssertEqual(try RPCCodec.decode(ContextResult.self, data: text, id: 14).brief?.updatedAt, 1_700_000_000_000)
    }

    func testDecodesOptionalRecapNote() throws {
        func decodeBrief(_ recapField: String) throws -> Brief {
            let json = #"{"jsonrpc":"2.0","id":15,"result":{"state":"ready","brief":{"status_line":"Ready","next_prompts":["Continue"],"compact_brief":"Scope"\#(recapField)}}}"#
            let result = try RPCCodec.decode(ContextResult.self, data: Data(json.utf8), id: 15)
            return try XCTUnwrap(result.brief)
        }

        let brief = try decodeBrief(#", "recap_note":"已完成解析。\n正在补充单元测试。""#)
        XCTAssertEqual(brief.recapNote, "已完成解析。\n正在补充单元测试。")
        XCTAssertEqual(brief.nextPrompts, ["Continue"])
        XCTAssertNil(try decodeBrief("").recapNote)
        XCTAssertNil(try decodeBrief(#", "recap_note":null"#).recapNote)
        XCTAssertNil(try decodeBrief(#", "recap_note":"""#).recapNote)
        XCTAssertNil(try decodeBrief(#", "recap_note":" \t\n\u3000""#).recapNote)
    }
}
