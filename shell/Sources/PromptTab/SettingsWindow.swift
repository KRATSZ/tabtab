import AppKit
import ServiceManagement
import SwiftUI

enum SettingsPage: String, CaseIterable, Identifiable {
    case general, applications, service, projects, phrases, permissions, about
    var id: Self { self }

    var title: String {
        switch self {
        case .general: return "General"
        case .applications: return "Applications"
        case .service: return "AI Service"
        case .projects: return "Projects"
        case .phrases: return "Common Phrases"
        case .permissions: return "Permissions"
        case .about: return "About"
        }
    }

    var icon: String {
        switch self {
        case .general: return "gearshape"
        case .applications: return "square.grid.2x2"
        case .service: return "sparkles"
        case .projects: return "folder"
        case .phrases: return "text.quote"
        case .permissions: return "lock.shield"
        case .about: return "info.circle"
        }
    }
}

@MainActor
final class SettingsWindows {
    private var settings: NSWindow?
    private var guide: NSWindow?
    let model: SettingsModel

    init(_ model: SettingsModel) { self.model = model }

    func showSettings(_ page: SettingsPage = .general) {
        model.refreshPlatform()
        let window = settings ?? makeWindow(title: "Settings", size: .init(width: 724, height: 572))
        if !window.isVisible { model.phrasesOpening += 1 }
        if settings == nil || page != .general {
            setContent(SettingsView(model: model, page: page), in: window)
        } else if !window.isVisible, !model.mainlinePath.isEmpty {
            model.openMainline(refresh: true)
        }
        settings = window
        show(window)
    }

    func showGuide(activate: Bool = true) {
        if guide?.isVisible == true {
            if activate, let guide { show(guide) }
            return
        }
        let window = makeWindow(title: "Welcome to Prompt Tab", size: .init(width: 602, height: 464))
        setContent(GuideView(model: model) { [weak self, weak window] configure in
            window?.close()
            if configure { self?.showSettings(.service) }
        }, in: window)
        guide = window
        if activate { show(window) }
        else { window.orderFrontRegardless() }
    }

    private func setContent<Content: View>(_ content: Content, in window: NSWindow) {
        let view = NSHostingView(rootView: content)
        view.sizingOptions = []
        window.contentView = view
    }

