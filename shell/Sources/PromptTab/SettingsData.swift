import CryptoKit
import Foundation
import LocalAuthentication
import Security

enum ServicePreset: String, CaseIterable {
    case deepSeek, openAI, openRouter, custom

    var title: String {
        switch self {
        case .deepSeek: return "DeepSeek"
        case .openAI: return "OpenAI"
        case .openRouter: return "OpenRouter"
        case .custom: return "Custom OpenAI-compatible"
        }
    }

    var fields: ServiceFields {
        switch self {
        case .deepSeek: return .init(base: "https://api.deepseek.com", brief: "deepseek-flash", continuation: "deepseek-flash")
        case .openAI: return .init(base: ServiceFields.defaultBase, brief: "gpt-4o-mini", continuation: "gpt-4o-mini")
        case .openRouter: return .init(base: "https://openrouter.ai/api/v1", brief: "openai/gpt-4o-mini", continuation: "openai/gpt-4o-mini")
        case .custom: return .init()
        }
    }
}

struct ServiceFields: Equatable {
    static let defaultBase = "https://api.openai.com/v1"
    var base = ""
    var brief = ""
    var continuation = ""

    var endpoint: URL? {
        let base = base.trimmed
        guard var parts = URLComponents(string: base.isEmpty ? Self.defaultBase : base),
            ["http", "https"].contains(parts.scheme?.lowercased() ?? ""),
            let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
            parts.query == nil, parts.fragment == nil
        else { return nil }
        let path = parts.percentEncodedPath.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
        guard !path.hasSuffix("/chat/completions") else { return nil }
        parts.percentEncodedPath = path + "/chat/completions"
        return parts.url
    }

