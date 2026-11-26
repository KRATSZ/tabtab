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
