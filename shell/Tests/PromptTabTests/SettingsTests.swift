import AppKit
#if !SELF_CHECK
import XCTest
#endif

@testable import PromptTab

final class SettingsTests: XCTestCase {
    // These fixtures access the fake directly only before starting or after
    // draining the model's work. The migration tests use it synchronously.
    private final class Keychain: ServiceKeychain, @unchecked Sendable {
        var values: [String: String] = [:]
        var beforeWrite: () -> Void = {}
        var failWrite = false

        func read(account: String) throws -> String? { values[account] }

        func write(_ key: String?, account: String) throws {
            beforeWrite()
            if failWrite { throw SettingsFailure.keychain }
            values[account] = key
        }
    }

    private func withStore(_ test: (SettingsStore, Keychain) throws -> Void) throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let suite = "PromptTabTests." + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: root)
        }
        let keychain = Keychain()
        let store = SettingsStore(file: root.appendingPathComponent("config.json"), defaults: defaults, keychain: keychain)
        try test(store, keychain)
    }

    @MainActor
    private func waitForKeychain(_ model: SettingsModel) {
        let deadline = Date().addingTimeInterval(2)
        while (model.keyReadStatus == .waiting || model.savingKey), Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.005))
        }
        XCTAssertNotEqual(model.keyReadStatus, .waiting)
        XCTAssertFalse(model.savingKey)
    }

    @MainActor
    func testSettingsPersistAndKeepExistingConfigFields() throws {
        try withStore { store, _ in
            try store.change { $0["unrelated"] = 42 }
            let model = SettingsModel(store: store)
            model.choosePreset(.deepSeek)
            model.setField(\.model, to: "my-card-model")
            waitForKeychain(model)
            let saved = try store.document()
            XCTAssertEqual(saved["unrelated"] as? Int, 42)
            XCTAssertEqual(saved["MODEL"] as? String, "my-card-model")
            XCTAssertEqual(Set(saved.keys), ["unrelated", "BASE_URL", "MODEL", "servicePreset"])
            XCTAssertEqual(SettingsModel(store: store, loadKeyOnInit: false).fields, model.fields)
            model.updatePermissions(.init(accessibility: true, inputMonitoring: false))
            XCTAssertTrue(model.restartNeeded)
        }
    }

    func testKeyMigrationCreatesRedactedBackupBeforeWritingAndIsIdempotent() throws {
        try withStore { store, keychain in
            try Data(#"{"API_KEY":"fixture-legacy","BASE_URL":"https://example.test/v1","MODEL":"keep","unknown":true}"#.utf8)
                .write(to: store.file)
            let backup = store.file.deletingLastPathComponent().appendingPathComponent("config.before-keychain.json")
            let account = try XCTUnwrap(ServiceFields(base: "https://example.test/v1").account)
            keychain.values[account] = "fixture-previous-key"
            keychain.beforeWrite = {
                XCTAssertTrue(FileManager.default.fileExists(atPath: backup.path))
                XCTAssertEqual((try? store.document())?["API_KEY"] as? String, "fixture-legacy")
            }
            XCTAssertEqual(store.migrateCredential().state, .completed)
            XCTAssertEqual(keychain.values.values.first, "fixture-legacy")
            XCTAssertNil(try store.document()["API_KEY"])
            let copied = try String(contentsOf: backup, encoding: .utf8)
            XCTAssertFalse(copied.contains("fixture-legacy"))
            XCTAssertTrue(copied.contains("unknown"))
            XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: backup.path)[.posixPermissions] as? Int, 0o600)
            keychain.beforeWrite = { XCTFail("The key should only be migrated once") }
            XCTAssertEqual(store.migrateCredential().state, .completed)
        }
    }

    func testMigrationFailurePreservesTheOriginalAndRetries() throws {
        try withStore { store, keychain in
            let original = Data(#"{"API_KEY":"fixture-legacy","custom":["/demo"]}"#.utf8)
            try original.write(to: store.file)
            keychain.failWrite = true
            XCTAssertEqual(store.migrateCredential().state, .failed)
            XCTAssertEqual(try Data(contentsOf: store.file), original)
            XCTAssertThrowsError(try store.change { $0["MODEL"] = "retry-later" })
            keychain.failWrite = false
            XCTAssertEqual(store.migrateCredential().state, .completed)
            XCTAssertNil(try store.document()["API_KEY"])
            XCTAssertEqual(try store.document()["custom"] as? [String], ["/demo"])
        }
    }

    @MainActor
    func testProviderPresetsSelectOneModelAndSeparateKeys() throws {
        try withStore { store, _ in
            let model = SettingsModel(store: store)
            XCTAssertEqual(model.fields, ServicePreset.openAI.fields)
            let presets: [(ServicePreset, String, String)] = [
                (.deepSeek, "https://api.deepseek.com", "deepseek-flash"),
                (.openAI, "https://api.openai.com/v1", "gpt-4o-mini"),
                (.openRouter, "https://openrouter.ai/api/v1", "openai/gpt-4o-mini"),
            ]
            for (preset, base, name) in presets {
                model.choosePreset(preset)
                XCTAssertEqual(model.fields, ServiceFields(base: base, model: name))
                XCTAssertFalse(model.hasKey)
                model.setKey("key-" + preset.rawValue)
                waitForKeychain(model)
            }
            model.choosePreset(.deepSeek)
            waitForKeychain(model)
            XCTAssertEqual(model.key, "key-deepSeek")
            model.setField(\.model, to: "different-model")
            XCTAssertEqual(model.fields.model, "different-model")
            model.choosePreset(.custom)
            XCTAssertEqual(model.fields, ServiceFields())
            model.setField(\.base, to: "https://custom.example.test/v1")
            XCTAssertFalse(model.hasKey)
            model.setKey("different-key")
            model.setKey("")
            waitForKeychain(model)
            let restored = SettingsModel(store: store)
            waitForKeychain(restored)
            XCTAssertFalse(restored.hasKey)
        }
    }

    func testGuideIsClaimedOnceAcrossStoreInstances() throws {
        try withStore { store, keychain in
            XCTAssertTrue(store.takeFirstGuide())
            XCTAssertFalse(store.takeFirstGuide())
            let newStore = SettingsStore(file: store.file, defaults: store.defaults, keychain: keychain)
            XCTAssertFalse(newStore.takeFirstGuide())
        }
    }

    func testEveryLocalizedKeyAndFormatExistsInAllThreeLanguages() throws {
        for table in ["Localizable", "InfoPlist"] {
            let translations = try ["en", "zh-Hans", "zh-Hant"].map { try AppText.strings(language: $0, table: table) }
            let keys = translations.reduce(into: Set<String>()) { $0.formUnion($1.keys) }
            XCTAssertFalse(keys.isEmpty)
            for translation in translations {
                XCTAssertEqual(Set(translation.keys), keys)
                for key in keys {
                    let value = try XCTUnwrap(translation[key], "Missing key: \(key)")
                    XCTAssertFalse(value.isEmpty, "Empty localization: \(key)")
                    XCTAssertEqual(value.components(separatedBy: "%@").count, key.components(separatedBy: "%@").count)
                }
            }
        }
    }

    func testPermissionInstructionsAndActionsAreLocalized() throws {
        let keys = [
            "Allow access to identify the active conversation in DeepSeek Harness or Codex.",
            "After turning on permissions, click Restart Now. Input Monitoring usually takes effect after a restart.",
            "If Prompt Tab is missing, use + to add the app you opened. If a switch is on but access is still missing after a restart, an update may have left an old entry. Select Prompt Tab, click −, then add it again and click Restart Now.",
            "Open System Settings",
            "Restart Now",
        ] + PermissionKind.allCases.flatMap { [$0.title, $0.explanation] }
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            let text = AppText(language: language)
            for key in keys {
                let value = try XCTUnwrap(strings[key], "Missing permission text in \(language): \(key)")
                XCTAssertFalse(value.isEmpty)
                XCTAssertEqual(text(key), value)
                if language != "en" { XCTAssertNotEqual(value, key) }
            }
        }
    }
}
