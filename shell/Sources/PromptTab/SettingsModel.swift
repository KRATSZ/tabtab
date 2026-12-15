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

package enum KeyReadStatus: String {
    case waiting = "Allow access to the API key in the system prompt. Using offline suggestions for now."
    case failed = "Couldn’t read the AI service key. Using offline suggestions. You can enter it again in Settings."

    package var messageKey: String { rawValue }
}

@MainActor
package final class SettingsModel: ObservableObject {
    let text: AppText
    let store: SettingsStore
    let environment: [String: String]
    let version: String
    @Published private(set) var migration: MigrationState

    @Published private(set) var shortcut: ShortcutMode
    @Published private(set) var trigger: HUDTriggerMode
    @Published private(set) var paused: Bool
    @Published private(set) var numberShortcuts: Bool
    @Published private(set) var largeMainlineText: Bool
    @Published private(set) var portfolioAdvisorEnabled: Bool
    @Published private(set) var preset: ServicePreset
    @Published private(set) var fields: ServiceFields
    @Published package private(set) var key = ""
    @Published package private(set) var keyReadStatus: KeyReadStatus?
    @Published private var keyDraft: String?
    @Published private(set) var repositories: [String]
    @Published private(set) var recent: [RecentRepository]
    @Published private(set) var mainlinePath = ""
    @Published private(set) var mainlineDraft: MainlineDraft?
    @Published private(set) var mainlineActivity: MainlineActivity?
    @Published private(set) var mainlineMessage: String?
    @Published var phrasesOpening = 0
    @Published private(set) var permissions = InputPermissions.Status(accessibility: false, inputMonitoring: false)
    @Published private(set) var restartNeeded = false
    @Published private(set) var loginStatus: SMAppService.Status?
    @Published private(set) var installed: [String: NSImage]
    @Published package private(set) var issue: String?
    @Published private(set) var connection: ConnectionResult?
    @Published private(set) var testing = false
    @Published private(set) var habitsMessage: String?
    @Published private(set) var clearingHabits = false
    @Published private(set) var exportMessage: String?

    private var connectionTask: Task<Void, Never>?
    private var document: [String: Any]
    private var mainlineRevision = 0
    @Published var projectMap = ProjectMap() {
        didSet { mainlineMessage = nil }
    }
    private var savedMap = ProjectMap()
    private var savedMainlineSteps: [String] = []
    private var routes: [String: FixedRoute] = [:]
    private var unsaved: [String: (MainlineDraft, ProjectMap)] = [:]

    func route(for path: String) -> FixedRoute? { routes[path] }

    func rememberRoute(_ value: MainlineResult, for path: String) {
        routes[path] = value.source == .manual && !value.steps.isEmpty
            ? FixedRoute(map: value.map ?? ProjectMap(), steps: value.steps) : nil
    }

    func importOutline() {
        let outline = projectMap.outline()
        guard !outline.isEmpty, outline.count <= 12 else {
            mainlineMessage = "Use 1–12 named steps. The original is unchanged."
            return
        }
        mainlineDraft = MainlineDraft(outline)
        projectMap.pinned = nil
        mainlineMessage = "Check the steps below, then save."
    }

    enum MainlineActivity: String {
        case loading = "Loading project mainline…"
        case saving = "Saving project mainline…"
    }

    var getMainline: (String, @escaping @MainActor (Result<MainlineResult, Error>) -> Void) -> Void = {
        _, reply in reply(.failure(RPCProblem.unavailable))
    }
    var setMainline: (String, [String], ProjectMap, @escaping @MainActor (Result<MainlineSaveResult, Error>) -> Void) -> Void = {
        _, _, _, reply in reply(.failure(RPCProblem.unavailable))
    }
    var requestPhrases: (PhraseRequest, @escaping @MainActor (Result<PhraseRPCResult, Error>) -> Void) -> Void = {
        _, reply in reply(.failure(RPCProblem.unavailable))
    }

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
    var generalChanged: () -> Void = {}
    package var configChanged: (Bool) -> Void = { _ in }
    var restart: () -> Void = {}
    var clearHabits: (@escaping (Bool) -> Void) -> Void = { $0(false) }
    var diagnosticState: () -> String = { "starting" }
    package var engineEnvironment: [String: String] {
        var result = environment
        // An empty override keeps the child offline even before legacy config is cleaned up.
        if result["API_KEY"] == nil { result["API_KEY"] = key.trimmed }
        return result
    }
    var usesEnvironment: Bool {
        ["BASE_URL", "API_KEY", "MODEL", "COMPLETION_MODEL"].contains { environment[$0] != nil }
    }

    package init(
        store: SettingsStore, text: AppText = AppText(), environment: [String: String] = [:],
        installed: [String: NSImage] = [:], version: String = "0.2.0", loginStatus: SMAppService.Status? = nil,
        loadKeyOnInit: Bool = true
    ) {
        self.store = store
        self.text = text
        self.environment = environment
        self.version = version
        self.installed = installed
        self.loginStatus = loginStatus
        migration = store.migrationState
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
        largeMainlineText = store.largeMainlineText
        portfolioAdvisorEnabled = store.portfolioAdvisorEnabled
        repositories = config["repositories"] as? [String] ?? []
        recent = RecentRepository.load(store.defaults)
        if loadKeyOnInit { refreshKey() }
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

    var mainlinePaths: [String] {
        var seen: Set<String> = []
        return (recent.map(\.path) + repositories).filter { seen.insert($0).inserted }
    }

    func openMainline(refresh: Bool = false) {
        if !mainlinePaths.contains(mainlinePath) {
            selectMainline(mainlinePaths.first ?? "")
        } else if refresh, mainlineActivity == nil,
                  mainlineDraft == nil || (mainlineDraft?.steps.map(\.label) == savedMainlineSteps && projectMap == savedMap) {
            selectMainline(mainlinePath)
        }
    }

    func selectMainline(_ path: String) {
        guard mainlineActivity != .saving else { return }
        if let draft = mainlineDraft, draft.steps.map(\.label) != savedMainlineSteps || projectMap != savedMap {
            unsaved[mainlinePath] = (draft, projectMap)
        }
        mainlineRevision += 1
        let revision = mainlineRevision
        mainlinePath = path
        mainlineDraft = nil
        mainlineMessage = nil
        mainlineActivity = path.isEmpty ? nil : .loading
        guard !path.isEmpty else { return }
        getMainline(path) { [weak self] result in
            guard let self, self.mainlineRevision == revision else { return }
            self.mainlineActivity = nil
            switch result {
            case .success(let value):
                self.savedMainlineSteps = value.steps
                self.rememberRoute(value, for: path)
                self.savedMap = value.map ?? ProjectMap()
                let edits = self.unsaved.removeValue(forKey: path)
                self.projectMap = edits?.1 ?? self.savedMap
                self.mainlineDraft = edits?.0 ?? MainlineDraft(value.steps)
            case .failure:
                self.mainlineMessage = "The project mainline is temporarily unavailable."
            }
        }
    }

    func editMainline(_ edit: (inout MainlineDraft) -> Void) {
        guard mainlineActivity == nil, var draft = mainlineDraft else { return }
        let pin = draft.steps.first { $0.label == projectMap.pinned }?.id
        edit(&draft)
        projectMap.pinned = draft.steps.first { $0.id == pin }?.label
        mainlineDraft = draft
        mainlineMessage = nil
    }

    func saveMainline() {
        guard mainlineActivity == nil, let draft = mainlineDraft, !mainlinePath.isEmpty else { return }
        do {
            let steps = try draft.stepsForSave()
            guard projectMap.original.utf16.count <= 16384 else {
                mainlineMessage = "The diagram is too long. Shorten it to 16,384 characters."
                return
            }
            guard steps.count <= 12, !steps.isEmpty || projectMap.original.isEmpty else {
                mainlineMessage = "Use 1–12 named steps. The original is unchanged."
                return
            }
            var map = projectMap
            map.pinned = map.pinned?.trimmingCharacters(in: .whitespacesAndNewlines)
            let path = mainlinePath
            mainlineActivity = .saving
            mainlineMessage = nil
            setMainline(path, steps, map) { [weak self] result in
                guard let self else { return }
                self.mainlineActivity = nil
                switch result {
                case .success(let value) where value.ok:
                    self.savedMap = map
                    self.projectMap = map
                    self.routes[path] = value.steps.isEmpty ? nil : FixedRoute(map: map, steps: value.steps)
                    self.savedMainlineSteps = value.steps
                    self.mainlineDraft = MainlineDraft(value.steps)
                    self.mainlineMessage = "Project mainline saved."
                case .failure(let fault as RPCFault) where fault.code == -32601:
                    self.mainlineMessage = "The project mainline is temporarily unavailable."
                case .failure(let fault as RPCFault) where fault.code == -32602:
                    self.mainlineMessage = "Check the project and step names, then try saving again."
                default:
                    self.mainlineMessage = "Couldn’t save the project mainline. Try again."
                }
            }
        } catch let error as MainlineDraft.Validation {
            mainlineMessage = error.rawValue
        } catch {
            mainlineMessage = "Couldn’t save the project mainline. Try again."
        }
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

    func setLargeMainlineText(_ value: Bool) {
        largeMainlineText = value
        store.largeMainlineText = value
        generalChanged()
    }

    func setPortfolioAdvisorEnabled(_ value: Bool) {
        portfolioAdvisorEnabled = value
        store.portfolioAdvisorEnabled = value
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

    package func setField(_ field: WritableKeyPath<ServiceFields, String>, to value: String) {
        var edited = fields
        edited[keyPath: field] = value
        updateFields(edited, preset: field == \.base ? .custom : preset)
    }

    private func updateFields(_ fields: ServiceFields, preset: ServicePreset) {
        let previous = effectiveFields
        guard save(reloadEngine: true, notify: false, { config in
            config["BASE_URL"] = fields.base
            config["MODEL"] = fields.brief
            config["COMPLETION_MODEL"] = fields.continuation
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
        return ServiceFields(base: base, brief: environment["MODEL"] ?? fields.brief,
                      continuation: environment["COMPLETION_MODEL"] ?? fields.continuation)
    }

    package func refreshKey() {
        guard !keychainStopped, !savingKey, environment["API_KEY"] == nil else { return }
        keyRevision += 1
        keyReadPending = effectiveFields.account != nil
        keyReadStatus = keyReadPending ? .waiting : nil
        runKeychainWork()
    }

    package var savingKey: Bool { keyDraft != nil }
    var keyInput: String { keyDraft ?? key }

    package func setKey(_ value: String) {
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

    package func stopKeychainWork() {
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
            try store.change(preservingLegacyKey: true, edit)
            document = try store.document()
            if issue != SettingsFailure.keychain.message { issue = nil }
            if notify { configChanged(reloadEngine) }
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
