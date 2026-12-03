import AppKit
import ApplicationServices
import Carbon
import ProcessProbe

enum RepositorySource: String, Codable {
    case terminal, window, session

    var title: String {
        switch self {
        case .terminal: return "Terminal working directory"
        case .window: return "Window title or document"
        case .session: return "Session"
        }
    }
}

struct RecentRepository: Codable, Equatable, Identifiable {
    let path: String
    let source: RepositorySource
    var id: String { path }

    static let defaultsKey = "PromptTab.recentRepositories"

    static func load(_ defaults: UserDefaults) -> [Self] {
        guard let data = defaults.data(forKey: defaultsKey) else { return [] }
        return (try? JSONDecoder().decode([Self].self, from: data)) ?? []
    }

    static func record(_ item: Self, in defaults: UserDefaults) -> [Self] {
        let existing = load(defaults)
        guard existing.first != item else { return existing }
        let updated = [item] + existing.filter { $0.path != item.path }.prefix(11)
        defaults.set(try? JSONEncoder().encode(updated), forKey: defaultsKey)
        return updated
    }
}

package struct ActiveTarget {
    let pid: pid_t
    let window: AXUIElement
    let focus: AXUIElement?
    let repo: String
    let frame: CGRect
    /// Frame of the focused input element, in AX (top-left origin) coordinates.
    /// Nil when the app does not expose one; the HUD then falls back to the window.
    let inputFrame: CGRect?
    let acceptsPaste: Bool
    let secureInput: Bool
    let terminalSession: TTYSession?
    let repositorySource: RepositorySource

    package init(
        pid: pid_t, window: AXUIElement, focus: AXUIElement?, repo: String, frame: CGRect,
        acceptsPaste: Bool, secureInput: Bool, terminalSession: TTYSession?, inputFrame: CGRect? = nil
    ) {
        self.init(pid: pid, window: window, focus: focus, repo: repo, frame: frame, acceptsPaste: acceptsPaste,
                  secureInput: secureInput, terminalSession: terminalSession,
                  repositorySource: terminalSession == nil ? .window : .terminal, inputFrame: inputFrame)
    }

    init(
        pid: pid_t, window: AXUIElement, focus: AXUIElement?, repo: String, frame: CGRect,
        acceptsPaste: Bool, secureInput: Bool, terminalSession: TTYSession?, repositorySource: RepositorySource,
        inputFrame: CGRect? = nil
    ) {
        self.pid = pid
        self.window = window
        self.focus = focus
        self.repo = repo
        self.frame = frame
        self.inputFrame = inputFrame
        self.acceptsPaste = acceptsPaste
        self.secureInput = secureInput
        self.terminalSession = terminalSession
        self.repositorySource = repositorySource
    }

    func sameSwitch(as other: ActiveTarget) -> Bool {
        pid == other.pid && repo == other.repo && CFEqual(window, other.window) && terminalSession == other.terminalSession
    }

    func sameDestination(as other: ActiveTarget) -> Bool {
        sameSwitch(as: other) && sameFocus(as: other)
    }

    // Terminal AX ranges can refer to scrollback, not the agent's composer.
    func textBeforeCursor(utf16Length: Int) -> (text: String, selecting: Bool)? {
        guard terminalSession == nil, let focus else { return nil }
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(focus, kAXSelectedTextRangeAttribute as CFString, &raw) == .success,
            let raw, CFGetTypeID(raw) == AXValueGetTypeID()
        else { return nil }
        var range = CFRange()
        guard AXValueGetValue(raw as! AXValue, .cfRange, &range), range.location >= 0, range.length >= 0 else {
            return nil
        }
        if range.length > 0 { return ("", true) }
        let length = min(utf16Length, range.location)
        if length == 0 { return ("", false) }
        var requested = CFRange(location: range.location - length, length: length)
        guard let encoded = AXValueCreate(.cfRange, &requested) else { return nil }
        var text: CFTypeRef?
        guard
            AXUIElementCopyParameterizedAttributeValue(
                focus, kAXStringForRangeParameterizedAttribute as CFString,
                encoded, &text) == .success,
            let text = text as? String
        else { return nil }
        return (text, false)
    }

    private func sameFocus(as other: ActiveTarget) -> Bool {
        guard let focus, let otherFocus = other.focus else { return focus == nil && other.focus == nil }
        return CFEqual(focus, otherFocus)
    }
}

