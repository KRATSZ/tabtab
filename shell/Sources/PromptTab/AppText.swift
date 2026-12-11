import Foundation

package enum SuggestionStatus: String, CaseIterable {
    case starting = "Starting…"
    case ready = "Suggestions are on"
    case paused = "Paused"
    case permissions = "Turn on permissions in System Settings first."
    case settings = "Check Prompt Tab settings."
    case missingRuntime = "Bun is missing. Open the installed Prompt Tab app."
    case missingFiles = "Suggestion files are missing. Reinstall Prompt Tab."
    case unavailable = "Suggestions are unavailable. Choose Retry Suggestions from the menu."
}

package struct AppText {
    private static var resources: Bundle {
        Bundle.main.bundleURL.pathExtension == "app" ? Bundle.main : Bundle.module
    }
    private let bundle: Bundle

    package init(language: String? = nil) {
        let resources = Self.resources
        bundle = language
            .flatMap {
                resources.url(forResource: "Localizable", withExtension: "strings", subdirectory: nil, localization: $0)
            }
            .map { $0.deletingLastPathComponent() }
            .flatMap(Bundle.init(url:)) ?? resources
    }

    package static func strings(language: String, table: String = "Localizable") throws -> [String: String] {
        guard let url = resources.url(forResource: table, withExtension: "strings", subdirectory: nil, localization: language),
            let strings = try PropertyListSerialization.propertyList(from: Data(contentsOf: url), format: nil) as? [String: String]
        else { throw CocoaError(.fileReadCorruptFile) }
        return strings
    }

    package func callAsFunction(_ key: String) -> String {
        bundle.localizedString(forKey: key, value: key, table: nil)
    }

    package func format(_ key: String, _ value: String) -> String {
        String(format: self(key), value)
    }
}

enum SuggestionCopy {
    static let append = "Append after draft"
    static let updating = "Updating…"
}

struct StatusMenuCopy {
    let text: AppText
    let engineStatus: SuggestionStatus
    let paused: Bool
    let hasPermissions: Bool
    let localIssue: ShellConfig.Issue?
    let engineIssue: String?
    let openFailed: Bool

    var configurationMessages: [String] {
        var messages = localIssue.map { [$0.message(text)] } ?? []
        switch engineIssue {
        case "base_url":
            messages.append(text("BASE_URL must be an HTTP(S) API root, such as https://api.openai.com/v1."))
        case let field? where ["api_key", "model", "completion_model"].contains(field):
            messages.append(text.format("Check the type of %@ in config.json.", field.uppercased()))
        default: break
        }
        if !messages.isEmpty { messages.append(text("Check AI Service settings, or open the configuration to repair the file.")) }
        if openFailed { messages.append(text("Unable to open Prompt Tab configuration")) }
        return messages
    }

    var status: SuggestionStatus {
        if paused { return .paused }
        if !hasPermissions { return .permissions }
        if engineStatus != .starting && engineStatus != .ready { return engineStatus }
        return configurationMessages.isEmpty ? engineStatus : .settings
    }

    var label: String { text(status.rawValue) }

    var symbol: String {
        switch status {
        case .paused: return "pause.circle"
        case .permissions: return "lock.circle"
        case .starting, .ready: return "text.bubble"
        default: return "exclamationmark.bubble"
        }
    }
}