    private func makeWindow(title: String, size: CGSize) -> NSWindow {
        let window = NSWindow(contentRect: CGRect(origin: .zero, size: size),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = model.text(title)
        window.contentMinSize = size
        window.isReleasedWhenClosed = false
        window.center()
        return window
    }

    private func show(_ window: NSWindow) {
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }
}

struct SettingsView: View {
    @ObservedObject var model: SettingsModel
    @State var page: SettingsPage
    @Environment(\.colorScheme) private var colorScheme
    var text: AppText { model.text }
    private var accent: Color { PromptTabColors.accent(for: colorScheme) }

    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 5) {
                Label("Prompt Tab", systemImage: "text.bubble.fill")
                    .font(.headline)
                    .padding(.horizontal, 9)
                    .padding(.bottom, 13)
                ForEach(SettingsPage.allCases) { item in
                    Button { page = item } label: {
                        Label(text(item.title), systemImage: item.icon)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, 8)
                            .padding(.horizontal, 9)
                            .foregroundStyle(item == page ? accent : Color.primary)
                            .background {
                                if item == page { RoundedRectangle(cornerRadius: 8).fill(accent.opacity(0.14)) }
                            }
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(item == page ? .isSelected : [])
                }
                Spacer(minLength: 0)
            }
            .frame(width: 156)
            .padding(13)
            .background(.regularMaterial)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 17) {
                    WindowHeading(text(page.title), size: 28)
                    content
                    if let issue = model.issue {
                        Label(text(issue), systemImage: "exclamationmark.circle")
                            .font(.callout)
                            .foregroundStyle(.orange)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(26)
                .id(page)
            }
            .background(Color(nsColor: .windowBackgroundColor))
        }
    }

    @ViewBuilder
    private var content: some View {
        switch page {
        case .general: general
        case .applications: applications
        case .service: service
        case .projects: projects
        case .phrases: PhraseSettingsView(model: model)
        case .permissions: PermissionRows(model: model)
        case .about: about
        }
    }

    private var general: some View {
        VStack(alignment: .leading, spacing: 16) {
            SettingsCard { ShortcutOptions(model: model) }
            SettingsCard {
                Toggle(text("Pause suggestions"), isOn: Binding(get: { model.paused }, set: model.setPaused))
                Toggle(text("Use ⌥1, ⌥2 and ⌥3 for suggestions"),
                       isOn: Binding(get: { model.numberShortcuts }, set: model.setNumberShortcuts))
                Detail(text("With suggestions open, these keys are reserved. This switch controls whether they add a suggestion."))
                if let status = model.loginStatus {
                    Divider()
                    Toggle(text("Open at login"), isOn: Binding(
                        get: { status == .enabled || status == .requiresApproval }, set: model.setLaunchAtLogin))
                    if status == .requiresApproval {
                        Button(text("Open Login Items")) { SMAppService.openSystemSettingsLoginItems() }
                    }
                }
            }
            Label(text("Menu language follows macOS."), systemImage: "globe")
                .font(.callout).foregroundStyle(.secondary)
        }
    }

    private var applications: some View {
        VStack(alignment: .leading, spacing: 12) {
            Detail(text("Choose where Prompt Tab can show suggestions."))
            SettingsCard(spacing: 5) {
                ForEach(SupportedApp.all) { app in
                    let icon = model.installed[app.id]
                    HStack(spacing: 10) {
                        Group {
                            if let icon {
                                Image(nsImage: icon).resizable().scaledToFit()
                            } else {
                                Image(systemName: app.terminal ? "terminal" : "app.dashed")
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .frame(width: 22, height: 22)
                        .accessibilityHidden(true)
                        Toggle(isOn: Binding(get: { model.isEnabled(app) }, set: { model.setEnabled($0, app: app) })) {
                            HStack {
                                Text(app.name)
                                Spacer()
                                if icon == nil { Text(text("Not installed")).font(.caption).foregroundStyle(.secondary) }
                            }
                        }
                        .toggleStyle(.switch)
                        .controlSize(.small)
                        .disabled(icon == nil)
                    }
                    .padding(.vertical, 2)
                    if app.id != SupportedApp.all.last?.id { Divider() }
                }
            }
            Detail(text("Terminals activate only while claude, codex, aider or opencode is running in the foreground."))
        }
    }

    private var service: some View {
        VStack(alignment: .leading, spacing: 14) {
            serviceFields
            serviceConnection
            if model.usesEnvironment { Detail(text("Environment variables override the matching settings.")) }
            switch model.migration {
            case .none: EmptyView()
            case .completed:
                Detail(text("Your old key moved to Keychain. A copy of the previous settings without the key is in config.before-keychain.json."))
            case .failed:
                Detail(text(SettingsFailure.migration.message))
            }
        }
    }

    private var serviceFields: some View {
        SettingsCard {
            Picker(text("Provider"), selection: Binding(get: { model.preset }, set: model.choosePreset)) {
                ForEach(ServicePreset.allCases, id: \.self) { preset in Text(text(preset.title)).tag(preset) }
            }
            .pickerStyle(.menu)
            serviceField("Service address (BASE_URL)", placeholder: ServiceFields.defaultBase, field: \.base)
            serviceField("Brief model", placeholder: "gpt-4o-mini", field: \.brief)
            serviceField("Continuation model", placeholder: "gpt-4o-mini", field: \.continuation)
            LabeledContent(text("API key")) {
                SecureField(text("Enter your API key"), text: Binding(get: { model.keyInput }, set: model.setKey))
                    .textFieldStyle(.roundedBorder)
                    .disabled(model.environment["API_KEY"] != nil)
            }
            if model.savingKey {
                HStack {
                    ProgressView().controlSize(.small)
                    Detail(text("Saving API key…"))
                }
            } else if let status = model.keyReadStatus, status == .waiting {
                Detail(text(status.messageKey))
            }
            Detail(text("Your API key is stored in macOS Keychain."))
            Divider()
            Toggle(text("Use cross-conversation advisor"), isOn: Binding(
                get: { model.portfolioAdvisorEnabled },
                set: model.setPortfolioAdvisorEnabled))
            Detail(text(model.hasKey
                ? "When enabled, the advisor sends a small scrubbed selection of older decisions with the current request. Original conversations stay on your Mac."
                : "Add an API key above to use cross-conversation advice. It stays off until you turn it on."))
        }
    }

    @ViewBuilder
    private var serviceConnection: some View {
        HStack {
            Button(text("Test Connection"), action: model.testConnection)
                .disabled(model.testing || model.savingKey || !model.hasKey)
            if model.testing {
                ProgressView().controlSize(.small)
                Detail(text("Testing both models…"))
            } else if !model.hasKey {
                Label(text("Using local suggestions. No internet needed."), systemImage: "bolt.horizontal.circle")
                    .font(.callout).foregroundStyle(.secondary)
            }
        }
        if let result = model.connection {
            switch result {
            case .success(let ms):
                Label(text.format(result.message, String(ms)), systemImage: "checkmark.circle").foregroundStyle(accent)
            case .failed(let message, let ms):
                Label([text(message), ms.map { text.format("%@ ms", String($0)) }].compactMap { $0 }.joined(separator: "  "),
                      systemImage: "exclamationmark.circle").foregroundStyle(.orange)
            }
        }
    }

    private func serviceField(_ title: String, placeholder: String, field: WritableKeyPath<ServiceFields, String>) -> some View {
        LabeledContent(text(title)) {
            TextField(placeholder, text: Binding(get: { model.fields[keyPath: field] }, set: { model.setField(field, to: $0) }))
                .textFieldStyle(.roundedBorder)
        }
    }

    private var projects: some View {
        VStack(alignment: .leading, spacing: 14) {
            MainlineSettings(model: model)
            SettingsCard(spacing: 7) {
                Text(text("Recently recognized")).font(.headline)
                if model.recent.isEmpty { Detail(text("Switch to a supported AI app in a Git repository to see it here.")) }
                ForEach(model.recent) { repo in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(URL(fileURLWithPath: repo.path).lastPathComponent).lineLimit(1).help(repo.path)
                        Detail(text(repo.source.title))
                    }
                }
            }
            SettingsCard(spacing: 7) {
                HStack {
                    Text(text("Added folders")).font(.headline)
                    Spacer()
                    Button(text("Add Folder…")) { model.addRepository(from: NSApp.keyWindow) }
                }
                if model.repositories.isEmpty { Detail(text("Add a Git repository when an app shows only the project name.")) }
                ForEach(model.repositories, id: \.self) { path in
                    HStack {
                        Text(path).lineLimit(1).truncationMode(.middle).help(path)
                        Spacer()
                        Button(text("Remove")) { model.removeRepository(path) }
                    }
                }
            }
            SettingsCard(spacing: 7) {
                Label(text("Privacy"), systemImage: "hand.raised").font(.headline)
                Detail(text("On your Mac, Prompt Tab reads Git status and diff statistics, project notes, recent supported AI sessions, prompt files and the current AI draft prefix."))
                Detail(text("With an API key, it sends a limited project summary, recent session excerpts, your draft prefix and up to three recent examples to the selected service."))
                Detail(text("Before sending, it skips .env files and masks configured keys, common credentials and long random-looking strings. Review sensitive drafts before enabling cloud suggestions."))
                Button(text("Clear Habit History"), action: model.clearUsage).disabled(model.clearingHabits)
                if let message = model.habitsMessage { Detail(text(message)) }
            }
        }
    }

    private var about: some View {
        SettingsCard {
            HStack(spacing: 13) {
                Image(systemName: "text.bubble.fill").font(.system(size: 32)).foregroundStyle(accent)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Prompt Tab").font(.title2.weight(.semibold))
                    Detail(text.format("Version %@", model.version))
                }
            }
            Divider()
            Text(text("Logs")).font(.headline)
            Detail(text("Open Console and filter for com.prompttab.app."))
            Button(text("Open Console")) {
                guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Console") else { return }
                NSWorkspace.shared.open(url)
            }
            Divider()
            Button(text("Export Diagnostics…")) { model.exportDiagnostics(from: NSApp.keyWindow) }
            Detail(text("Includes version and status only. Input, project paths and keys are omitted."))
            if let message = model.exportMessage { Detail(text(message)) }
        }
    }
}

