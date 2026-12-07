import Foundation
import PromptTab

struct RPCChecks {
    func testRequestIsAJSONRPCLine() throws {
        let request = RPCRequest(id: 42, method: "context.get", params: .init(repoPath: "/test/with\nnewline"))
        let bytes = try RPCCodec.encode(request)
        checkEqual(bytes.filter { $0 == 10 }.count, 1)
        checkEqual(bytes.last, 10)
        let object = try unwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        checkEqual(object["jsonrpc"] as? String, "2.0")
        checkEqual(object["id"] as? Int, 42)
        checkEqual(object["method"] as? String, "context.get")
        checkEqual((object["params"] as? [String: String])?["repoPath"], "/test/with\nnewline")
    }

    func testDecodesEngineBriefAndRejectsWrongID() throws {
        let wire = Data(
            #"{"jsonrpc":"2.0","id":2,"result":{"state":"ready","brief":{"status_line":"Ready","next_prompts":["Continue"],"compact_brief":"Scope"}}}"#
                .utf8)
        let result = try RPCCodec.decode(ContextResult.self, data: wire, id: 2)
        checkEqual(result.brief, Brief(statusLine: "Ready", nextPrompts: ["Continue"], compactBrief: "Scope"))
        checkThrows(try RPCCodec.decode(ContextResult.self, data: wire, id: 3))
    }

    func testDecodesErrorEnvelope() {
        let wire = Data(#"{"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"Method not found"}}"#.utf8)
        checkThrows(try RPCCodec.decode(ContextResult.self, data: wire, id: 3)) {
            checkEqual($0 as? RPCFault, RPCFault(code: -32601, message: "Method not found"))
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
        let searchObject = try unwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(search)) as? [String: Any])
        let feedbackObject = try unwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(feedback)) as? [String: Any])
        checkEqual(searchObject["method"] as? String, "library.search")
        checkEqual(searchObject["params"] as? [String: String], ["repoPath": "/repo", "query": "fix", "trigger": "/"])
        checkEqual(feedbackObject["method"] as? String, "feedback.record")
        checkEqual(
            feedbackObject["params"] as? [String: String],
            [
                "repoPath": "/repo", "source": "template", "id": "fix.md", "event": "edited",
                "text": "Revised draft", "eventId": "unique-event",
            ])
    }

    func testFramerHandlesFragmentedAndBatchedResponses() throws {
        var framer = RPCFramer()
        framer.append(Data("one".utf8))
        checkNil(try framer.next())
        framer.append(Data("\ntwo\npartial".utf8))
        checkEqual(try framer.next(), Data("one".utf8))
        checkEqual(try framer.next(), Data("two".utf8))
        checkNil(try framer.next())
        framer.append(Data(repeating: 65, count: RPCFramer.maxLine + 1))
        checkThrows(try framer.next())
    }
}