@MainActor
final class ActiveTargetDetector {
    private var policy: TargetPolicy
    private var configuredRepos: [String]
    private let defaults: UserDefaults
    private var memory: [String: [String]] = [:]
    private var desktopWorkspaces: [String: (updated: TimeInterval, values: [DesktopWorkspace])] = [:]
    private var loadingWorkspaces: Set<String> = []

    init(config: ShellConfig, defaults: UserDefaults = .standard) {
        self.defaults = defaults
        policy = Self.policy(config)
        configuredRepos = config.repositories ?? []
    }

    private static func policy(_ config: ShellConfig) -> TargetPolicy {
        TargetPolicy(desktopBundles: config.desktopBundleIDs.map(Set.init) ?? TargetPolicy.desktopDefaults,
                     terminalBundles: config.terminalBundleIDs.map(Set.init) ?? TargetPolicy.terminalBundles)
    }

    func configure(_ config: ShellConfig) {
        policy = Self.policy(config)
        configuredRepos = config.repositories ?? []
    }

    func watchedApplication() -> NSRunningApplication? {
        guard AXIsProcessTrusted(),
            let app = NSWorkspace.shared.frontmostApplication,
            let bundle = app.bundleIdentifier,
            policy.desktopBundles.contains(bundle) || policy.enabledTerminalBundles.contains(bundle)
        else { return nil }
        return app
    }

    func current() -> ActiveTarget? {
        guard let app = watchedApplication(), let bundle = app.bundleIdentifier else { return nil }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.08)
        guard let window: AXUIElement = attribute(root, kAXFocusedWindowAttribute),
            let frame = elementFrame(window)
        else { return nil }
        let focus: AXUIElement? = attribute(root, kAXFocusedUIElementAttribute)
        let role: String? = focus.flatMap { attribute($0, kAXRoleAttribute) }
        // Anchor the HUD to a real text input, not to a web view that fills the window.
        let textRole = role.map { [kAXTextFieldRole, kAXTextAreaRole, kAXScrollAreaRole].contains($0) } ?? false
        let inputFrame = textRole ? focus.flatMap { elementFrame($0) }.flatMap {
            frame.intersects($0) && $0.width >= 80 && $0.height >= 12 ? $0 : nil
        } : nil
        let secureInput = IsSecureEventInputEnabled() || isSecureFocus(focus, role: role)
        let title: String = attribute(window, kAXTitleAttribute) ?? ""
        let document: String? = attribute(window, kAXDocumentAttribute)

        if TargetPolicy.terminalBundles.contains(bundle) {
            let windows: [AXUIElement] = attribute(root, kAXWindowsAttribute) ?? []
            guard
                let session = foregroundSession(
                    pid: app.processIdentifier, bundle: bundle, windowCount: windows.count,
                    focus: focus, window: window),
                let cwd = Self.processString(pid_t(session.processGroup), pt_cwd),
                let repo = Self.repoRoot(cwd),
                stillForeground(session)
            else { return nil }
            remember(repo, for: "terminal")
            let acceptsPaste = !secureInput && (role == kAXTextAreaRole || role == kAXScrollAreaRole)
            return ActiveTarget(
                pid: app.processIdentifier, window: window, focus: focus, repo: repo, frame: frame,
                acceptsPaste: acceptsPaste, secureInput: secureInput, terminalSession: session,
                inputFrame: inputFrame)
        }