private struct MainlineSettings: View {
    @ObservedObject var model: SettingsModel
    private var text: AppText { model.text }

    var body: some View {
        SettingsCard(spacing: 8) {
            Text(text("Project mainline")).font(.headline).accessibilityAddTraits(.isHeader)
            Toggle(text("Larger mainline text in suggestions"),
                   isOn: Binding(get: { model.largeMainlineText }, set: model.setLargeMainlineText))
            if model.mainlinePaths.isEmpty {
                Detail(text("Open a project in a supported AI app or add a folder below."))
            } else {
                Picker(text("Project"), selection: Binding(get: {
                    model.mainlinePaths.contains(model.mainlinePath) ? model.mainlinePath : model.mainlinePaths.first ?? ""
                }, set: model.selectMainline)) {
                    ForEach(model.mainlinePaths, id: \.self) { path in
                        Text(path).lineLimit(1).tag(path)
                    }
                }
                .disabled(model.mainlineActivity == .saving)
                if let draft = model.mainlineDraft { editor(draft) }
                if let activity = model.mainlineActivity {
                    HStack {
                        ProgressView().controlSize(.small)
                        Detail(text(activity.rawValue))
                    }
                }
                if model.mainlineDraft == nil, let message = model.mainlineMessage {
                    Detail(text(message))
                    Button(text("Retry loading mainline")) { model.selectMainline(model.mainlinePath) }
                }
            }
        }
        .onAppear { model.openMainline(refresh: true) }
        .onChange(of: model.mainlinePaths) { _ in model.openMainline() }
    }

