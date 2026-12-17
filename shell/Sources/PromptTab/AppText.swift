import Foundation

enum EngineStatus: String, CaseIterable {
    case starting = "Starting…"
    case ready = "Engine connected"
    case permissions = "Turn on permissions in System Settings first."
    case settings = "Check Prompt Tab settings."
    case missingRuntime = "Bun is missing. Open the installed Prompt Tab app."
    case missingFiles = "The engine file is missing. Reopen the bundled app."
    case unavailable = "Engine unavailable. Choose Restart Engine from the menu."
}

struct AppText {
    private static var resources: Bundle {
        Bundle.main.bundleURL.pathExtension == "app" ? Bundle.main : Bundle.module
    }
    private let bundle: Bundle

    init(language: String? = nil) {
        let resources = Self.resources
        bundle = language
            .flatMap {
                resources.url(forResource: "Localizable", withExtension: "strings", subdirectory: nil, localization: $0)
            }
            .map { $0.deletingLastPathComponent() }
            .flatMap(Bundle.init(url:)) ?? resources
    }

    static func strings(language: String, table: String = "Localizable") throws -> [String: String] {
        guard let url = resources.url(forResource: table, withExtension: "strings", subdirectory: nil, localization: language),
            let strings = try PropertyListSerialization.propertyList(from: Data(contentsOf: url), format: nil) as? [String: String]
        else { throw CocoaError(.fileReadCorruptFile) }
        return strings
    }

    func callAsFunction(_ key: String) -> String {
        bundle.localizedString(forKey: key, value: key, table: nil)
    }

    func format(_ key: String, _ value: String) -> String {
        String(format: self(key), value)
    }
}

struct StatusMenuCopy {
    let text: AppText
    let engineStatus: EngineStatus
    let hasPermissions: Bool
    let localIssue: ShellConfig.Issue?
    let engineIssue: String?
    let openFailed: Bool

    var configurationMessages: [String] {
        var messages = localIssue.map { [$0.message(text)] } ?? []
        switch engineIssue {
        case "base_url":
            messages.append(text("BASE_URL must be an HTTP(S) API root, such as https://api.openai.com/v1."))
        case let field? where ["api_key", "model"].contains(field):
            messages.append(text.format("Check the type of %@ in config.json.", field.uppercased()))
        default: break
        }
        if !messages.isEmpty { messages.append(text("Check AI Service settings, or open the configuration to repair the file.")) }
        if openFailed { messages.append(text("Unable to open Prompt Tab configuration")) }
        return messages
    }

    var status: EngineStatus {
        if !hasPermissions { return .permissions }
        if engineStatus != .starting && engineStatus != .ready { return engineStatus }
        return configurationMessages.isEmpty ? engineStatus : .settings
    }

    var label: String { text(status.rawValue) }

    var symbol: String {
        switch status {
        case .permissions: return "lock.circle"
        case .starting, .ready: return "text.bubble"
        default: return "exclamationmark.bubble"
        }
    }
}
