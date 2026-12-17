import AppKit
import ServiceManagement
import SwiftUI

import ApplicationServices

struct AppPermissions {
    struct Status: Equatable {
        let accessibility: Bool
        let inputMonitoring: Bool
        var allGranted: Bool { accessibility && inputMonitoring }
    }

    var accessibilityAllowed: () -> Bool = AXIsProcessTrusted
    var inputMonitoringAllowed: () -> Bool = CGPreflightListenEventAccess
    var requestAccessibility: () -> Void = {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true]
        _ = AXIsProcessTrustedWithOptions(options as CFDictionary)
    }
    var requestInputMonitoring: () -> Void = { _ = CGRequestListenEventAccess() }

    func check() -> Status {
        Status(accessibility: accessibilityAllowed(), inputMonitoring: inputMonitoringAllowed())
    }
}

enum PermissionKind: CaseIterable {
    case accessibility, inputMonitoring

    var title: String {
        self == .accessibility ? "Accessibility" : "Input Monitoring"
    }

    var explanation: String {
        self == .accessibility
            ? "Identifies the DeepSeek Harness or Codex window and uses visible text to distinguish conversations."
            : "Recognizes Esc when the conversation card is open."
    }

    func granted(_ status: AppPermissions.Status) -> Bool {
        self == .accessibility ? status.accessibility : status.inputMonitoring
    }

    @MainActor
    func open(
        permissions: AppPermissions = AppPermissions(),
        openSettings: (URL) -> Void = { _ = NSWorkspace.shared.open($0) }
    ) {
        let page: String
        switch self {
        case .accessibility:
            if !permissions.accessibilityAllowed() { permissions.requestAccessibility() }
            page = "Privacy_Accessibility"
        case .inputMonitoring:
            if !permissions.inputMonitoringAllowed() { permissions.requestInputMonitoring() }
            page = "Privacy_ListenEvent"
        }
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?" + page) else { return }
        openSettings(url)
    }
}

enum KeyReadStatus: String {
    case waiting = "Allow access to the AI service key in the system prompt."
    case failed = "Couldn’t read the AI service key. Enter it again in Settings."

    var messageKey: String { rawValue }
}

@MainActor
final class SettingsModel: ObservableObject {
    let text: AppText
    let store: SettingsStore
    let environment: [String: String]
    let version: String
    @Published private(set) var migration: MigrationState

    @Published private(set) var preset: ServicePreset
    @Published private(set) var fields: ServiceFields
    @Published private(set) var key = ""
    @Published private(set) var keyReadStatus: KeyReadStatus?
    @Published private var keyDraft: String?
    @Published private(set) var permissions = AppPermissions.Status(accessibility: false, inputMonitoring: false)
    @Published private(set) var restartNeeded = false
    @Published private(set) var loginStatus: SMAppService.Status?
    @Published private(set) var issue: String?
    @Published private(set) var connection: ConnectionResult?
    @Published private(set) var testing = false

    private var connectionTask: Task<Void, Never>?
    private var document: [String: Any]

    private struct KeyWrite {
        let value: String
        let account: String
        let revision: Int
    }
    private let keychainQueue = DispatchQueue(label: "com.prompttab.app.credentials", qos: .userInitiated)
    private var keychainBusy = false
    private var keychainStopped = false
    private var keyRevision = 0
    private var keyReadPending = false
    private var keyWrites: [KeyWrite] = []
    var configChanged: (Bool) -> Void = { _ in }
    var restart: () -> Void = {}
    var engineEnvironment: [String: String] {
        var result = environment
        // An empty override keeps the child offline even before legacy config is cleaned up.
        if result["API_KEY"] == nil { result["API_KEY"] = key.trimmed }
        if result["MODEL"] == nil, document["MODEL"] == nil, !fields.model.trimmed.isEmpty {
            result["MODEL"] = fields.model.trimmed
        }
        return result
    }
    var usesEnvironment: Bool {
        ["BASE_URL", "API_KEY", "MODEL"].contains { environment[$0] != nil }
    }

    init(
        store: SettingsStore, text: AppText = AppText(), environment: [String: String] = [:],
        version: String = "0.9.0", loginStatus: SMAppService.Status? = nil,
        loadKeyOnInit: Bool = true
    ) {
        self.store = store
        self.text = text
        self.environment = environment
        self.version = version
        self.loginStatus = loginStatus
        migration = store.migrationState
        let config = (try? store.document()) ?? [:]
        document = config
        let selected = (config["servicePreset"] as? String).flatMap(ServicePreset.init)
        let hasServiceFields = ["BASE_URL", "MODEL"].contains { config[$0] != nil }
        let initialFields = selected == nil && !hasServiceFields ? ServicePreset.openAI.fields : store.fields(in: config)
        fields = initialFields
        preset = selected ?? (initialFields.base.isEmpty ? .openAI :
            ServicePreset.allCases.first { $0.fields.base == initialFields.base } ?? .custom)
        if loadKeyOnInit { refreshKey() }
    }

    func refreshLoginStatus() {
        guard Bundle.main.bundleURL.pathExtension == "app" else { return }
        let status = SMAppService.mainApp.status
        let visible = status == .notFound ? nil : status
        if visible != loginStatus { loginStatus = visible }
    }

    func setLaunchAtLogin(_ value: Bool) {
        do {
            if value { try SMAppService.mainApp.register() }
            else { try SMAppService.mainApp.unregister() }
            issue = nil
            refreshLoginStatus()
        } catch {
            refreshLoginStatus()
            issue = "Couldn’t change startup. Check Login Items in System Settings."
        }
    }

