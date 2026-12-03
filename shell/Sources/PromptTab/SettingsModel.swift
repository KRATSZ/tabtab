import AppKit
import ServiceManagement
import SwiftUI

struct SupportedApp: Identifiable {
    let id: String
    let name: String
    let terminal: Bool

    static let all = [
        Self(id: "com.openai.codex", name: "Codex", terminal: false),
        Self(id: "com.todesktop.230313mzl4w4u92", name: "Cursor", terminal: false),
        Self(id: TargetPolicy.devin, name: "Devin", terminal: false),
        Self(id: TargetPolicy.deepSeekHarness, name: "DeepSeek Harness", terminal: false),
        Self(id: "com.apple.Terminal", name: "Terminal", terminal: true),
        Self(id: "com.googlecode.iterm2", name: "iTerm2", terminal: true),
        Self(id: "com.mitchellh.ghostty", name: "Ghostty", terminal: true),
        Self(id: "com.github.wez.wezterm", name: "WezTerm", terminal: true),
    ]

    var configKey: String { terminal ? "terminalBundleIDs" : "desktopBundleIDs" }
}

enum PermissionKind: CaseIterable {
    case accessibility, inputMonitoring

    var title: String {
        self == .accessibility ? "Accessibility" : "Input Monitoring"
    }

    var explanation: String {
        self == .accessibility
            ? "Finds the active AI input and pastes the draft you choose."
            : "Recognizes typing and shortcuts in supported AI inputs."
    }

    func granted(_ status: InputPermissions.Status) -> Bool {
        self == .accessibility ? status.accessibility : status.inputMonitoring
    }