        let chatOnly = DesktopInputPolicy.requiresChatFocus(bundle)
        guard policy.kind(bundle: bundle, foregroundCommand: nil) == .desktop,
            !chatOnly || (!secureInput && isAIInput(bundle, focus: focus, role: role, window: window)),
            let (repo, source) = desktopRepo(document: document, title: title, bundle: bundle)
        else { return nil }
        if !chatOnly { remember(repo, for: bundle) }
        return ActiveTarget(
            pid: app.processIdentifier, window: window, focus: focus, repo: repo, frame: frame,
            acceptsPaste: !secureInput && (chatOnly || isAIInput(bundle, focus: focus, role: role, window: window)),
            secureInput: secureInput, terminalSession: nil, repositorySource: source, inputFrame: inputFrame)
    }

    private func foregroundSession(
        pid: pid_t, bundle: String, windowCount: Int, focus: AXUIElement?, window: AXUIElement
    ) -> TTYSession? {
        // An explicit AX TTY wins. Otherwise a single window and single descendant TTY are required.
        let focused = focusedTTY(focus, window: window) ?? focusedTTY(window, window: window)
        return Self.foregroundSession(hostPID: pid, bundle: bundle, windowCount: windowCount,
                                      focusedTTY: focused, policy: policy)
    }

    static func foregroundSession(
        hostPID: pid_t, bundle: String, windowCount: Int, focusedTTY: UInt32?, policy: TargetPolicy
    ) -> TTYSession? {
        var buffer: UnsafeMutablePointer<PTProcess>?
        let count = pt_processes(&buffer)
        guard let buffer else { return nil }
        defer { free(buffer) }
        let processes = Array(UnsafeBufferPointer(start: buffer, count: count))
        let parents = Dictionary(processes.map { ($0.pid, $0.parent) }, uniquingKeysWith: { first, _ in first })
        let sessions = processes.compactMap { process -> TTYSession? in
            guard process.tty != 0 && process.tty != UInt32.max else { return nil }
            var ancestor = process.parent
            var visited = Set<pid_t>()
            while ancestor > 1 && visited.insert(ancestor).inserted {
                if ancestor == hostPID {
                    return TTYSession(device: process.tty, processGroup: process.foreground)
                }
                ancestor = parents[ancestor] ?? 0
            }
            return nil
        }

        guard let session = TTYSession.select(sessions, focusedTTY: focusedTTY, windowCount: windowCount) else {
            return nil
        }
        let members = processes.filter { $0.group == session.processGroup && $0.tty == session.device }
        guard members.contains(where: { $0.pid == pid_t(session.processGroup) }) else { return nil }
        let commands = members.map { processString($0.pid, pt_command) }
        return policy.acceptsForegroundGroup(bundle: bundle, commands: commands) ? session : nil
    }

    private func focusedTTY(_ element: AXUIElement?, window: AXUIElement) -> UInt32? {
        var cursor = element
        for _ in 0..<10 {
            guard let current = cursor else { break }
            for key in [kAXDocumentAttribute, kAXIdentifierAttribute] {
                guard let value: String = attribute(current, key) else { continue }
                let path = URL(string: value).flatMap { $0.isFileURL ? $0.path : nil } ?? value
                let device = path.withCString(pt_tty_device)
                if device != 0 { return device }
            }
            if CFEqual(current, window) { break }
            cursor = attribute(current, kAXParentAttribute)
        }
        return nil
    }

    private func stillForeground(_ session: TTYSession) -> Bool {
        var process = PTProcess()
        return pt_process(pid_t(session.processGroup), &process) != 0 && process.group == session.processGroup
            && process.tty == session.device && process.foreground == session.processGroup
    }

    private static func processString(_ pid: pid_t, _ read: (pid_t, UnsafeMutablePointer<CChar>?, Int) -> Int32) -> String? {
        var buffer = [CChar](repeating: 0, count: 4096)
        let result = buffer.withUnsafeMutableBufferPointer { read(pid, $0.baseAddress, $0.count) }
        return result != 0 ? String(validatingUTF8: buffer) : nil
    }

    nonisolated static func repoRoot(_ path: String) -> String? {
        guard path.hasPrefix("/") else { return nil }
        var url = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL
        while true {
            if FileManager.default.fileExists(atPath: url.appendingPathComponent(".git").path) { return url.path }
            if url.path == "/" { return nil }
            url.deleteLastPathComponent()
        }
    }

    private func desktopRepo(document: String?, title: String, bundle: String) -> (String, RepositorySource)? {
        if DesktopInputPolicy.requiresChatFocus(bundle) {
            if let direct = DesktopWorkspaces.directRepo(document: document, title: title, bundle: bundle) {
                return (direct, .window)
            }
            let cached = desktopWorkspaces[bundle]
            let now = ProcessInfo.processInfo.systemUptime
            if (cached == nil || now - (cached?.updated ?? 0) > 5), loadingWorkspaces.insert(bundle).inserted {
                let home = FileManager.default.homeDirectoryForCurrentUser
                DispatchQueue.global(qos: .utility).async {
                    let values = DesktopWorkspaces.read(bundle: bundle, home: home)
                    DispatchQueue.main.async { [weak self] in
                        self?.desktopWorkspaces[bundle] = (ProcessInfo.processInfo.systemUptime, values)
                        self?.loadingWorkspaces.remove(bundle)
                    }
                }
            }
            guard let cached else { return nil }
            let configured = DesktopWorkspaces.configured(configuredRepos)
            let sessions = cached.values
            guard let match = DesktopWorkspaces.matchingRepo(title: title, candidates: sessions + configured, bundle: bundle)
            else { return nil }
            let source: RepositorySource = DesktopWorkspaces.matchingRepo(title: title, candidates: sessions, bundle: bundle) == match
                ? .session : .window
            return (match, source)
        }
        let segments = title.components(separatedBy: " — ").flatMap { $0.components(separatedBy: " - ") }
        for value in [document].compactMap({ $0 }) + segments + [title] {
            let raw = value.trimmingCharacters(in: .whitespacesAndNewlines)
            let expanded = NSString(string: raw).expandingTildeInPath
            let path = URL(string: expanded).flatMap { $0.isFileURL ? $0.path : nil } ?? expanded
            if FileManager.default.fileExists(atPath: path), let repo = Self.repoRoot(path) { return (repo, .window) }
        }
        let history = recent(bundle)
        let candidates = Set(
            (configuredRepos + history + recent("terminal")).compactMap {
                Self.repoRoot(NSString(string: $0).expandingTildeInPath)
            })
        let names = Set(segments.map { $0.trimmingCharacters(in: .whitespaces).lowercased() })
        let matches = candidates.filter { names.contains(URL(fileURLWithPath: $0).lastPathComponent.lowercased()) }
        if matches.count == 1, let match = matches.first { return (match, .window) }
        // An unmatched named project may be a different repo. Reuse history only for generic titles.
        let genericTitles = ["", "codex", "cursor", "new chat"]
        if matches.isEmpty, genericTitles.contains(title.lowercased()), history.count == 1 {
            return history.first.flatMap(Self.repoRoot).map { ($0, .session) }
        }
        return nil
    }

    private func recent(_ key: String) -> [String] {
        if let value = memory[key] { return value }
        let value = defaults.stringArray(forKey: "PromptTab.recent." + key) ?? []
        memory[key] = value
        return value
    }

    private func remember(_ repo: String, for key: String) {
        let old = recent(key)
        guard old.first != repo else { return }
        let updated = Array(([repo] + old.filter { $0 != repo }).prefix(12))
        memory[key] = updated
        defaults.set(updated, forKey: "PromptTab.recent." + key)
    }

    private func isSecureFocus(_ focus: AXUIElement?, role: String?) -> Bool {
        guard let focus, let role else { return true }
        if role == kAXSecureTextFieldSubrole { return true }
        var value: CFTypeRef?
        switch AXUIElementCopyAttributeValue(focus, kAXSubroleAttribute as CFString, &value) {
        case .success:
            guard let subrole = value as? String else { return true }
            return subrole == kAXSecureTextFieldSubrole
        case .attributeUnsupported, .noValue: return false
        default: return true
        }
    }

    private func isAIInput(_ bundle: String, focus: AXUIElement?, role: String?, window: AXUIElement) -> Bool {
        guard let focus, let role, [kAXTextFieldRole, kAXTextAreaRole].contains(role) else { return false }
        let strict = DesktopInputPolicy.requiresChatFocus(bundle)
        var cursor: AXUIElement? = focus
        var remaining = 8
        let chain = AnySequence<DesktopFocus> {
            AnyIterator { [self] in
                guard remaining > 0, let element = cursor, !CFEqual(element, window) else { return nil }
                remaining -= 1
                cursor = attribute(element, kAXParentAttribute)
                return DesktopFocus(
                    role: CFEqual(element, focus) ? role : (strict ? attribute(element, kAXRoleAttribute) : nil),
                    subrole: strict ? attribute(element, kAXSubroleAttribute) : nil,
                    identifier: attribute(element, kAXIdentifierAttribute),
                    description: attribute(element, kAXDescriptionAttribute),
                    placeholder: attribute(element, "AXPlaceholderValue"),
                    title: attribute(element, kAXTitleAttribute))
            }
        }
        return DesktopInputPolicy.accepts(bundle, chain: chain)
    }

    private func attribute<T>(_ element: AXUIElement, _ key: String) -> T? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
        return value as? T
    }

    private func elementFrame(_ element: AXUIElement) -> CGRect? {
        guard let position: CFTypeRef = attribute(element, kAXPositionAttribute),
            let size: CFTypeRef = attribute(element, kAXSizeAttribute),
            CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID()
        else { return nil }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
            AXValueGetValue(size as! AXValue, .cgSize, &dimensions),
            dimensions.width > 0, dimensions.height > 0
        else { return nil }
        return CGRect(origin: point, size: dimensions)
    }
}