extension RPCChecks {
    func testContextParamsCarrySessionFieldsAndStayBackwardCompatible() throws {
        let request = RPCRequest(
            id: 7, method: "context.refresh",
            params: .init(
                repoPath: "/repo", sessionKey: "com.deepseek.dsh|Fix parser", sessionTitle: "Fix parser",
                appBundle: "com.deepseek.dsh", viewportText: "assistant: next I will run the tests",
                force: true))
        let object = try unwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(request)) as? [String: Any])
        let params = try unwrap(object["params"] as? [String: Any])
        checkEqual(params["repoPath"] as? String, "/repo")
        checkEqual(params["sessionKey"] as? String, "com.deepseek.dsh|Fix parser")
        checkEqual(params["sessionTitle"] as? String, "Fix parser")
        checkEqual(params["appBundle"] as? String, "com.deepseek.dsh")
        checkEqual(params["viewportText"] as? String, "assistant: next I will run the tests")
        checkEqual(params["force"] as? Bool, true)

        let legacy = RPCRequest(id: 8, method: "context.get", params: .init(repoPath: "/repo"))
        let legacyObject = try unwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(legacy)) as? [String: Any])
        let legacyParams = try unwrap(legacyObject["params"] as? [String: Any])
        checkEqual(Set(legacyParams.keys), ["repoPath"])
        checkNil(legacyParams["sessionKey"])
        checkNil(legacyParams["force"])

        let unwatch = RPCRequest(
            id: 9, method: "context.unwatch", params: .init(repoPath: "/repo", sessionKey: "com.openai.codex|Task"))
        let unwatchObject = try unwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(unwatch)) as? [String: Any])
        checkEqual(unwatchObject["method"] as? String, "context.unwatch")
        checkEqual((unwatchObject["params"] as? [String: Any])?["sessionKey"] as? String, "com.openai.codex|Task")
        let suggest = RPCRequest(
            id: 10, method: "complete.suggest",
            params: .init(repoPath: "/repo", prefix: "Run", sessionKey: "com.openai.codex|Task"))
        let suggestObject = try unwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(suggest)) as? [String: Any])
        let suggestParams = try unwrap(suggestObject["params"] as? [String: Any])
        checkEqual(suggestParams["prefix"] as? String, "Run")
        checkEqual(suggestParams["sessionKey"] as? String, "com.openai.codex|Task")
    }

    func testForcedParamsAddForceWithoutDroppingFields() throws {
        let base = RPCRequest.Params(
            repoPath: "/repo", sessionKey: "com.openai.codex|Task", sessionTitle: "Task",
            appBundle: "com.openai.codex", viewportText: "tail")
        let object = try unwrap(
            JSONSerialization.jsonObject(
                with: RPCCodec.encode(RPCRequest(id: 11, method: "context.refresh", params: base.forced())))
                as? [String: Any])
        let params = try unwrap(object["params"] as? [String: Any])
        checkEqual(params["force"] as? Bool, true)
        checkEqual(params["sessionKey"] as? String, "com.openai.codex|Task")
        checkEqual(params["viewportText"] as? String, "tail")
        checkEqual(params["repoPath"] as? String, "/repo")
    }

    func testDraftTextEncodingPreservesNewlinesAndBoundsUTF16Length() throws {
        let prefix = "中文\n"
        let payload = prefix + String(repeating: "🙂", count: 2100)
        let params = RPCRequest.Params(repoPath: "/repo", viewportText: "last answer", draftText: payload)
        let request = RPCRequest(id: 16, method: "context.watch", params: params.forced())
        let bytes = try RPCCodec.encode(request)
        let object = try unwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        let encoded = try unwrap(object["params"] as? [String: Any])
        let draft = try unwrap(encoded["draftText"] as? String)
        checkEqual(bytes.filter { $0 == 10 }.count, 1)
        checkEqual(draft, prefix + String(repeating: "🙂", count: 1998))
        checkEqual(draft.utf16.count, 3999)
        checkEqual(encoded["viewportText"] as? String, "last answer")
        checkEqual(encoded["force"] as? Bool, true)

        let clear = RPCRequest(id: 17, method: "context.refresh", params: .init(repoPath: "/repo", draftText: ""))
        let clearObject = try unwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(clear)) as? [String: Any])
        checkEqual((clearObject["params"] as? [String: Any])?["draftText"] as? String, "")
    }

    func testDecodesBriefFreshnessAndSessionKey() throws {
        let wire = Data(
            #"{"jsonrpc":"2.0","id":12,"result":{"state":"ready","brief":{"status_line":"Ready","next_prompts":["Continue (run tests)"],"compact_brief":"Scope","updated_at":1700000000000,"session_key":"com.openai.codex|Fix parser"}}}"#
                .utf8)
        let result = try RPCCodec.decode(ContextResult.self, data: wire, id: 12)
        checkEqual(
            result.brief,
            Brief(
                statusLine: "Ready", nextPrompts: ["Continue (run tests)"], compactBrief: "Scope",
                updatedAt: 1_700_000_000_000, sessionKey: "com.openai.codex|Fix parser"))

        let legacy = Data(
            #"{"jsonrpc":"2.0","id":13,"result":{"state":"ready","brief":{"status_line":"Ready","next_prompts":[],"compact_brief":"Scope"}}}"#
                .utf8)
        let old = try RPCCodec.decode(ContextResult.self, data: legacy, id: 13)
        checkEqual(old.brief, Brief(statusLine: "Ready", nextPrompts: [], compactBrief: "Scope"))

        let text = Data(
            #"{"jsonrpc":"2.0","id":14,"result":{"state":"ready","brief":{"status_line":"R","next_prompts":[],"compact_brief":"S","updated_at":"1700000000000"}}}"#
                .utf8)
        checkEqual(
            try RPCCodec.decode(ContextResult.self, data: text, id: 14).brief,
            Brief(statusLine: "R", nextPrompts: [], compactBrief: "S", updatedAt: 1_700_000_000_000))
    }
}