    private func editor(_ draft: MainlineDraft) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(text("Original roadmap")).font(.headline)
            Detail(text("Paste text or a diagram. Extract steps to replace the list below. The original stays on this Mac."))
            TextEditor(text: Binding(get: { model.projectMap.original }, set: {
                model.projectMap.original = $0
            }))
                .font(.system(size: 15, design: .monospaced))
                .frame(height: 132)
                .overlay(RoundedRectangle(cornerRadius: 5).stroke(.secondary.opacity(0.4)))
                .accessibilityLabel(text("Original roadmap"))
            HStack {
                Button(text("Extract steps"), action: model.importOutline)
                    .disabled(model.projectMap.original.isEmpty)
                Spacer()
                Button(text("Save mainline"), action: model.saveMainline)
            }
            if let message = model.mainlineMessage {
                Text(text(message))
                    .font(.system(size: 15, weight: .medium))
                    .fixedSize(horizontal: false, vertical: true)
            }
            Picker(text("Current stage"), selection: Binding(get: { model.projectMap.pinned ?? "" }, set: {
                model.projectMap.pinned = $0.isEmpty ? nil : $0
            })) {
                Text(text("Automatic from conversation")).tag("")
                ForEach(draft.steps) { step in
                    if !step.label.isEmpty { Text(step.label).tag(step.label) }
                }
            }
            ForEach(Array(draft.steps.enumerated()), id: \.element.id) { index, step in
                let title = text.format("Step %@", String(index + 1))
                HStack(spacing: 6) {
                    TextField(title, text: Binding(
                        get: { model.mainlineDraft?.steps.first { $0.id == step.id }?.label ?? "" },
                        set: { label in model.editMainline { $0.rename(step.id, to: label) } }))
                        .textFieldStyle(.roundedBorder)
                    stepButton("Move step up", symbol: "arrow.up", step: title) {
                        model.editMainline { $0.move(step.id, by: -1) }
                    }
                    .disabled(index == 0)
                    stepButton("Move step down", symbol: "arrow.down", step: title) {
                        model.editMainline { $0.move(step.id, by: 1) }
                    }
                    .disabled(index == draft.steps.count - 1)
                    stepButton("Remove step", symbol: "minus.circle", step: title) {
                        model.editMainline { $0.remove(step.id) }
                    }
                }
            }
            HStack {
                Button(text("Add step")) { model.editMainline { $0.add() } }.disabled(draft.steps.count >= 12)
                Spacer()
                if draft.steps.count > 4 {
                    if let message = model.mainlineMessage { Detail(text(message)) }
                    Button(text("Save mainline"), action: model.saveMainline)
                }
            }
        }
        .disabled(model.mainlineActivity != nil)
    }

    private func stepButton(_ key: String, symbol: String, step: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: symbol) }
            .help(text(key))
            .accessibilityLabel(Text("\(step), \(text(key))"))
    }
}