    func updatePermissions(_ status: AppPermissions.Status, initial: Bool = false) {
        guard permissions != status else { return }
        if !initial, (!permissions.accessibility && status.accessibility) || (!permissions.inputMonitoring && status.inputMonitoring) {
            restartNeeded = true
        }
        permissions = status
    }

    func choosePreset(_ preset: ServicePreset) {
        updateFields(preset.fields, preset: preset)
    }

    func setField(_ field: WritableKeyPath<ServiceFields, String>, to value: String) {
        var edited = fields
        edited[keyPath: field] = value
        updateFields(edited, preset: field == \.base ? .custom : preset)
    }

    private func updateFields(_ fields: ServiceFields, preset: ServicePreset) {
        let previous = effectiveFields
        guard save({ config in
            config["BASE_URL"] = fields.base
            config["MODEL"] = fields.model
            config["servicePreset"] = preset.rawValue
        }) else { return }
        self.fields = fields
        self.preset = preset
        if previous.endpoint != effectiveFields.endpoint {
            if previous.account != effectiveFields.account {
                key = ""
                keyDraft = nil
                if issue == SettingsFailure.keychain.message { issue = nil }
            }
            if !hasKey || keyReadStatus == .waiting { refreshKey() }
        }
        invalidateTest()
        configChanged(true)
    }

    private var effectiveFields: ServiceFields {
        let base = environment["BASE_URL"] ?? (preset == .custom && fields.base.trimmed.isEmpty ? "https://" : fields.base)
        return ServiceFields(base: base, model: environment["MODEL"] ?? fields.model)
    }

    func refreshKey() {
        guard !keychainStopped, !savingKey, environment["API_KEY"] == nil else { return }
        keyRevision += 1
        keyReadPending = effectiveFields.account != nil
        keyReadStatus = keyReadPending ? .waiting : nil
        runKeychainWork()
    }

    var savingKey: Bool { keyDraft != nil }
    var keyInput: String { keyDraft ?? key }

    func setKey(_ value: String) {
        guard !keychainStopped, let account = effectiveFields.account, environment["API_KEY"] == nil else {
            issue = SettingsFailure.invalidAddress.message
            return
        }
        guard !value.contains(where: \.isNewline), !value.utf8.contains(0) else { return }
        keyRevision += 1
        keyReadPending = false
        keyDraft = value
        invalidateTest()
        keyWrites.removeAll { $0.account == account }
        keyWrites.append(KeyWrite(value: value, account: account, revision: keyRevision))
        runKeychainWork()
    }

    private func runKeychainWork() {
        guard !keychainStopped, !keychainBusy else { return }
        if !keyWrites.isEmpty {
            let write = keyWrites.removeFirst()
            keychainBusy = true
            keychainQueue.async { [weak self, store] in
                let trimmed = write.value.trimmed
                let result = Result { try store.writeKey(trimmed.isEmpty ? nil : trimmed, account: write.account) }
                let migration = store.migrationState
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.keychainStopped else { return }
                    if migration == .completed { self.migration = migration }
                    if write.revision == self.keyRevision {
                        self.keyDraft = nil
                        self.finishKeyRequest(result.map { write.value })
                    }
                    self.keychainBusy = false
                    self.runKeychainWork()
                }
            }
        } else if keyReadPending, let account = effectiveFields.account {
            keyReadPending = false
            keychainBusy = true
            let revision = keyRevision
            keychainQueue.async { [weak self, store] in
                let migration = store.migrateCredential()
                let result = Result {
                    if migration.account == account {
                        guard let key = migration.key else { throw SettingsFailure.keychain }
                        return key
                    }
                    return try store.keychain.read(account: account) ?? ""
                }
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.keychainStopped else { return }
                    self.migration = migration.state
                    if revision == self.keyRevision { self.finishKeyRequest(result, reading: true) }
                    self.keychainBusy = false
                    self.runKeychainWork()
                }
            }
        }
    }

    private func finishKeyRequest(_ result: Result<String, Error>, reading: Bool = false) {
        let value: String
        switch result {
        case .success(let saved):
            value = saved
            keyReadStatus = nil
            if issue == SettingsFailure.keychain.message { issue = nil }
        case .failure:
            value = reading ? "" : key
            keyReadStatus = value.trimmed.isEmpty ? .failed : nil
            issue = SettingsFailure.keychain.message
        }
        let changed = key.trimmed != value.trimmed
        key = value
        if changed {
            invalidateTest()
            configChanged(true)
        }
    }

    func stopKeychainWork() {
        keychainStopped = true
        keyReadPending = false
        keyWrites.removeAll()
    }

    func testConnection() {
        guard !savingKey, hasKey else { return }
        invalidateTest()
        let fields = effectiveFields
        let key = environment["API_KEY"] ?? key
        testing = true
        connectionTask = Task { [weak self] in
            let result = await ServiceConnection.test(fields, key: key)
            guard !Task.isCancelled else { return }
            self?.connection = result
            self?.testing = false
        }
    }

    private func invalidateTest() {
        connectionTask?.cancel()
        connectionTask = nil
        connection = nil
        testing = false
    }

    var hasKey: Bool { !(environment["API_KEY"] ?? key).trimmed.isEmpty }

    private func save(_ edit: (inout [String: Any]) -> Void) -> Bool {
        do {
            try store.change(preservingLegacyKey: true, edit)
            document = try store.document()
            if issue != SettingsFailure.keychain.message { issue = nil }
            return true
        } catch {
            issue = (error as? SettingsFailure ?? .config).message
            return false
        }
    }

}
