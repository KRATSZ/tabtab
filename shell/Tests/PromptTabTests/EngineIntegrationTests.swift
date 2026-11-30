import AppKit
import Darwin
import Foundation
import XCTest

@testable import PromptTab

final class EngineIntegrationTests: XCTestCase {
    private final class Fixture {
        enum Engine { case live, gated, unresponsive }

        let root: URL
        let repo: URL
        let support: URL
        let entry: URL
        let mock: Process
        let client: EngineClient
        let baseURL: String

        init(engineKind: Engine = .live) async throws {
            guard let bun = ProcessInfo.processInfo.environment["PROMPT_TAB_TEST_BUN"] else {
                throw XCTSkip("Use make test to provide the Bun executable for process integration tests")
            }
            let engine = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
                .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("engine")
            let root = URL(fileURLWithPath: try XCTUnwrap(mkdtempPath()), isDirectory: true)
            let repo = root.appendingPathComponent("repo", isDirectory: true)
            let support = root.appendingPathComponent("Library/Application Support/PromptTab", isDirectory: true)
            let engineEntry = engine.appendingPathComponent("src/index.ts")
            let entry = engineKind == .live ? engineEntry : root.appendingPathComponent("fixture-engine.ts")
            let readiness = root.appendingPathComponent("mock-url")
            let mock = Process()
            do {
                let templates = support.appendingPathComponent("templates", isDirectory: true)
                try FileManager.default.createDirectory(at: templates, withIntermediateDirectories: true)
                try FileManager.default.createDirectory(at: repo, withIntermediateDirectories: true)
                for name in ["Alpha", "Beta"] {
                    try "Fixture draft \(name)".write(
                        to: templates.appendingPathComponent(name + ".md"),
                        atomically: true, encoding: .utf8)
                }
                func literal(_ url: URL) throws -> String {
                    String(decoding: try JSONEncoder().encode(url.path), as: UTF8.self)
                }
                switch engineKind {
                case .live: break
                case .gated:
                    let gate = root.appendingPathComponent("engine-gate")
                    try """
                        while (!(await Bun.file(\(literal(gate))).exists())) await Bun.sleep(10);
                        await import(\(literal(engineEntry)));
                        """.write(to: entry, atomically: true, encoding: .utf8)
                case .unresponsive:
                    try """
                        import { chmodSync, existsSync, writeFileSync } from "node:fs";
                        import { createServer } from "node:net";
                        const path = \(literal(support.appendingPathComponent("engine.sock")));
                        process.on("SIGTERM", () => writeFileSync(\(literal(root.appendingPathComponent("term"))), ""));
                        createServer(socket => {
                          socket.on("data", data => {
                            if (existsSync(\(literal(root.appendingPathComponent("stall"))))) {
                              writeFileSync(\(literal(root.appendingPathComponent("stalled"))), "");
                              return;
                            }
                            const { id } = JSON.parse(data.toString());
                            socket.write(JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } }) + "\\n");
                          });
                        }).listen(path, () => chmodSync(path, 0o600));
                        """.write(to: entry, atomically: true, encoding: .utf8)
                }
                mock.executableURL = URL(fileURLWithPath: bun)
                mock.arguments = [
                    "--no-env-file", engine.appendingPathComponent("test/mock-server.ts").path, readiness.path,
                ]
                try mock.run()
                let baseURL = try await waitFor {
                    guard let url = try? String(contentsOf: readiness, encoding: .utf8),
                        URL(string: url)?.port != nil
                    else { return nil as String? }
                    return url
                }
                var environment = ProcessInfo.processInfo.environment
                environment["HOME"] = root.path
                environment["BASE_URL"] = baseURL
                environment["API_KEY"] = "fixture-swift-key"
                environment["MODEL"] = "fixture-brief"
                environment["COMPLETION_MODEL"] = "fixture-continuation"
                self.root = root
                self.repo = repo
                self.support = support
                self.entry = entry
                self.mock = mock
                self.baseURL = baseURL
                client = EngineClient(
                    config: ShellConfig(bunPath: bun, engineEntry: entry.path),
                    support: support, environment: environment)
            } catch {
                EngineIntegrationTests.stopMock(mock)
                try? FileManager.default.removeItem(at: root)
                throw error
            }
        }

        func cleanUp() {
            client.stop()
            EngineIntegrationTests.stopMock(mock)
            try? FileManager.default.removeItem(at: root)
        }