    @MainActor
    func open(
        permissions: InputPermissions = InputPermissions(),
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

@MainActor
final class SettingsModel: ObservableObject {
    let text: AppText
    let store: SettingsStore
    let environment: [String: String]
    let version: String
    @Published private(set) var migration: MigrationState

    @Published private(set) var shortcut: ShortcutMode
    @Published private(set) var trigger: HUDTriggerMode
    @Published private(set) var paused: Bool
    @Published private(set) var numberShortcuts: Bool
    @Published private(set) var preset: ServicePreset
    @Published private(set) var fields: ServiceFields
    @Published private(set) var key = ""
    @Published private(set) var repositories: [String]
    @Published private(set) var recent: [RecentRepository]
    @Published private(set) var permissions = InputPermissions.Status(accessibility: false, inputMonitoring: false)
    @Published private(set) var restartNeeded = false
    @Published private(set) var loginStatus: SMAppService.Status?
    @Published private(set) var installed: [String: NSImage]
    @Published private(set) var issue: String?
    @Published private(set) var connection: ConnectionResult?
    @Published private(set) var testing = false
    @Published private(set) var habitsMessage: String?
    @Published private(set) var clearingHabits = false
    @Published private(set) var exportMessage: String?

    private var connectionTask: Task<Void, Never>?
    private var document: [String: Any]
    var generalChanged: () -> Void = {}
    var configChanged: (Bool) -> Void = { _ in }
    var restart: () -> Void = {}
    var clearHabits: (@escaping (Bool) -> Void) -> Void = { $0(false) }
    var diagnosticState: () -> String = { "starting" }
    var engineEnvironment: [String: String] {
        var result = environment
        if result["API_KEY"] == nil { result["API_KEY"] = key.trimmed }
        return result
    }
    var usesEnvironment: Bool {
        ["BASE_URL", "API_KEY", "MODEL", "COMPLETION_MODEL"].contains { environment[$0] != nil }
    }

    init(
        store: SettingsStore, text: AppText = AppText(), environment: [String: String] = [:],
        installed: [String: NSImage] = [:], version: String = "0.2.0", loginStatus: SMAppService.Status? = nil
    ) {
        self.store = store
        self.text = text
        self.environment = environment
        self.version = version
        self.installed = installed
        self.loginStatus = loginStatus
        migration = store.migrate()
        let config = (try? store.document()) ?? [:]
        document = config
        let selected = (config["servicePreset"] as? String).flatMap(ServicePreset.init)
        let hasServiceFields = ["BASE_URL", "MODEL", "COMPLETION_MODEL"].contains { config[$0] != nil }
        let initialFields = selected == nil && !hasServiceFields ? ServicePreset.openAI.fields : store.fields(in: config)
        fields = initialFields
        preset = selected ?? (initialFields.base.isEmpty ? .openAI :
            ServicePreset.allCases.first { $0.fields.base == initialFields.base } ?? .custom)
        shortcut = store.shortcut
        trigger = store.trigger
        paused = store.paused
        numberShortcuts = store.numberShortcuts
        repositories = config["repositories"] as? [String] ?? []
        recent = RecentRepository.load(store.defaults)
        refreshKey()
    }

    func refreshPlatform() {
        let workspace = NSWorkspace.shared
        installed = Dictionary(uniqueKeysWithValues: SupportedApp.all.compactMap { app in
            workspace.urlForApplication(withBundleIdentifier: app.id).map { (app.id, workspace.icon(forFile: $0.path)) }
        })
        refreshLoginStatus()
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

    func updatePermissions(_ status: InputPermissions.Status, initial: Bool = false) {
        guard permissions != status else { return }
        if !initial, (!permissions.accessibility && status.accessibility) || (!permissions.inputMonitoring && status.inputMonitoring) {
            restartNeeded = true
        }
        permissions = status
    }

    func record(_ target: ActiveTarget) {
        let item = RecentRepository(path: target.repo, source: target.repositorySource)
        if recent.first != item { recent = RecentRepository.record(item, in: store.defaults) }
    }

    func setShortcut(_ selection: ShortcutMode) {
        shortcut = selection
        store.shortcut = selection
        generalChanged()
    }

    func setTrigger(_ selection: HUDTriggerMode) {
        trigger = selection
        store.trigger = selection
        generalChanged()
    }

    func setPaused(_ value: Bool) {
        paused = value
        store.paused = value
        generalChanged()
    }

    func setNumberShortcuts(_ value: Bool) {
        numberShortcuts = value
        store.numberShortcuts = value
        generalChanged()
    }

    func isEnabled(_ app: SupportedApp) -> Bool {
        guard let list = document[app.configKey] as? [String] else { return true }
        return list.contains(app.id)
    }

    func setEnabled(_ enabled: Bool, app: SupportedApp) {
        guard save(reloadEngine: !app.terminal, { config in
            let old = config[app.configKey] as? [String] ?? SupportedApp.all.filter { $0.terminal == app.terminal }.map(\.id)
            config[app.configKey] = enabled ? old.filter { $0 != app.id } + [app.id] : old.filter { $0 != app.id }
        }) else { return }
        objectWillChange.send()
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
        let previous = effectiveFields.account
        guard save(reloadEngine: true, notify: false, { config in
            config["BASE_URL"] = fields.base
            config["MODEL"] = fields.brief
            config["COMPLETION_MODEL"] = fields.continuation
            config["servicePreset"] = preset.rawValue
        }) else { return }
        self.fields = fields
        self.preset = preset
        if previous != effectiveFields.account { refreshKey() }
        invalidateTest()
        configChanged(true)
    }

    private var effectiveFields: ServiceFields {
        let base = environment["BASE_URL"] ?? (preset == .custom && fields.base.trimmed.isEmpty ? "https://" : fields.base)
        return ServiceFields(base: base, brief: environment["MODEL"] ?? fields.brief,
                      continuation: environment["COMPLETION_MODEL"] ?? fields.continuation)
    }

    private func refreshKey() {
        key = ""
        guard let account = effectiveFields.account else { return }
        do { key = try store.keychain.read(account: account) ?? "" }
        catch { issue = SettingsFailure.keychain.message }
    }

    func setKey(_ value: String) {
        guard let account = effectiveFields.account, environment["API_KEY"] == nil else {
            issue = SettingsFailure.invalidAddress.message
            return
        }
        guard !value.contains(where: \.isNewline), !value.utf8.contains(0) else { return }
        do {
            let trimmed = value.trimmed
            try store.keychain.write(trimmed.isEmpty ? nil : trimmed, account: account)
            key = value
            issue = nil
            invalidateTest()
            configChanged(true)
        } catch { issue = SettingsFailure.keychain.message }
    }

    func testConnection() {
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

    func addRepository(from window: NSWindow?) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.message = text("Choose a folder in a Git repository.")
        guard let window else { return }
        panel.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK, let url = panel.url else { return }
            self?.addRepository(url)
        }
    }

    func addRepository(_ url: URL) {
        guard let root = ActiveTargetDetector.repoRoot(url.path) else {
            issue = "No Git repository was found in that folder."
            return
        }
        guard !repositories.contains(root) else { return }
        setRepositories(repositories + [root])
    }

    func removeRepository(_ path: String) {
        setRepositories(repositories.filter { $0 != path })
    }

    private func setRepositories(_ values: [String]) {
        guard save(reloadEngine: false, { $0["repositories"] = values }) else { return }
        repositories = values
    }

    private func save(
        reloadEngine: Bool, notify: Bool = true, _ edit: (inout [String: Any]) -> Void
    ) -> Bool {
        do {
            try store.change(edit)
            document = try store.document()
            issue = nil
            let justMigrated = migration != .completed && store.defaults.bool(forKey: SettingsStore.migrationNote)
            if justMigrated {
                migration = .completed
                refreshKey()
            }
            if notify { configChanged(reloadEngine || justMigrated) }
            return true
        } catch {
            issue = (error as? SettingsFailure ?? .config).message
            return false
        }
    }

    func clearUsage() {
        guard !clearingHabits else { return }
        clearingHabits = true
        clearHabits { [weak self] success in
            self?.clearingHabits = false
            self?.habitsMessage = success ? "Habit history cleared." : "Couldn’t clear habit history. Try again when the engine is ready."
        }
    }

    func diagnostics() throws -> Data {
        try JSONSerialization.data(withJSONObject: [
            "version": version,
            "macOS": ProcessInfo.processInfo.operatingSystemVersionString,
            "engine": diagnosticState(),
            "paused": paused,
            "shortcut": shortcut.rawValue,
            "trigger": trigger.rawValue,
            "accessibility": permissions.accessibility,
            "inputMonitoring": permissions.inputMonitoring,
            "cloudConfigured": hasKey,
        ], options: [.prettyPrinted, .sortedKeys])
    }

    func exportDiagnostics(from window: NSWindow?) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = "PromptTab-diagnostics.json"
        guard let window else { return }
        panel.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK, let path = panel.url, let self else { return }
            do {
                try self.diagnostics().write(to: path, options: .atomic)
                self.exportMessage = "Diagnostics exported."
            } catch { self.exportMessage = "Couldn’t export diagnostics. Choose a writable folder and try again." }
        }
    }
}