    var account: String? {
        guard let endpoint, let scheme = endpoint.scheme?.lowercased(), let host = endpoint.host?.lowercased() else { return nil }
        let port = endpoint.port ?? (scheme == "https" ? 443 : 80)
        let origin = "\(scheme)://\(host):\(port)"
        return SHA256.hash(data: Data(origin.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

protocol ServiceKeychain {
    func read(account: String) throws -> String?
    func write(_ key: String?, account: String) throws
}

struct MacServiceKeychain: ServiceKeychain {
    var service = "com.prompttab.app.ai-service"

    private func query(_ account: String) -> [String: Any] {
        let authentication = LAContext()
        authentication.interactionNotAllowed = true
        return [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                kSecAttrAccount as String: account, kSecUseAuthenticationContext as String: authentication]
    }

    func read(account: String) throws -> String? {
        var attributes = query(account)
        attributes[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(attributes as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data,
            let value = String(data: data, encoding: .utf8) else { throw SettingsFailure.keychain }
        return value
    }

    func write(_ key: String?, account: String) throws {
        let match = query(account) as CFDictionary
        guard let key else {
            let status = SecItemDelete(match)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw SettingsFailure.keychain }
            return
        }
        let values = [kSecValueData as String: Data(key.utf8)]
        var status = SecItemUpdate(match, values as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query(account).merging(values) { _, value in value } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw SettingsFailure.keychain }
    }
}

enum SettingsFailure: Error {
    case config, keychain, invalidAddress, migration

    var message: String {
        switch self {
        case .config: return "Couldn’t save settings. Check access to the Prompt Tab settings folder."
        case .keychain: return "Couldn’t access Keychain. Unlock your login keychain and try again."
        case .invalidAddress: return "Enter a valid service address, such as https://api.openai.com/v1."
        case .migration: return "The old API key couldn’t be moved. Check the service address and unlock your login keychain, then reopen Prompt Tab."
        }
    }
}

/// How the suggestion HUD appears.
package enum HUDTriggerMode: String, CaseIterable {
    /// Hidden until the user presses the summon shortcut.
    case manual
    /// Shown as soon as a supported AI input has focus.
    case automatic
}

enum MigrationState {
    case none, completed, failed
}

struct SettingsStore {
    let file: URL
    let defaults: UserDefaults
    let keychain: ServiceKeychain

    static let guideKey = "PromptTab.introductionShown"
    static let migrationNote = "PromptTab.keyMigrationCompleted"

    func takeFirstGuide() -> Bool {
        guard !defaults.bool(forKey: Self.guideKey) else { return false }
        defaults.set(true, forKey: Self.guideKey)
        return true
    }

    var shortcut: ShortcutMode {
        get { defaults.string(forKey: "PromptTab.shortcut").flatMap(ShortcutMode.init) ?? .coexist }
        nonmutating set { defaults.set(newValue.rawValue, forKey: "PromptTab.shortcut") }
    }

    var trigger: HUDTriggerMode {
        get { defaults.string(forKey: "PromptTab.trigger").flatMap(HUDTriggerMode.init) ?? .manual }
        nonmutating set { defaults.set(newValue.rawValue, forKey: "PromptTab.trigger") }
    }

    var paused: Bool {
        get { defaults.bool(forKey: "PromptTab.paused") }
        nonmutating set { defaults.set(newValue, forKey: "PromptTab.paused") }
    }

    var numberShortcuts: Bool {
        get { defaults.object(forKey: "PromptTab.numberShortcuts") as? Bool ?? true }
        nonmutating set { defaults.set(newValue, forKey: "PromptTab.numberShortcuts") }
    }

    func document() throws -> [String: Any] {
        guard ShellConfig.hasSafeConfigPath(file) else { throw SettingsFailure.config }
        do {
            let values = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard values.isRegularFile == true, values.isSymbolicLink == false, let size = values.fileSize,
                size <= 64 * 1024,
                let object = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any]
            else { throw SettingsFailure.config }
            return object
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return [:]
        }
    }

    func change(_ edit: (inout [String: Any]) -> Void) throws {
        var object = try document()
        if let legacy = object["API_KEY"] as? String, !legacy.trimmed.isEmpty {
            guard migrate() == .completed else { throw SettingsFailure.migration }
            object = try document()
        }
        edit(&object)
        try Self.save(object, to: file)
    }

    func fields(in object: [String: Any]) -> ServiceFields {
        ServiceFields(base: object["BASE_URL"] as? String ?? "", brief: object["MODEL"] as? String ?? "",
                      continuation: object["COMPLETION_MODEL"] as? String ?? "")
    }

    func migrate() -> MigrationState {
        do {
            var object = try document()
            guard let legacy = object["API_KEY"] as? String else {
                return defaults.bool(forKey: Self.migrationNote) ? .completed : .none
            }
            object.removeValue(forKey: "API_KEY")
            if legacy.trimmed.isEmpty {
                try Self.save(object, to: file)
                return .none
            }
            guard let account = fields(in: object).account else { return .failed }
            // Preserve every other setting. The backup itself must never retain the credential.
            let backup = file.deletingLastPathComponent().appendingPathComponent("config.before-keychain.json")
            if !FileManager.default.fileExists(atPath: backup.path) {
                try Self.save(object, to: backup)
            }
            let key = legacy.trimmed
            if try keychain.read(account: account) != key {
                try keychain.write(key, account: account)
            }
            try Self.save(object, to: file)
            defaults.set(true, forKey: Self.migrationNote)
            return .completed
        } catch {
            return (try? document()["API_KEY"] as? String) == nil ? .none : .failed
        }
    }

    private static func save(_ object: [String: Any], to file: URL) throws {
        var data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
        data.append(10)
        guard data.count <= 64 * 1024 else { throw SettingsFailure.config }
        let dir = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let temporary = dir.appendingPathComponent(".settings-" + UUID().uuidString)
        let fd = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw SettingsFailure.config }
        defer { try? FileManager.default.removeItem(at: temporary) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try handle.write(contentsOf: data)
        try handle.close()
        guard rename(temporary.path, file.path) == 0 else { throw SettingsFailure.config }
    }
}
