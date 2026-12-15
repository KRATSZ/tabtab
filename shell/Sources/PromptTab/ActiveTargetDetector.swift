import AppKit
import ApplicationServices
import Carbon
import ProcessProbe
import os

package enum RepositorySource: String, Codable {
    case terminal, window, session, sessionUnlocated

    var title: String {
        switch self {
        case .terminal: return "Terminal working directory"
        case .window: return "Window title or document"
        case .session: return "Session"
        case .sessionUnlocated: return "Unresolved session, showing workspace"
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
    package let repo: String
    let frame: CGRect
    /// Frame of the focused input element, in AX (top-left origin) coordinates.
    /// Nil when the app does not expose one; the HUD then falls back to the window.
    let inputFrame: CGRect?
    let acceptsPaste: Bool
    let secureInput: Bool
    let terminalSession: TTYSession?
    package let repositorySource: RepositorySource
    package let appBundle: String
    package let windowTitle: String
    /// Pure session title with the app suffix removed, when the title carries one.
    package let sessionTitle: String?
    package let sessionKey: String

    package init(
        pid: pid_t, window: AXUIElement, focus: AXUIElement?, repo: String, frame: CGRect,
        acceptsPaste: Bool, secureInput: Bool, terminalSession: TTYSession?, repositorySource: RepositorySource? = nil,
        inputFrame: CGRect? = nil, appBundle: String = "", windowTitle: String = "", sessionTitle: String? = nil,
        sessionKey: String? = nil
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
        self.repositorySource = repositorySource ?? (terminalSession == nil ? .window : .terminal)
        self.appBundle = appBundle
        self.windowTitle = windowTitle
        self.sessionTitle = sessionTitle
        self.sessionKey =
            sessionKey
            ?? Self.makeSessionKey(
                appBundle: appBundle, windowTitle: windowTitle, sessionTitle: sessionTitle,
                terminalSession: terminalSession, windowIdentifier: Self.windowIdentifier(window))
    }

    package func projectLabel(_ text: AppText) -> String {
        let repoName = URL(fileURLWithPath: repo).lastPathComponent
        if repositorySource == .sessionUnlocated {
            return "\(text("Session not identified")) · \(repoName)"
        }
        guard let sessionTitle, sessionTitle.caseInsensitiveCompare(repoName) != .orderedSame else { return repoName }
        return "\(sessionTitle) · \(repoName)"
    }

    package var contextSessionKey: String? {
        guard repositorySource == .sessionUnlocated else { return sessionKey }
        guard appBundle == TargetPolicy.codex else { return nil }
        // Keep a live draft scoped to its window and title even when the transcript couldn't be identified.
        return "\(appBundle)|unresolved-\(pid)-\(Self.windowIdentifier(window))-\(String(windowTitle.hashValue, radix: 16))"
    }

    /// `bundle|session` — one repo can host many sessions, and one session exists in one app only.
    package static func makeSessionKey(
        appBundle: String, windowTitle: String, sessionTitle: String?, terminalSession: TTYSession?,
        windowIdentifier: String
    ) -> String {
        let identity: String
        if let sessionTitle, !sessionTitle.isEmpty {
            identity = sessionTitle
        } else if let terminalSession {
            identity = terminalSession.fingerprint
        } else if !windowTitle.isEmpty {
            identity = windowTitle
        } else {
            identity = windowIdentifier
        }
        // The key travels to the engine as an opaque string, so it must survive its validation.
        return sanitizedKeyPart(appBundle) + "|" + sanitizedKeyPart(identity)
    }

    private static func sanitizedKeyPart(_ value: String) -> String {
        let controls = CharacterSet.controlCharacters
        let cleaned = String(String.UnicodeScalarView(value.unicodeScalars.filter { !controls.contains($0) }))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return String(cleaned.prefix(DesktopWorkspaces.sessionTitleLimit))
    }

    /// Windows are compared with `CFEqual`, so `CFHash` gives a stable fallback identity.
    package static func windowIdentifier(_ window: AXUIElement) -> String {
        "window-" + String(CFHash(window), radix: 16)
    }

    package func sameSwitch(as other: ActiveTarget) -> Bool {
        pid == other.pid && repo == other.repo && sessionKey == other.sessionKey && appBundle == other.appBundle
            && contextSessionKey == other.contextSessionKey && CFEqual(window, other.window)
            && terminalSession == other.terminalSession
    }

    package func sameDestination(as other: ActiveTarget) -> Bool {
        sameSwitch(as: other) && sameFocus(as: other)
    }

    func precedingDraftText() -> (text: String, selecting: Bool)? {
        // If the last UTF-16 unit is half of a surrogate pair, ask for both units.
        textBeforeCursor(utf16Length: 1) ?? textBeforeCursor(utf16Length: 2)
    }

    // Terminal AX ranges can refer to scrollback, not the agent's composer.
    func textBeforeCursor(utf16Length: Int) -> (text: String, selecting: Bool)? {
        guard terminalSession == nil, let focus, let selection = AXRead.selectedRange(focus) else { return nil }
        if selection.length > 0 { return ("", true) }
        let length = min(utf16Length, selection.location)
        return AXRead.text(focus, in: NSRange(location: selection.location - length, length: length)).map {
            ($0, false)
        }
    }

    private func sameFocus(as other: ActiveTarget) -> Bool {
        guard let focus, let otherFocus = other.focus else { return focus == nil && other.focus == nil }
        return CFEqual(focus, otherFocus)
    }
}

/// Hard limits for the optional viewport read: cheap, bounded, and never on the main thread.
private enum ViewportLimits {
    static let textLimit = 1200
    static let refreshInterval: TimeInterval = 1.5
    static let budget: TimeInterval = 0.5
    static let messagingTimeout: Float = 0.15
    static let elementLimit = 24
    static let pieceLimit = 8
}

package enum SessionSwitch {
    package static func isSwitch(from previous: ActiveTarget?, to current: ActiveTarget?) -> Bool {
        previous?.pid != current?.pid || previous?.repo != current?.repo || previous?.sessionKey != current?.sessionKey
            || previous?.appBundle != current?.appBundle || previous?.contextSessionKey != current?.contextSessionKey
    }
}

@MainActor
package final class ActiveTargetDetector {
    private let summonLog = Logger(subsystem: "com.prompttab.app", category: "Summon")
    private var policy: TargetPolicy
    private var configuredRepos: [String]
    private let defaults: UserDefaults
    private var memory: [String: [String]] = [:]
    private struct WorkspaceCacheEntry {
        let updated: TimeInterval
        let title: String?
        let lastSynchronousRefresh: TimeInterval?
        let storeSignature: String?
        let values: [DesktopWorkspace]
    }
    private var desktopWorkspaces: [String: WorkspaceCacheEntry] = [:]
    private var loadingWorkspaces: Set<String> = []
    private let workspaceHome: URL
    private let workspaceClock: () -> TimeInterval

    init(
        config: ShellConfig, defaults: UserDefaults = .standard,
        workspaceHome: URL = FileManager.default.homeDirectoryForCurrentUser,
        workspaceClock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    ) {
        self.defaults = defaults
        self.workspaceHome = workspaceHome
        self.workspaceClock = workspaceClock
        policy = Self.policy(config)
        configuredRepos = config.repositories ?? []
    }

    package convenience init(workspaceHome: URL, workspaceClock: @escaping () -> TimeInterval) {
        self.init(config: ShellConfig(), workspaceHome: workspaceHome, workspaceClock: workspaceClock)
    }

    package convenience init(configuredRepos: [String], workspaceHome: URL,
                              workspaceClock: @escaping () -> TimeInterval) {
        var config = ShellConfig()
        config.repositories = configuredRepos
        self.init(config: config, workspaceHome: workspaceHome, workspaceClock: workspaceClock)
    }

    private static func policy(_ config: ShellConfig) -> TargetPolicy {
        TargetPolicy(desktopBundles: config.desktopBundleIDs.map(Set.init) ?? TargetPolicy.desktopDefaults,
                     terminalBundles: config.terminalBundleIDs.map(Set.init) ?? TargetPolicy.terminalBundles)
    }

    func configure(_ config: ShellConfig) {
        policy = Self.policy(config)
        configuredRepos = config.repositories ?? []
    }

    func focusedWindowFrame(pid: pid_t) -> CGRect? {
        guard AXIsProcessTrusted() else { return nil }
        guard let window: AXUIElement = AXRead.attribute(AXRead.application(pid), kAXFocusedWindowAttribute) else { return nil }
        return elementFrame(window)
    }

    func watchedApplication() -> NSRunningApplication? {
        watchedApplication(in: NSWorkspace.shared.frontmostApplication)
    }

    func watchedApplication(in candidate: NSRunningApplication?) -> NSRunningApplication? {
        guard AXIsProcessTrusted(), let app = candidate,
            let bundle = app.bundleIdentifier,
            policy.desktopBundles.contains(bundle) || policy.enabledTerminalBundles.contains(bundle)
        else { return nil }
        return app
    }

    private struct ViewportRead: @unchecked Sendable {
        let pid: pid_t
        let window: AXUIElement
        let focus: AXUIElement?
        let secure: Bool
        let excludesComposer: Bool
    }

    private var viewportCache: (sessionKey: String, readAt: TimeInterval, value: String?)?
    private var readingViewport = false

    /// Cached tail of the readable text. A stale entry is refreshed on a background queue so the
    /// 0.35 s UI tick never waits on another app, and reads happen at most once per 1.5 s per session.
    func viewportText(for target: ActiveTarget) -> String? {
        // Terminals expose scrollback, not a conversation; their context comes from the repo itself.
        guard !target.secureInput, target.terminalSession == nil else { return nil }
        let now = ProcessInfo.processInfo.systemUptime
        let sessionKey = target.contextSessionKey ?? target.sessionKey
        let cached = viewportCache.flatMap { $0.sessionKey == sessionKey ? $0 : nil }
        guard cached.map({ now - $0.readAt >= ViewportLimits.refreshInterval }) ?? true else { return cached?.value }
        guard !readingViewport else { return cached?.value }
        readingViewport = true
        let request = ViewportRead(
            pid: target.pid, window: target.window, focus: target.focus, secure: target.secureInput,
            excludesComposer: DesktopDraft.isTarget(target))
        DispatchQueue.global(qos: .utility).async {
            let value = Self.readViewportText(request)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.readingViewport = false
                self.viewportCache = (sessionKey, ProcessInfo.processInfo.systemUptime, value)
            }
        }
        return cached?.value
    }

    /// Reads the tail of the last text region exposed by the focused window.
    /// Bounded by element count and a hard wall-clock budget, with a short AX messaging timeout.
    nonisolated private static func readViewportText(_ request: ViewportRead) -> String? {
        let limits = ViewportLimits.self
        guard request.pid > 0, request.pid != getpid(), !request.secure, !IsSecureEventInputEnabled() else {
            return nil
        }
        let budget = AXRead.Budget(deadline: ProcessInfo.processInfo.systemUptime + limits.budget, timeout: limits.messagingTimeout)
        AXUIElementSetMessagingTimeout(request.window, limits.messagingTimeout)
        var candidates: [AXUIElement] = []
        if let focus = request.focus, !request.excludesComposer {
            AXUIElementSetMessagingTimeout(focus, limits.messagingTimeout)
            candidates.append(focus)
        }
        // One level below the window reaches a chat view's newest message without a deep AX walk.
        if let children: [AXUIElement] = AXRead.attribute(request.window, kAXChildrenAttribute) {
            candidates.append(contentsOf: children.prefix(limits.elementLimit))
        }
        if request.excludesComposer {
            guard let focus = request.focus,
                let chain = composerChain(from: focus, to: request.window, budget: budget)
            else { return nil }
            candidates = DesktopDraft.excludingComposer(from: candidates, chain: chain, equal: CFEqual)
        }
        var pieces: [String] = []
        for element in candidates {
            guard budget.prepare(element) else { break }
            if let piece = viewportPiece(element) { pieces.append(piece) }
        }
        guard !pieces.isEmpty else { return nil }
        let joined = pieces.suffix(limits.pieceLimit).joined(separator: "\n")
        return String(joined.suffix(limits.textLimit))
    }

    nonisolated private static func viewportPiece(_ element: AXUIElement) -> String? {
        guard let role: String = AXRead.attribute(element, kAXRoleAttribute),
            [kAXTextAreaRole, kAXTextFieldRole, kAXStaticTextRole].contains(role),
            (AXRead.attribute(element, kAXSubroleAttribute) as String?) != kAXSecureTextFieldSubrole,
            let value: String = AXRead.attribute(element, kAXValueAttribute), !value.isEmpty
        else { return nil }
        let controls = CharacterSet.controlCharacters
        let sanitized = String(String.UnicodeScalarView(value.unicodeScalars.filter {
            !controls.contains($0) || $0.value == 0x0A || $0.value == 0x09
        }))
        let trimmed = sanitized.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// Exclude aggregate text exposed by the composer's ancestor in the window's first level.
    nonisolated private static func composerChain(
        from focus: AXUIElement, to window: AXUIElement, budget: AXRead.Budget
    ) -> [AXUIElement]? {
        var chain = [focus]
        var element = focus
        for _ in 0..<ViewportLimits.elementLimit {
            guard budget.prepare(element),
                let parent: AXUIElement = AXRead.attribute(element, kAXParentAttribute) else { return nil }
            if CFEqual(parent, window) { return chain }
            chain.append(parent)
            element = parent
        }
        return nil
    }

    private struct DraftRead: @unchecked Sendable {
        let pid: pid_t
        let focus: AXUIElement
        let allowEditableGroup: Bool
    }

    func readDraft(for target: ActiveTarget, completion: @escaping @MainActor (String?, TimeInterval) -> Void) {
        guard DesktopDraft.isTarget(target), let focus = target.focus
        else { completion(nil, ProcessInfo.processInfo.systemUptime); return }
        // Destination detection has already identified this element as a chat input.
        let request = DraftRead(pid: target.pid, focus: focus,
                                allowEditableGroup: target.appBundle == TargetPolicy.deepSeekHarness
                                    || target.appBundle == TargetPolicy.devin)
        DispatchQueue.global(qos: .userInitiated).async {
            let sampledAt = ProcessInfo.processInfo.systemUptime
            let text = Self.readDraft(request, startedAt: sampledAt)
            DispatchQueue.main.async { completion(text, sampledAt) }
        }
    }

    nonisolated private static func readDraft(_ request: DraftRead, startedAt: TimeInterval) -> String? {
        func isForeground() -> Bool {
            DesktopDraft.isForeground(pid: request.pid,
                frontmostPID: NSWorkspace.shared.frontmostApplication?.processIdentifier,
                secureEventInput: IsSecureEventInputEnabled())
        }
        let budget = AXRead.Budget(deadline: startedAt + DesktopDraft.timeLimit, timeout: DesktopDraft.messagingTimeout)
        func canRead() -> Bool { budget.hasTime && isForeground() }
        func isFocused(_ element: AXUIElement) -> Bool {
            canRead() && (AXRead.attribute(element, kAXFocusedAttribute) as Bool?) == true
        }
        var valueReadFailed = false
        let text = DesktopDraft.read(
            composer: request.focus, elementLimit: DesktopDraft.elementLimit, hasTime: canRead, isFocused: isFocused,
            attribute: { element, attribute in
                guard canRead(), budget.prepare(element) else { return nil }
                switch attribute {
                case .value:
                    let result = AXRead.read(element, kAXValueAttribute)
                    if ![.success, .attributeUnsupported, .noValue].contains(result.status) { valueReadFailed = true }
                    return result.value as? String
                case .placeholder: return AXRead.attribute(element, kAXPlaceholderValueAttribute)
                case .role: return AXRead.attribute(element, kAXRoleAttribute)
                }
            }, children: { element, limit in
                canRead() ? budget.children(of: element, limit: limit) : nil
            }, isPlaceholder: { element in
                guard canRead() else { return false }
                return DesktopDraft.hasPlaceholderClass(AXRead.attribute(element, "AXDOMClassList") ?? [])
            }, allowEditableGroup: request.allowEditableGroup)
        // An AX error followed by an empty fallback is insufficient evidence of an empty composer.
        guard let text, !text.isEmpty || !valueReadFailed, isFocused(request.focus), canRead() else { return nil }
        return text
    }

    func current() -> ActiveTarget? {
        current(in: watchedApplication())
    }

    func current(in app: NSRunningApplication?, tracingSummon: Bool = false, onSecureFocus: () -> Void = {}) -> ActiveTarget? {
        guard let app, let bundle = app.bundleIdentifier else { return nil }
        return current(in: app, bundle: bundle, tracingSummon: tracingSummon, onSecureFocus: onSecureFocus)
    }

    private struct Destination {
        let repo: String
        let source: RepositorySource
        let acceptsPaste: Bool
        var terminalSession: TTYSession?
    }

    private func current(
        in app: NSRunningApplication, bundle: String, tracingSummon: Bool, onSecureFocus: () -> Void
    ) -> ActiveTarget? {
        let pid = app.processIdentifier
        let root = AXRead.application(pid)
        let codex = bundle == TargetPolicy.codex
        guard let window: AXUIElement = AXRead.attribute(root, kAXFocusedWindowAttribute) else {
            if tracingSummon { summonLog.notice("AX no focused window bundle=\(bundle, privacy: .public) pid=\(pid)") }
            return nil
        }
        if codex { AXUIElementSetMessagingTimeout(window, 0.08) }
        guard let frame = elementFrame(window) else {
            if tracingSummon { summonLog.notice("AX no window frame bundle=\(bundle, privacy: .public) pid=\(pid)") }
            return nil
        }
        let focus: AXUIElement? = AXRead.attribute(root, kAXFocusedUIElementAttribute)
        if codex, let focus { AXUIElementSetMessagingTimeout(focus, 0.08) }
        let role: String? = focus.flatMap { AXRead.attribute($0, kAXRoleAttribute) }
        let secureFocus = IsSecureEventInputEnabled() ? true : isSecureFocus(focus, role: role)
        if secureFocus == true { onSecureFocus() }
        // Missing AX information still prevents insertion, but does not establish secure input.
        let secure = secureFocus != false
        let title: String = AXRead.attribute(window, kAXTitleAttribute) ?? ""
        let document: String? = AXRead.attribute(window, kAXDocumentAttribute)
        let terminal = TargetPolicy.terminalBundles.contains(bundle)
        let destination = terminal
            ? terminalDestination(pid: pid, bundle: bundle, root: root, focus: focus, window: window, role: role, secure: secure)
            : desktopDestination(bundle: bundle, document: document, title: title,
                                 focus: focus, window: window, role: role, secure: secure, tracingSummon: tracingSummon)
        if tracingSummon {
            summonLog.notice("AX bundle=\(bundle, privacy: .public) pid=\(pid) focusNil=\(focus == nil) role=\(role ?? "-", privacy: .public) secure=\(secure) destinationNil=\(destination == nil) acceptsPaste=\(destination?.acceptsPaste == true) windowFrame=\(NSStringFromRect(frame), privacy: .public)")
        }
        guard let destination else { return nil }
        let inputFrame = inputFrame(focus, role: role, within: frame, acceptsPaste: destination.acceptsPaste)
        return ActiveTarget(
            pid: pid, window: window, focus: focus, repo: destination.repo, frame: frame,
            acceptsPaste: destination.acceptsPaste, secureInput: secure, terminalSession: destination.terminalSession,
            repositorySource: destination.source, inputFrame: inputFrame, appBundle: bundle, windowTitle: title,
            sessionTitle: terminal ? nil : DesktopWorkspaces.sessionTitle(windowTitle: title, bundle: bundle))
    }

    private func inputFrame(_ focus: AXUIElement?, role: String?, within window: CGRect, acceptsPaste: Bool) -> CGRect? {
        guard let role, [kAXTextFieldRole, kAXTextAreaRole, kAXScrollAreaRole].contains(role)
                || (role == kAXGroupRole && acceptsPaste),
            let focus, let frame = elementFrame(focus),
            window.intersects(frame), frame.width >= 80, frame.height >= 12 else { return nil }
        return frame
    }

    private func desktopDestination(
        bundle: String, document: String?, title: String, focus: AXUIElement?, window: AXUIElement,
        role: String?, secure: Bool, tracingSummon: Bool
    ) -> Destination? {
        let chatOnly = DesktopInputPolicy.requiresChatFocus(bundle)
        guard policy.kind(bundle: bundle, foregroundCommand: nil) == .desktop else { return nil }
        let acceptsPaste = !secure && isAIInput(bundle, focus: focus, role: role, window: window)
        if tracingSummon {
            summonLog.notice("AX composer bundle=\(bundle, privacy: .public) chatOnly=\(chatOnly) accepted=\(acceptsPaste)")
        }
        guard !chatOnly || acceptsPaste,
            let (repo, source) = desktopRepo(document: document, title: title, bundle: bundle)
        else { return nil }
        if !chatOnly { remember(repo, for: bundle) }
        return Destination(repo: repo, source: source, acceptsPaste: acceptsPaste)
    }

    private func terminalDestination(
        pid: pid_t, bundle: String, root: AXUIElement, focus: AXUIElement?, window: AXUIElement,
        role: String?, secure: Bool
    ) -> Destination? {
        let windows: [AXUIElement] = AXRead.attribute(root, kAXWindowsAttribute) ?? []
        // Without an explicit TTY, selecting a session requires a single window and descendant TTY.
        let tty = focusedTTY(focus, window: window) ?? focusedTTY(window, window: window)
        guard let session = Self.foregroundSession(
                hostPID: pid, bundle: bundle, windowCount: windows.count, focusedTTY: tty, policy: policy),
            let cwd = Self.processString(pid_t(session.processGroup), pt_cwd),
            let repo = Self.repoRoot(cwd), stillForeground(session)
        else { return nil }
        remember(repo, for: "terminal")
        let acceptsPaste = !secure && (role == kAXTextAreaRole || role == kAXScrollAreaRole)
        return Destination(repo: repo, source: .terminal, acceptsPaste: acceptsPaste, terminalSession: session)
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
                guard let value: String = AXRead.attribute(current, key) else { continue }
                let path = URL(string: value).flatMap { $0.isFileURL ? $0.path : nil } ?? value
                let device = path.withCString(pt_tty_device)
                if device != 0 { return device }
            }
            if CFEqual(current, window) { break }
            cursor = AXRead.attribute(current, kAXParentAttribute)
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

    private func cachedDesktopWorkspaces(for bundle: String, title: String? = nil) -> [DesktopWorkspace]? {
        let cached = desktopWorkspaces[bundle]
        let now = workspaceClock()
        let signature = bundle == TargetPolicy.codex
            ? DesktopWorkspaces.codexStoreSignature(home: workspaceHome)
            : nil
        let storeChanged = signature != cached?.storeSignature
        if let title, (title != cached?.title || storeChanged),
           (storeChanged || now - (cached?.lastSynchronousRefresh ?? -.infinity) >= 1) {
            let values = DesktopWorkspaces.read(bundle: bundle, home: workspaceHome)
            desktopWorkspaces[bundle] = WorkspaceCacheEntry(
                updated: workspaceClock(), title: title, lastSynchronousRefresh: now,
                storeSignature: signature, values: values)
            return values
        }
        if (cached == nil || now - (cached?.updated ?? 0) > 5), loadingWorkspaces.insert(bundle).inserted {
            let home = workspaceHome
            let expectedSignature = signature
            DispatchQueue.global(qos: .utility).async {
                let values = DesktopWorkspaces.read(bundle: bundle, home: home)
                let completedSignature = bundle == TargetPolicy.codex
                    ? DesktopWorkspaces.codexStoreSignature(home: home)
                    : nil
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.loadingWorkspaces.remove(bundle)
                    // A synchronous refresh for a different title can finish while this read is in flight.
                    let cacheStillMatches: Bool
                    if let cached {
                        cacheStillMatches = self.desktopWorkspaces[bundle]?.lastSynchronousRefresh == cached.lastSynchronousRefresh
                            && self.desktopWorkspaces[bundle]?.storeSignature == expectedSignature
                    } else {
                        cacheStillMatches = self.desktopWorkspaces[bundle] == nil
                    }
                    guard cacheStillMatches, completedSignature == expectedSignature
                    else { return }
                    self.desktopWorkspaces[bundle] = WorkspaceCacheEntry(
                        updated: self.workspaceClock(), title: cached?.title,
                        lastSynchronousRefresh: cached?.lastSynchronousRefresh,
                        storeSignature: expectedSignature, values: values)
                }
            }
        }
        return cached?.values
    }

    package func desktopRepo(
        document: String?, title: String, bundle: String
    ) -> (repo: String, repositorySource: RepositorySource)? {
        if DesktopInputPolicy.requiresChatFocus(bundle) {
            if let direct = DesktopWorkspaces.directRepo(document: document, title: title, bundle: bundle) {
                if bundle == TargetPolicy.codex {
                    // A document path proves the project, not the conversation.
                    // Keep project-only context when the title is missing,
                    // ambiguous, or belongs to another project.
                    let sessions = cachedDesktopWorkspaces(for: bundle, title: title) ?? []
                    let source: RepositorySource = DesktopWorkspaces.matchingRepo(
                        title: title, candidates: sessions, bundle: bundle) == direct ? .window : .sessionUnlocated
                    return (direct, source)
                }
                return (direct, .window)
            }
            if bundle == TargetPolicy.codex {
                let sessions = cachedDesktopWorkspaces(for: bundle, title: title) ?? []
                if let match = DesktopWorkspaces.matchingRepo(title: title, candidates: sessions, bundle: bundle) {
                    return (match, .window)
                }
                // A recent workspace is not evidence for the current Codex
                // conversation.  Returning it here mixes projects when the
                // title is new, empty, or stale.  Let the caller fail closed;
                // an explicit project choice remains available from the menu.
                return nil
            }
            guard let sessions = cachedDesktopWorkspaces(for: bundle, title: title) else { return nil }
            let configured = DesktopWorkspaces.configured(configuredRepos)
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

    private func isSecureFocus(_ focus: AXUIElement?, role: String?) -> Bool? {
        guard let focus, let role else { return nil }
        if role == kAXSecureTextFieldSubrole { return true }
        let (status, value) = AXRead.read(focus, kAXSubroleAttribute)
        switch status {
        case .success:
            return (value as? String).map { $0 == kAXSecureTextFieldSubrole }
        case .attributeUnsupported, .noValue: return false
        default: return nil
        }
    }

    private func isAIInput(_ bundle: String, focus: AXUIElement?, role: String?, window: AXUIElement) -> Bool {
        let strict = DesktopInputPolicy.requiresChatFocus(bundle)
        let codex = bundle == TargetPolicy.codex
        guard let focus, let role, DesktopInputPolicy.textRoles.contains(role)
                || (strict && !codex && role == kAXGroupRole) else { return false }
        var cursor: AXUIElement? = focus
        var remaining = codex ? 12 : DesktopInputPolicy.composerAncestorLimit + 1
        let chain = AnySequence<DesktopFocus> {
            AnyIterator {
                guard remaining > 0, let element = cursor, !CFEqual(element, window) else { return nil }
                remaining -= 1
                if strict { AXUIElementSetMessagingTimeout(element, 0.08) }
                let isFocus = CFEqual(element, focus)
                let elementRole: String? = isFocus ? role : (strict ? AXRead.attribute(element, kAXRoleAttribute) : nil)
                if strict && !codex && elementRole == "AXWebArea" { return nil }
                cursor = AXRead.attribute(element, kAXParentAttribute)
                if codex {
                    return DesktopFocus(
                        role: elementRole, subrole: isFocus ? AXRead.attribute(element, kAXSubroleAttribute) : nil,
                        domClasses: AXRead.attribute(element, "AXDOMClassList") ?? [])
                }
                return DesktopFocus(
                    role: elementRole, subrole: strict ? AXRead.attribute(element, kAXSubroleAttribute) : nil,
                    identifier: AXRead.attribute(element, kAXIdentifierAttribute),
                    description: AXRead.attribute(element, kAXDescriptionAttribute),
                    placeholder: AXRead.attribute(element, kAXPlaceholderValueAttribute),
                    title: AXRead.attribute(element, kAXTitleAttribute),
                    domClasses: strict ? AXRead.attribute(element, "AXDOMClassList") ?? [] : [],
                    domIdentifier: strict ? AXRead.attribute(element, "AXDOMIdentifier") : nil,
                    editableGroup: isFocus && role == kAXGroupRole && (
                        (AXRead.attribute(element, "AXEditable") as Bool?) == true || AXRead.selectedRange(element) != nil))
            }
        }
        return DesktopInputPolicy.accepts(bundle, chain: chain)
    }

    private func elementFrame(_ element: AXUIElement) -> CGRect? {
        guard let position: CFTypeRef = AXRead.attribute(element, kAXPositionAttribute),
            let size: CFTypeRef = AXRead.attribute(element, kAXSizeAttribute),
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