struct ShortcutOptions: View {
    @ObservedObject var model: SettingsModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(model.text("When to show")).font(.headline)
            Picker(model.text("When to show"), selection: Binding(get: { model.trigger }, set: model.setTrigger)) {
                Text(model.text("On ⌥Space")).tag(HUDTriggerMode.manual)
                Text(model.text("Automatically")).tag(HUDTriggerMode.automatic)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            Detail(model.text(model.trigger == .manual
                ? "Press ⌥Space to slide suggestions above the AI input. They hide after one insert."
                : "Suggestions appear when a supported AI input has focus."))
            Divider()
            Text(model.text("Shortcut mode")).font(.headline)
            Picker(model.text("Shortcut mode"), selection: Binding(get: { model.shortcut }, set: model.setShortcut)) {
                Text(model.text(ShortcutMode.coexist.labelKey)).tag(ShortcutMode.coexist)
                Text(model.text(ShortcutMode.exclusive.labelKey)).tag(ShortcutMode.exclusive)
            }
            .pickerStyle(.radioGroup)
            .labelsHidden()
        }
    }
}

struct PermissionRows: View {
    @ObservedObject var model: SettingsModel
    @Environment(\.colorScheme) private var colorScheme
    private var accent: Color { PromptTabColors.accent(for: colorScheme) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            SettingsCard(spacing: 12) {
                ForEach(PermissionKind.allCases, id: \.self) { kind in
                    let granted = kind.granted(model.permissions)
                    HStack(alignment: .top, spacing: 12) {
                        Image(systemName: granted ? "checkmark.circle.fill" : "circle.dashed")
                            .foregroundStyle(granted ? accent : Color.secondary)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(model.text(kind.title)).font(.headline)
                            Detail(model.text(granted ? "Allowed" : "Permission needed"))
                            Detail(model.text(kind.explanation))
                        }
                        Spacer(minLength: 0)
                        Button(model.text("Open System Settings")) { kind.open() }
                            .accessibilityLabel(Text("\(model.text(kind.title)) — \(model.text("Open System Settings"))"))
                    }
                    if kind == .accessibility { Divider() }
                }
            }
            if model.restartNeeded || !model.permissions.allGranted {
                HStack {
                    Detail(model.text(model.permissions.allGranted ? "Restart Prompt Tab to use the permissions you just enabled."
                        : "After turning on permissions, click Restart Now. Input Monitoring usually takes effect after a restart."))
                    Spacer()
                    Button(model.text("Restart Now"), action: model.restart)
                        .fixedSize()
                }
            }
            if !model.permissions.allGranted {
                Detail(model.text("If Prompt Tab is missing, use + to add the app you opened. If a switch is on but access is still missing after a restart, an update may have left an old entry. Select Prompt Tab, click −, then add it again and click Restart Now."))
            }
        }
    }
}

struct SettingsCard<Content: View>: View {
    var spacing: CGFloat = 10
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: spacing) { content }
            .padding(13)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
            .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(.secondary.opacity(0.16)) }
    }
}

struct Detail: View {
    let value: String
    init(_ value: String) { self.value = value }
    var body: some View {
        Text(value).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
}

struct WindowHeading: View {
    let title: String
    var subtitle: String? = nil
    var size: CGFloat = 27

    init(_ title: String, subtitle: String? = nil, size: CGFloat = 27) {
        self.title = title
        self.subtitle = subtitle
        self.size = size
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(.system(size: size, weight: .semibold)).accessibilityAddTraits(.isHeader)
            if let subtitle { Detail(subtitle) }
        }
    }
}