        func enginePIDs() -> [pid_t] {
            let task = Process()
            let output = Pipe()
            task.executableURL = URL(fileURLWithPath: "/bin/ps")
            task.arguments = ["-ax", "-o", "pid=,ppid=,command="]
            task.standardOutput = output
            guard (try? task.run()) != nil else { return [] }
            let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            task.waitUntilExit()
            return text.split(separator: "\n").compactMap { row in
                let columns = row.split(maxSplits: 2, whereSeparator: \.isWhitespace)
                guard columns.count == 3, pid_t(columns[1]) == getpid(), columns[2].contains(entry.path) else {
                    return nil
                }
                return pid_t(columns[0])
            }
        }

        func rpc<T: Decodable>(_ method: String, repo: String? = nil, as type: T.Type) async throws -> T {
            try await withCheckedThrowingContinuation { reply in
                client.request(method, repo: repo, as: type) { reply.resume(with: $0) }
            }
        }

        func start() async throws {
            _ = try await waitFor { (try? await self.rpc("health", as: HealthResult.self))?.ok == true ? true : nil }
        }

        func search() async -> [LibraryPrompt] {
            await withCheckedContinuation { continuation in
                _ = client.search(LibraryQuery("/", startsAtBoundary: true)!, repo: repo.path) {
                    continuation.resume(returning: $0)
                }
            }
        }

        struct Observations: Decodable {
            let count: Int
            let cancellations: Int
        }

        func observations() async throws -> Observations {
            let url = try XCTUnwrap(
                URL(string: baseURL)?.deletingLastPathComponent().appendingPathComponent("observations"))
            let (data, _) = try await URLSession.shared.data(from: url)
            return try JSONDecoder().decode(Observations.self, from: data)
        }
    }

    private static func stopMock(_ mock: Process) {
        guard mock.isRunning else { return }
        let pid = mock.processIdentifier
        mock.terminate()

        func hasExited() -> Bool { kill(pid, 0) == -1 && errno == ESRCH }
        func waitForExit() -> Bool {
            let deadline = ContinuousClock.now + .seconds(1)
            while !hasExited(), ContinuousClock.now < deadline {
                Thread.sleep(forTimeInterval: 0.01)
            }
            return hasExited()
        }
        // Foundation can miss the subprocess exit notification on an XCTest worker thread.
        if !waitForExit() {
            _ = kill(pid, SIGKILL)
            XCTAssertTrue(waitForExit(), "Local HTTP mock did not exit")
        }
    }

    func testSettingsConnectionWithLocalHTTPMock() async throws {
        let fixture = try await Fixture()
        defer { fixture.cleanUp() }
        var fields = ServiceFields(base: fixture.baseURL, brief: "test-brief", continuation: "test-continuation")
        let empty = await ServiceConnection.test(fields, key: "")
        XCTAssertEqual(empty, .failed("Enter an API key to test the connection.", nil))
        let before = try await fixture.observations()
        XCTAssertEqual(before.count, 0)
        let success = await ServiceConnection.test(fields, key: "test-connection")
        guard case .success(let duration) = success else { return XCTFail("Expected both models to connect") }
        XCTAssertGreaterThanOrEqual(duration, 0)
        let after = try await fixture.observations()
        XCTAssertEqual(after.count, 2)

        let denied = await ServiceConnection.test(fields, key: "test-denied")
        guard case .failed(let message, .some) = denied else { return XCTFail("Expected a timed key error") }
        XCTAssertEqual(message, "The AI service rejected the key. Check your API key in Settings → AI Service.")
        let quota = await ServiceConnection.test(fields, key: "test-quota")
        XCTAssertEqual(quota.message, "The AI service is limiting requests. Check your quota or try again shortly.")

        fields.continuation = "missing-model"
        let wrongModel = await ServiceConnection.test(fields, key: "test-connection")
        XCTAssertEqual(wrongModel.message, "The service rejected the continuation model. Check that it supports streaming.")
        fields.base += "/chat/completions"
        let invalid = await ServiceConnection.test(fields, key: "test-connection")
        XCTAssertEqual(invalid, .failed(SettingsFailure.invalidAddress.message, nil))
    }

    func testHealthDistinguishesEngineStartupFromFailure() async throws {
        let fixture = try await Fixture(engineKind: .gated)
        defer { fixture.cleanUp() }
        do {
            _ = try await fixture.rpc("health", as: HealthResult.self)
            XCTFail("Health succeeded before the test engine was allowed to start")
        } catch {
            XCTAssertEqual(error.localizedDescription, "Engine starting…")
        }
        try Data().write(to: fixture.root.appendingPathComponent("engine-gate"))
        try await fixture.start()
    }

