import Foundation
#if !SELF_CHECK
import XCTest
#endif

@testable import PromptTab

final class RPCTests: XCTestCase {
    func testRequestIsAJSONRPCLine() throws {
        let request = CardRequest.writeNote(sessionId: "session-a", content: "one\ntwo")
        let bytes = try RPCCodec.encode(request)
        XCTAssertEqual(bytes.filter { $0 == 10 }.count, 1)
        XCTAssertEqual(bytes.last, 10)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        XCTAssertEqual(object["jsonrpc"] as? String, "2.0")
        XCTAssertEqual(object["id"] as? Int, 1)
        XCTAssertEqual(object["method"] as? String, "note.write")
        XCTAssertEqual((object["params"] as? [String: String])?["content"], "one\ntwo")
    }

    func testDecodesHealthAndRejectsWrongID() throws {
        let wire = Data(#"{"jsonrpc":"2.0","id":2,"result":{"ok":true,"cloud_enabled":false,"configuration_issue":"base_url"}}"#.utf8)
        let result = try RPCCodec.decode(HealthResult.self, data: wire, id: 2)
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.cloudEnabled, false)
        XCTAssertEqual(result.configurationIssue, "base_url")
        XCTAssertThrowsError(try RPCCodec.decode(HealthResult.self, data: wire, id: 3))
    }

    func testDecodesErrorEnvelope() {
        let wire = Data(#"{"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"Method not found"}}"#.utf8)
        XCTAssertThrowsError(try RPCCodec.decode(HealthResult.self, data: wire, id: 3)) {
            XCTAssertEqual($0 as? RPCFault, RPCFault(code: -32601, message: "Method not found"))
        }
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
