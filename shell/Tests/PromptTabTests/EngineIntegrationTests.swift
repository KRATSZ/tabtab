import Darwin
import Foundation
import XCTest

@testable import PromptTab

final class EngineIntegrationTests: XCTestCase {
    private final class Fixture {
        let root: URL
        let repo: URL
        let support: URL
        let entry: URL
        let mock: Process
        let client: EngineClient
        let baseURL: String

        init() async throws {
            guard let bun = ProcessInfo.processInfo.environment["PROMPT_TAB_TEST_BUN"] else {
                throw XCTSkip("Use make test to provide the Bun executable for process integration tests")
            }
            let engine = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
                .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("engine")
            let root = URL(fileURLWithPath: try XCTUnwrap(mkdtempPath()), isDirectory: true)
            let repo = root.appendingPathComponent("repo", isDirectory: true)
            let support = root.appendingPathComponent("Library/Application Support/PromptTab", isDirectory: true)
            let entry = engine.appendingPathComponent("src/index.ts")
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
                if mock.isRunning {
                    mock.terminate()
                    mock.waitUntilExit()
                }
                try? FileManager.default.removeItem(at: root)
                throw error
            }
        }

        func cleanUp() {
            client.stop()
            if mock.isRunning {
                mock.terminate()
                mock.waitUntilExit()
            }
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
            if mock.isRunning {
                mock.terminate()
                mock.waitUntilExit()
            }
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