    func testStopCancelsPendingRestart() async throws {
        let fixture = try await Fixture()
        defer { fixture.cleanUp() }
        try await fixture.start()
        let pid = try XCTUnwrap(fixture.enginePIDs().first)
        XCTAssertEqual(kill(pid, SIGKILL), 0)
        _ = try await waitFor { kill(pid, 0) == -1 && errno == ESRCH ? true : nil }
        fixture.client.stop()
        try await Task.sleep(nanoseconds: 600_000_000)
        XCTAssertTrue(fixture.enginePIDs().isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fixture.support.appendingPathComponent("engine.sock").path))
        do {
            _ = try await fixture.rpc("health", as: HealthResult.self)
            XCTFail("RPC restarted the engine after shutdown")
        } catch {
            XCTAssertEqual(error as? RPCProblem, .unavailable)
        }
        XCTAssertTrue(fixture.enginePIDs().isEmpty)
    }

    @MainActor
    func testMenuQuitKeepsMainRunLoopResponsiveAndForcesStalledEngineToExit() async throws {
        let fixture = try await Fixture(engineKind: .unresponsive)
        defer { fixture.cleanUp() }
        try await fixture.start()
        let pid = try XCTUnwrap(fixture.enginePIDs().first)
        let app = NSApplication.shared
        let mainResponded = expectation(description: "main queue stays responsive")
        let terminated = expectation(description: "termination reply")
        var start = ContinuousClock.now
        var replied = false
        let controller = AppController(config: ShellConfig(), engine: fixture.client, text: AppText(language: "en")) { controller in
            start = .now
            XCTAssertTrue(controller.beginTermination {
                let elapsed = start.duration(to: .now)
                XCTAssertLessThan(elapsed, .seconds(2))
                print("Menu Quit through app shutdown = \(elapsed)")
                replied = true
                terminated.fulfill()
            })
            XCTAssertFalse(controller.beginTermination { XCTFail("Duplicate termination reply") })
            DispatchQueue.main.async {
                XCTAssertFalse(replied)
                XCTAssertLessThan(start.duration(to: .now), .milliseconds(400))
                mainResponded.fulfill()
            }
        }
        let menu = NSMenu()
        controller.menuNeedsUpdate(menu)
        let quit = try XCTUnwrap(menu.item(withTitle: "Quit Prompt Tab"))

        try Data().write(to: fixture.root.appendingPathComponent("stall"))
        let rpcCancelled = expectation(description: "socket exchange cancelled")
        fixture.client.request("health", as: HealthResult.self) { result in
            switch result {
            case .failure(let error): XCTAssertEqual(error as? RPCProblem, .unavailable)
            case .success: XCTFail("The stalled exchange returned a response")
            }
            rpcCancelled.fulfill()
        }
        _ = try await waitFor {
            FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent("stalled").path) ? true : nil
        }

        XCTAssertTrue(app.sendAction(try XCTUnwrap(quit.action), to: quit.target, from: quit))
        await fulfillment(of: [mainResponded, rpcCancelled, terminated], timeout: 2)
        XCTAssertTrue(FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent("term").path))
        XCTAssertEqual(kill(pid, 0), -1)
        XCTAssertEqual(errno, ESRCH)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fixture.support.appendingPathComponent("engine.sock").path))
        try await Task.sleep(nanoseconds: 600_000_000)
        XCTAssertTrue(fixture.enginePIDs().isEmpty)
    }

    func testHealthContextContinuationLibraryFeedbackAndCachedLatency() async throws {
        let fixture = try await Fixture()
        defer { fixture.cleanUp() }
        try await fixture.start()
        let pending = try await fixture.rpc("context.get", repo: fixture.repo.path, as: ContextResult.self)
        XCTAssertEqual(pending.state, "pending")
        let brief = try await waitFor {
            try await fixture.rpc("context.get", repo: fixture.repo.path, as: ContextResult.self).brief
        }
        XCTAssertEqual(brief.statusLine, "Mock brief ready")
        let suffix: String = await withCheckedContinuation { continuation in
            _ = fixture.client.suggest(prefix: "Run checks", repo: fixture.repo.path) {
                continuation.resume(returning: $0)
            }
        }
        XCTAssertEqual(suffix, " then verify ✅")
        let entries = await fixture.search()
        XCTAssertEqual(entries.map(\.name), ["Alpha", "Beta"])
        let beta = try XCTUnwrap(entries.last)
        fixture.client.record(beta, event: .adopted, repo: fixture.repo.path, text: beta.text)
        _ = try await fixture.rpc("health", as: HealthResult.self)
        let ranked = await fixture.search()
        XCTAssertEqual(ranked.map(\.name), ["Beta", "Alpha"])

        let clock = ContinuousClock()
        var measurements: [Duration] = []
        for _ in 0..<200 {
            let start = clock.now
            let result = try await fixture.rpc("context.get", repo: fixture.repo.path, as: ContextResult.self)
            measurements.append(start.duration(to: clock.now))
            XCTAssertEqual(result.brief, brief)
        }
        let p95 = measurements.sorted()[189]
        print("Cached context.get over Swift UDS p95 = \(p95)")
        XCTAssertLessThan(p95, .milliseconds(5))
    }

    func testEngineAutomaticallyRestartsAfterSIGKILLWithoutAnRPCRequest() async throws {
        let fixture = try await Fixture()
        defer { fixture.cleanUp() }
        try await fixture.start()
        let oldPID = try XCTUnwrap(fixture.enginePIDs().first)
        let interrupted = ContinuousClock.now
        XCTAssertEqual(kill(oldPID, SIGKILL), 0)
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o644],
            ofItemAtPath: fixture.support.appendingPathComponent("engine.sock").path)
        let replacement = try await waitFor {
            fixture.enginePIDs().first {
                $0 != oldPID
                    && FileManager.default.fileExists(
                        atPath: fixture.support.appendingPathComponent("engine.sock").path)
            }
        }
        XCTAssertNotEqual(replacement, oldPID)
        XCTAssertGreaterThanOrEqual(interrupted.duration(to: .now), .milliseconds(200))
        try await fixture.start()
        let interruptedAgain = ContinuousClock.now
        XCTAssertEqual(kill(replacement, SIGKILL), 0)
        _ = try await waitFor { fixture.enginePIDs().first { $0 != replacement } }
        XCTAssertGreaterThanOrEqual(interruptedAgain.duration(to: .now), .milliseconds(450))
        try await fixture.start()
    }

    func testIncompleteSwiftResponseHasATotalDeadline() async throws {
        guard let bun = ProcessInfo.processInfo.environment["PROMPT_TAB_TEST_BUN"] else {
            throw XCTSkip("Use make test to provide Bun")
        }
        let root = URL(fileURLWithPath: try XCTUnwrap(mkdtempPath()), isDirectory: true)
        let socket = root.appendingPathComponent("drip.sock").path
        let ready = root.appendingPathComponent("ready").path
        let mock = Process()
        mock.executableURL = URL(fileURLWithPath: bun)
        mock.arguments = [
            "--no-env-file", "-e",
            """
            import { chmodSync, writeFileSync } from "node:fs";
            const [path, ready] = process.argv.slice(1);
            Bun.listen({ unix: path, socket: {
              data(socket) {
                const interval = setInterval(() => socket.write(" "), 150);
                const finish = setTimeout(() => { clearInterval(interval); socket.end("\\n"); }, 2300);
                socket.data = { interval, finish };
              },
              close(socket) {
                clearInterval(socket.data?.interval);
                clearTimeout(socket.data?.finish);
              },
            } });
            chmodSync(path, 0o600);
            writeFileSync(ready, "");
            """, socket, ready,
        ]
        defer {
            Self.stopMock(mock)
            try? FileManager.default.removeItem(at: root)
        }
        try mock.run()
        _ = try await waitFor { FileManager.default.fileExists(atPath: ready) ? true : nil }

        let connection = UnixConnection(path: socket)
        let start = ContinuousClock.now
        XCTAssertThrowsError(try connection.exchange(Data("health\n".utf8))) {
            XCTAssertEqual($0 as? RPCProblem, .unavailable)
        }
        XCTAssertLessThan(start.duration(to: .now), .milliseconds(1_600))
    }

    func testCancellingSwiftSocketAbortsARealProviderStream() async throws {
        let fixture = try await Fixture()
        defer { fixture.cleanUp() }
        try await fixture.start()
        let response = expectation(description: "cancelled continuation")
        let cancel = fixture.client.suggest(prefix: "fixture-slow", repo: fixture.repo.path) { suffix in
            XCTAssertEqual(suffix, "")
            response.fulfill()
        }
        defer { cancel() }
        _ = try await waitFor { try await fixture.observations().count == 1 ? true : nil }
        cancel()
        await fulfillment(of: [response], timeout: 1)
        _ = try await waitFor { try await fixture.observations().cancellations == 1 ? true : nil }
    }
}

private func waitFor<T>(_ condition: () async throws -> T?) async throws -> T {
    let deadline = ContinuousClock.now + .seconds(5)
    repeat {
        if let value = try await condition() { return value }
        try await Task.sleep(nanoseconds: 25_000_000)
    } while ContinuousClock.now < deadline
    throw POSIXError(.ETIMEDOUT)
}

private func mkdtempPath() -> String? {
    // sockaddr_un limits paths to 103 bytes on macOS.
    var template = Array("/tmp/pt.XXXXXX".utf8CString)
    return template.withUnsafeMutableBufferPointer { buffer in
        mkdtemp(buffer.baseAddress!).map { String(cString: $0) }
    }
}
