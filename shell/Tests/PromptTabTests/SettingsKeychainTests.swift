import Foundation
#if !SELF_CHECK
import XCTest
#endif

@testable import PromptTab

final class SettingsKeychainTests: XCTestCase {
    private final class Gate {
        let entered = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)

        func block() throws {
            guard !Thread.isMainThread else { throw CocoaError(.userCancelled) }
            entered.signal()
            guard release.wait(timeout: .now() + 5) == .success else { throw CocoaError(.userCancelled) }
        }
    }

    // The read counter is protected by the lock. Test callbacks are immutable.
    private final class Keychain: ServiceKeychain, @unchecked Sendable {
        private let lock = NSLock()
        private var reads = 0
        var readCount: Int { lock.withLock { reads } }
        let readKey: (Int, String) throws -> String?
        let writeKey: (String?, String) throws -> Void

        init(read: @escaping (Int, String) throws -> String?, write: @escaping (String?, String) throws -> Void = { _, _ in }) {
            readKey = read
            writeKey = write
        }

        func read(account: String) throws -> String? {
            let index = lock.withLock {
                reads += 1
                return reads
            }
            return try readKey(index, account)
        }

        func write(_ key: String?, account: String) throws {
            try writeKey(key, account)
        }
    }

    @MainActor
    private func withStore(
        _ keychain: Keychain, config: String? = nil, _ test: (SettingsStore, URL) throws -> Void
    ) throws {
        let suite = "PromptTab.KeychainChecks." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(suite, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: folder)
        }
        let file = folder.appendingPathComponent("config.json")
        if let config { try Data(config.utf8).write(to: file) }
        try test(SettingsStore(file: file, defaults: defaults, keychain: keychain), file)
    }

    @MainActor
    private func waitUntil(_ condition: () -> Bool) {
        let deadline = Date().addingTimeInterval(2)
        while !condition(), Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.005)) }
        XCTAssertTrue(condition())
    }

    @MainActor
    func testBlockedStartupReturnsOfflineAndOnlyChangedKeyRequestsRestart() throws {
        let gate = Gate()
        let keychain = Keychain(read: { index, _ in
            if index == 1 { try gate.block() }
            if index == 3 { throw SettingsFailure.keychain }
            return "fixture-key"
        })
        try withStore(keychain) { store, _ in
            defer { gate.release.signal() }
            let model = SettingsModel(store: store)
            XCTAssertEqual(gate.entered.wait(timeout: .now() + 2), .success)
            XCTAssertEqual(model.key, "")
            XCTAssertEqual(model.engineEnvironment["API_KEY"], "")
            XCTAssertEqual(model.keyReadStatus, .waiting)
            var restarts = 0
            model.configChanged = { if $0 { restarts += 1 } }
            gate.release.signal()
            waitUntil { model.keyReadStatus == nil }
            XCTAssertEqual(model.engineEnvironment["API_KEY"], "fixture-key")
            XCTAssertEqual(restarts, 1)

            model.refreshKey()
            waitUntil { model.keyReadStatus == nil }
            XCTAssertEqual(keychain.readCount, 2)
            XCTAssertEqual(restarts, 1)

            model.refreshKey()
            waitUntil { model.keyReadStatus == .failed }
            XCTAssertEqual(model.engineEnvironment["API_KEY"], "")
            XCTAssertEqual(restarts, 2)
        }
    }

    @MainActor
    func testReadFailureShowsOfflineStatusAndSettingsIssue() throws {
        let keychain = Keychain(read: { _, _ in throw SettingsFailure.keychain })
        try withStore(keychain) { store, _ in
            let model = SettingsModel(store: store, text: AppText(language: "zh-Hans"))
            var restarts = 0
            model.configChanged = { if $0 { restarts += 1 } }
            waitUntil { model.keyReadStatus == .failed }
            let status = try XCTUnwrap(model.keyReadStatus)
            XCTAssertEqual(AppText(language: "zh-Hans")(status.messageKey),
                "无法读取 AI 服务密钥，请在设置里重新填写。")
            XCTAssertEqual(model.issue, SettingsFailure.keychain.message)
            XCTAssertEqual(model.engineEnvironment["API_KEY"], "")
            XCTAssertEqual(restarts, 0)

            model.setKey("replacement")
            waitUntil { !model.savingKey }
            XCTAssertEqual(model.key, "replacement")
            XCTAssertNil(model.keyReadStatus)
            XCTAssertNil(model.issue)
            XCTAssertEqual(restarts, 1)
        }
    }

    @MainActor
    func testAddressChangeDropsBlockedResultAndKeepsReadsSerial() throws {
        let first = Gate()
        let second = Gate()
        let keychain = Keychain(read: { index, _ in
            if index == 1 {
                try first.block()
                return "stale-key"
            }
            try second.block()
            return "current-key"
        })
        try withStore(keychain) { store, _ in
            defer {
                first.release.signal()
                second.release.signal()
            }
            let model = SettingsModel(store: store)
            XCTAssertEqual(first.entered.wait(timeout: .now() + 2), .success)
            var requestedKeys: [String] = []
            model.configChanged = { if $0 { requestedKeys.append(model.key) } }
            // A path change still invalidates the request, even though both URLs use the same account.
            model.setField(\.base, to: "https://api.openai.com/other")
            XCTAssertEqual(keychain.readCount, 1)
            first.release.signal()
            waitUntil { keychain.readCount == 2 }
            XCTAssertEqual(second.entered.wait(timeout: .now() + 2), .success)
            XCTAssertEqual(model.key, "")
            XCTAssertEqual(model.keyReadStatus, .waiting)
            XCTAssertEqual(requestedKeys, [""])
            second.release.signal()
            waitUntil { model.keyReadStatus == nil }
            XCTAssertEqual(model.key, "current-key")
            XCTAssertEqual(requestedKeys, ["", "current-key"])
            model.configChanged = { _ in }
        }
    }

    @MainActor
    func testEnvironmentKeySkipsReadingAndMigration() throws {
        let keychain = Keychain(read: { _, _ in throw SettingsFailure.keychain })
        try withStore(keychain, config: #"{"API_KEY":"legacy-fixture","BASE_URL":"https://example.test"}"#) { store, file in
            let model = SettingsModel(store: store, environment: ["API_KEY": "environment-fixture"])
            model.refreshKey()
            XCTAssertEqual(model.engineEnvironment["API_KEY"], "environment-fixture")
            XCTAssertNil(model.keyReadStatus)
            let offlineOverride = SettingsModel(store: store, environment: ["API_KEY": ""])
            XCTAssertEqual(offlineOverride.engineEnvironment["API_KEY"], "")
            XCTAssertNil(offlineOverride.keyReadStatus)
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            XCTAssertEqual(keychain.readCount, 0)
            XCTAssertTrue(try String(contentsOf: file, encoding: .utf8).contains("legacy-fixture"))
        }
    }

    @MainActor
    func testInvalidAddressSkipsReadingAndMigration() throws {
        let keychain = Keychain(read: { _, _ in throw SettingsFailure.keychain })
        try withStore(keychain, config: #"{"API_KEY":"legacy-fixture","BASE_URL":"invalid"}"#) { store, file in
            let model = SettingsModel(store: store)
            XCTAssertNil(model.keyReadStatus)
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            XCTAssertEqual(keychain.readCount, 0)
            XCTAssertTrue(try String(contentsOf: file, encoding: .utf8).contains("legacy-fixture"))
        }
    }

    @MainActor
    func testLegacyMigrationRunsInBackgroundAndUsesTheSameRead() throws {
        let gate = Gate()
        let keychain = Keychain(read: { _, _ in
            try gate.block()
            return "legacy-fixture"
        })
        try withStore(keychain, config: #"{"API_KEY":"legacy-fixture","BASE_URL":"https://example.test","keep":true}"#) { store, file in
            defer { gate.release.signal() }
            let model = SettingsModel(store: store)
            XCTAssertEqual(gate.entered.wait(timeout: .now() + 2), .success)
            XCTAssertEqual(model.engineEnvironment["API_KEY"], "")
            XCTAssertTrue(try String(contentsOf: file, encoding: .utf8).contains("legacy-fixture"))
            let backup = file.deletingLastPathComponent().appendingPathComponent("config.before-keychain.json")
            XCTAssertFalse(try String(contentsOf: backup, encoding: .utf8).contains("legacy-fixture"))
            model.setField(\.base, to: "https://example.test/")
            XCTAssertEqual(keychain.readCount, 1)
            gate.release.signal()
            waitUntil { model.keyReadStatus == nil }
            XCTAssertEqual(model.key, "legacy-fixture")
            XCTAssertEqual(keychain.readCount, 1)
            let saved = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any]
            XCTAssertNil(saved?["API_KEY"])
            XCTAssertEqual(saved?["keep"] as? Bool, true)
            XCTAssertEqual(saved?["BASE_URL"] as? String, "https://example.test/")
        }
    }

    @MainActor
    func testKeySaveReturnsWhileBlockedAndCanReplacePendingRead() throws {
        let read = Gate()
        let write = Gate()
        let keychain = Keychain(read: { _, _ in
            try read.block()
            return "old-key"
        }, write: { _, _ in try write.block() })
        try withStore(keychain) { store, _ in
            defer {
                read.release.signal()
                write.release.signal()
            }
            let model = SettingsModel(store: store)
            XCTAssertEqual(read.entered.wait(timeout: .now() + 2), .success)
            var restarts = 0
            model.configChanged = { if $0 { restarts += 1 } }
            model.setKey("new-key")
            XCTAssertTrue(model.savingKey)
            XCTAssertEqual(model.key, "")
            read.release.signal()
            var writeStarted = false
            waitUntil {
                if !writeStarted { writeStarted = write.entered.wait(timeout: .now()) == .success }
                return writeStarted
            }
            XCTAssertEqual(model.key, "")
            XCTAssertEqual(restarts, 0)
            write.release.signal()
            waitUntil { !model.savingKey }
            XCTAssertEqual(model.key, "new-key")
            XCTAssertEqual(restarts, 1)
        }
    }

    @MainActor
    func testStoppingDropsPendingCredentialWorkWithoutWaiting() throws {
        let gate = Gate()
        let keychain = Keychain(read: { _, _ in
            try gate.block()
            return "late-key"
        })
        try withStore(keychain) { store, _ in
            defer { gate.release.signal() }
            let model = SettingsModel(store: store)
            XCTAssertEqual(gate.entered.wait(timeout: .now() + 2), .success)
            var restarts = 0
            model.configChanged = { if $0 { restarts += 1 } }
            model.refreshKey()
            model.stopKeychainWork()
            XCTAssertEqual(model.key, "")
            gate.release.signal()
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            XCTAssertEqual(keychain.readCount, 1)
            XCTAssertEqual(model.key, "")
            XCTAssertEqual(restarts, 0)
        }
    }

    @MainActor
    func testKeychainStatusCopyExistsInAllThreeLanguages() throws {
        let keys = [KeyReadStatus.waiting.messageKey, KeyReadStatus.failed.messageKey, "Saving API key…"]
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            let text = AppText(language: language)
            for key in keys {
                let value = try XCTUnwrap(strings[key])
                XCTAssertFalse(value.isEmpty)
                XCTAssertEqual(text(key), value)
                XCTAssertFalse(value.contains("引擎"))
                if language != "en" { XCTAssertFalse(value == key) }
            }
        }
    }
}
