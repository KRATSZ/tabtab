import AppKit
import ServiceManagement
import SwiftUI

enum SettingsPage: String, CaseIterable, Identifiable {
    case general, service, permissions, about
    var id: Self { self }

    var title: String {
        switch self {
        case .general: return "General"
        case .service: return "AI Service"
        case .permissions: return "Permissions"
        case .about: return "About"
        }
    }

    var icon: String {
        switch self {
        case .general: return "gearshape"
        case .service: return "sparkles"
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
        model.refreshLoginStatus()
        let window = settings ?? makeWindow(title: "Settings", size: .init(width: 724, height: 572))
        if settings == nil || page != .general {
            setContent(SettingsView(model: model, page: page), in: window)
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
        case .service: service
        case .permissions: PermissionRows(model: model)
        case .about: about
        }
    }

    private var general: some View {
        VStack(alignment: .leading, spacing: 16) {
            SettingsCard {
                Text(text(GuideCopy.title)).font(.headline)
                ForEach(GuideCopy.steps, id: \.self) { key in Detail(text(key)) }
            }
            if let status = model.loginStatus {
                SettingsCard {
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
            serviceField("Card model", placeholder: "gpt-4o-mini", field: \.model)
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
            Detail(text(GuideCopy.cloud))
        }
    }

    @ViewBuilder
    private var serviceConnection: some View {
        HStack {
            Button(text("Test Connection"), action: model.testConnection)
                .disabled(model.testing || model.savingKey || !model.hasKey)
            if model.testing {
                ProgressView().controlSize(.small)
                Detail(text("Testing connection…"))
            } else if !model.hasKey {
                Label(text(GuideCopy.local), systemImage: "bolt.horizontal.circle")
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

    private var about: some View {
        SettingsCard {
            HStack(spacing: 13) {
                Image(systemName: "text.bubble.fill").font(.system(size: 32)).foregroundStyle(accent)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Prompt Tab").font(.title2.weight(.semibold))
                    Detail(text.format("Version %@", model.version))
                }
            }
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
