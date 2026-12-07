import Foundation
import PromptTab

@MainActor
struct SettingsKeychainChecks {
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

    private func withStore(
        _ keychain: Keychain, config: String? = nil, _ test: (SettingsStore, URL) throws -> Void
    ) throws {
        let suite = "PromptTab.KeychainChecks." + UUID().uuidString
        let defaults = try unwrap(UserDefaults(suiteName: suite))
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

    private func waitUntil(_ condition: () -> Bool) {
        let deadline = Date().addingTimeInterval(2)
        while !condition(), Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.005)) }
        checkTrue(condition())
    }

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
            checkEqual(gate.entered.wait(timeout: .now() + 2), .success)
            checkEqual(model.key, "")
            checkEqual(model.engineEnvironment["API_KEY"], "")
            checkEqual(model.keyReadStatus, .waiting)
            var restarts = 0
            model.configChanged = { if $0 { restarts += 1 } }
            gate.release.signal()
            waitUntil { model.keyReadStatus == nil }
            checkEqual(model.engineEnvironment["API_KEY"], "fixture-key")
            checkEqual(restarts, 1)

            model.refreshKey()
            waitUntil { model.keyReadStatus == nil }
            checkEqual(keychain.readCount, 2)
            checkEqual(restarts, 1)

            model.refreshKey()
            waitUntil { model.keyReadStatus == .failed }
            checkEqual(model.engineEnvironment["API_KEY"], "")
            checkEqual(restarts, 2)
        }
    }

    func testReadFailureShowsOfflineStatusAndSettingsIssue() throws {
        let keychain = Keychain(read: { _, _ in throw SettingsFailure.keychain })
        try withStore(keychain) { store, _ in
            let model = SettingsModel(store: store, text: AppText(language: "zh-Hans"))
            var restarts = 0
            model.configChanged = { if $0 { restarts += 1 } }
            waitUntil { model.keyReadStatus == .failed }
            let status = try unwrap(model.keyReadStatus)
            checkEqual(AppText(language: "zh-Hans")(status.messageKey),
                "没能读到 AI 服务密钥，先用离线建议。可在设置里重新填写。")
            checkEqual(model.issue, SettingsFailure.keychain.message)
            checkEqual(model.engineEnvironment["API_KEY"], "")
            checkEqual(restarts, 0)

            model.setKey("replacement")
            waitUntil { !model.savingKey }
            checkEqual(model.key, "replacement")
            checkNil(model.keyReadStatus)
            checkNil(model.issue)
            checkEqual(restarts, 1)
        }
    }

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
            checkEqual(first.entered.wait(timeout: .now() + 2), .success)
            var requestedKeys: [String] = []
            model.configChanged = { if $0 { requestedKeys.append(model.key) } }
            // A path change still invalidates the request, even though both URLs use the same account.
            model.setField(\.base, to: "https://api.openai.com/other")
            checkEqual(keychain.readCount, 1)
            first.release.signal()
            waitUntil { keychain.readCount == 2 }
            checkEqual(second.entered.wait(timeout: .now() + 2), .success)
            checkEqual(model.key, "")
            checkEqual(model.keyReadStatus, .waiting)
            checkEqual(requestedKeys, [""])
            second.release.signal()
            waitUntil { model.keyReadStatus == nil }
            checkEqual(model.key, "current-key")
            checkEqual(requestedKeys, ["", "current-key"])
            model.configChanged = { _ in }
        }
    }

    func testEnvironmentKeySkipsReadingAndMigration() throws {
        let keychain = Keychain(read: { _, _ in throw SettingsFailure.keychain })
        try withStore(keychain, config: #"{"API_KEY":"legacy-fixture","BASE_URL":"https://example.test"}"#) { store, file in
            let model = SettingsModel(store: store, environment: ["API_KEY": "environment-fixture"])
            model.refreshKey()
            checkEqual(model.engineEnvironment["API_KEY"], "environment-fixture")
            checkNil(model.keyReadStatus)
            let offlineOverride = SettingsModel(store: store, environment: ["API_KEY": ""])
            checkEqual(offlineOverride.engineEnvironment["API_KEY"], "")
            checkNil(offlineOverride.keyReadStatus)
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            checkEqual(keychain.readCount, 0)
            checkTrue(try String(contentsOf: file, encoding: .utf8).contains("legacy-fixture"))
        }
    }

    func testInvalidAddressSkipsReadingAndMigration() throws {
        let keychain = Keychain(read: { _, _ in throw SettingsFailure.keychain })
        try withStore(keychain, config: #"{"API_KEY":"legacy-fixture","BASE_URL":"invalid"}"#) { store, file in
            let model = SettingsModel(store: store)
            checkNil(model.keyReadStatus)
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            checkEqual(keychain.readCount, 0)
            checkTrue(try String(contentsOf: file, encoding: .utf8).contains("legacy-fixture"))
        }
    }

    func testLegacyMigrationRunsInBackgroundAndUsesTheSameRead() throws {
        let gate = Gate()
        let keychain = Keychain(read: { _, _ in
            try gate.block()
            return "legacy-fixture"
        })
        try withStore(keychain, config: #"{"API_KEY":"legacy-fixture","BASE_URL":"https://example.test","keep":true}"#) { store, file in
            defer { gate.release.signal() }
            let model = SettingsModel(store: store)
            checkEqual(gate.entered.wait(timeout: .now() + 2), .success)
            checkEqual(model.engineEnvironment["API_KEY"], "")
            checkTrue(try String(contentsOf: file, encoding: .utf8).contains("legacy-fixture"))
            let backup = file.deletingLastPathComponent().appendingPathComponent("config.before-keychain.json")
            checkFalse(try String(contentsOf: backup, encoding: .utf8).contains("legacy-fixture"))
            model.setField(\.base, to: "https://example.test/")
            checkEqual(keychain.readCount, 1)
            gate.release.signal()
            waitUntil { model.keyReadStatus == nil }
            checkEqual(model.key, "legacy-fixture")
            checkEqual(keychain.readCount, 1)
            let saved = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any]
            checkNil(saved?["API_KEY"])
            checkEqual(saved?["keep"] as? Bool, true)
            checkEqual(saved?["BASE_URL"] as? String, "https://example.test/")
        }
    }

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
            checkEqual(read.entered.wait(timeout: .now() + 2), .success)
            var restarts = 0
            model.configChanged = { if $0 { restarts += 1 } }
            model.setKey("new-key")
            checkTrue(model.savingKey)
            checkEqual(model.key, "")
            read.release.signal()
            var writeStarted = false
            waitUntil {
                if !writeStarted { writeStarted = write.entered.wait(timeout: .now()) == .success }
                return writeStarted
            }
            checkEqual(model.key, "")
            checkEqual(restarts, 0)
            write.release.signal()
            waitUntil { !model.savingKey }
            checkEqual(model.key, "new-key")
            checkEqual(restarts, 1)
        }
    }

    func testStoppingDropsPendingCredentialWorkWithoutWaiting() throws {
        let gate = Gate()
        let keychain = Keychain(read: { _, _ in
            try gate.block()
            return "late-key"
        })
        try withStore(keychain) { store, _ in
            defer { gate.release.signal() }
            let model = SettingsModel(store: store)
            checkEqual(gate.entered.wait(timeout: .now() + 2), .success)
            var restarts = 0
            model.configChanged = { if $0 { restarts += 1 } }
            model.refreshKey()
            model.stopKeychainWork()
            checkEqual(model.key, "")
            gate.release.signal()
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            checkEqual(keychain.readCount, 1)
            checkEqual(model.key, "")
            checkEqual(restarts, 0)
        }
    }

    func testKeychainStatusCopyExistsInAllThreeLanguages() throws {
        let keys = [KeyReadStatus.waiting.messageKey, KeyReadStatus.failed.messageKey, "Saving API key…"]
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            let text = AppText(language: language)
            for key in keys {
                let value = try unwrap(strings[key])
                checkFalse(value.isEmpty)
                checkEqual(text(key), value)
                checkFalse(value.contains("引擎"))
                if language != "en" { checkFalse(value == key) }
            }
        }
    }
}
