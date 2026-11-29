import AppKit
import ApplicationServices
import Darwin

@MainActor
package func runPromptTab() {
    signal(SIGTERM, SIG_IGN)
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let controller = AppController(config: .load())
    app.delegate = controller
    let signalSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    signalSource.setEventHandler {
        RunLoop.main.perform {
            MainActor.assumeIsolated { app.terminate(nil) }
        }
    }
    signalSource.resume()
    withExtendedLifetime((controller, signalSource)) { app.run() }
}

@MainActor
final class AppController: NSObject, NSApplicationDelegate {
    private let text: AppText
    private let configurationIssue: ShellConfig.Issue?
    private let detector: ActiveTargetDetector
    private let engine: EngineClient
    private let permissions = InputPermissions()
    private var permissionStatus = InputPermissions.Status(accessibility: false, inputMonitoring: false)
    private let requestTermination: @MainActor (AppController) -> Void
    private let hud = GhostBarHUD()
    private let input = InputBridge()
    private let injector = TextInjector()
    private var statusItem: NSStatusItem?
    private var timer: Timer?
    private var observer: NSObjectProtocol?
    private var focusObserver: AXObserver?
    private var observedPID: pid_t?
    private var focusContext: Unmanaged<FocusContext>?
    private var paused = UserDefaults.standard.bool(forKey: "PromptTab.paused")

    private final class FocusContext {
        weak var controller: AppController?
        init(_ controller: AppController) { self.controller = controller }
    }
    private var processObserver: DispatchSourceProcess?
    private var target: ActiveTarget?
    private var brief: Brief?
    private var fetching = false
    private var nextFetch = Date.distantPast
    private var terminating = false
    private var engineStatus = "Connecting to engine…"
    private var engineFailed = false
    private var engineConfigurationIssue: String?
    private var cloudEnabled: Bool?
    private var configurationOpenFailed = false
    private var statusSymbol: String?

    init(
        config: ShellConfig, engine: EngineClient? = nil, text: AppText = AppText(),
        requestTermination: @escaping @MainActor (AppController) -> Void = { _ in NSApp.terminate(nil) }
    ) {
        self.text = text
        configurationIssue = config.issue
        detector = ActiveTargetDetector(config: config)
        self.engine = engine ?? EngineClient(config: config)
        self.requestTermination = requestTermination
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard !terminating else { return }
        NSApp.mainMenu = makeMainMenu()
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        statusItem = item
        input.mode = UserDefaults.standard.string(forKey: "PromptTab.shortcut").flatMap(ShortcutMode.init) ?? .coexist
        input.apply = { [weak self] suffix in self?.applyDraft(suffix: suffix) ?? false }
        input.currentTarget = { [weak self] in
            guard let self, !self.terminating else { return nil }
            return self.detector.current()
        }
        input.suggest = { [engine] prefix, repo, reply in engine.suggest(prefix: prefix, repo: repo, completion: reply)
        }
        input.search = { [engine] query, repo, reply in engine.search(query, repo: repo, completion: reply) }
        input.replacePrefix = { [weak self] prompt, count in self?.applyLibrary(prompt, deleting: count) ?? false }
        input.feedback = { [engine] prompt, event, repo, text in
            engine.record(prompt, event: event, repo: repo, text: text)
        }
        input.libraryVisible = { [weak self] in self?.hud.isLibraryVisible == true }
        input.suggestionChanged = { [weak self] in
            guard let self else { return }
            guard let target = self.target, self.input.isTracking(target) else {
                self.hud.hide()
                return
            }
            self.render()
        }
        observer = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.destinationChanged() }
        }
        let ticker = Timer(timeInterval: 0.35, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.update() }
        }
        RunLoop.main.add(ticker, forMode: .common)
        timer = ticker
        update()
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.terminating else { return }
            self.permissions.requestOnFirstLaunch()
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if beginTermination(reply: { sender.reply(toApplicationShouldTerminate: true) }) {
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + .milliseconds(1800)) {
                Darwin._exit(EXIT_FAILURE)
            }
        }
        return .terminateLater
    }

    @discardableResult
    func beginTermination(reply: @escaping @MainActor () -> Void) -> Bool {
        guard !terminating else { return false }
        terminating = true
        timer?.invalidate()
        DispatchQueue.global(qos: .userInitiated).async { [engine] in
            engine.stop()
            // AppKit may be waiting for a termination reply in its modal run-loop mode.
            RunLoop.main.perform(inModes: [.default, .modalPanel, .eventTracking]) {
                MainActor.assumeIsolated { reply() }
            }
        }
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        input.stopListening()
        injector.restoreClipboard()
        processObserver?.cancel()
        if let observer { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    }

    private func update() {
        guard !terminating else { return }
        permissionStatus = permissions.check()
        let enabled = !paused && permissionStatus.allGranted
        input.setListening(enabled)
        updateStatusItem()
        observeFocus(of: enabled ? detector.watchedApplication()?.processIdentifier : nil)
        let current = enabled ? detector.current() : nil
        if current?.repo != target?.repo {
            brief = nil
            nextFetch = .distantPast
        }
        if let current, let target, !current.sameDestination(as: target) { hud.hide() }
        if current?.terminalSession != target?.terminalSession {
            processObserver?.cancel()
            processObserver = current?.terminalSession.map(makeProcessObserver)
        }
        target = current
        input.updateTarget(current)
        render()
        guard !fetching, Date() >= nextFetch else { return }
        fetching = true
        if let repo = current?.repo {
            nextFetch = Date().addingTimeInterval(0.7)
            engine.request("context.watch", repo: repo, as: WatchResult.self) { [weak self] response in
                guard let self, !self.terminating else { return }
                switch response {
                case .success(let status):
                    self.updateCloudStatus(status)
                    self.engine.request("context.get", repo: repo, as: ContextResult.self) { [weak self] response in
                        guard let self, !self.terminating else { return }
                        self.fetching = false
                        guard self.target?.repo == repo else { return }
                        switch response {
                        case .success(let result):
                            self.updateEngineStatus()
                            self.brief = result.state == "ready" ? result.brief : nil
                        case .failure(let error):
                            self.updateEngineStatus(error)
                        }
                        self.render()
                    }
                case .failure(let error):
                    self.fetching = false
                    self.updateEngineStatus(error)
                }
            }
        } else {
            nextFetch = Date().addingTimeInterval(3)
            engine.request("health", as: HealthResult.self) { [weak self] result in
                guard let self, !self.terminating else { return }
                self.fetching = false
                switch result {
                case .success(let status):
                    self.updateCloudStatus(status)
                    self.updateEngineStatus()
                case .failure(let error): self.updateEngineStatus(error)
                }
            }
        }
    }

    private func updateEngineStatus(_ error: Error? = nil) {
        let starting = error as? RPCProblem == .starting
        if let error {
            engineStatus = error.localizedDescription
        } else if cloudEnabled == false {
            engineStatus = "Engine connected · Local suggestions"
        } else {
            engineStatus = "Engine connected"
        }
        engineFailed = error != nil && !starting
        if starting { nextFetch = .distantPast }
        updateStatusItem()
    }

    private func updateCloudStatus(_ status: EngineCloudStatus) {
        cloudEnabled = status.cloudEnabled
        engineConfigurationIssue = status.configurationIssue
    }

    private var configurationMessages: [String] {
        var messages: [String] = []
        if let configurationIssue { messages.append(configurationIssue.message(text)) }
        switch engineConfigurationIssue {
        case "base_url":
            messages.append(text("BASE_URL must be an HTTP(S) API root, such as https://api.openai.com/v1."))
        case "api_key", "model", "completion_model":
            if let field = engineConfigurationIssue {
                messages.append(text.format("Check the type of %@ in config.json.", field.uppercased()))
            }
        default: break
        }
        if !messages.isEmpty { messages.append(text("Save your changes and restart Prompt Tab.")) }
        if configurationOpenFailed { messages.append(text("Unable to open Prompt Tab configuration")) }
        return messages
    }

    private func updateStatusItem() {
        let needsAttention = !permissionStatus.allGranted || engineFailed || !configurationMessages.isEmpty
        let symbol = needsAttention ? "exclamationmark.bubble" : "text.bubble"
        guard let button = statusItem?.button else { return }
        if statusSymbol != symbol {
            button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: "Prompt Tab")
            statusSymbol = symbol
        }
        button.toolTip = (["Prompt Tab", permissionStatus.allGranted ? nil : text("Permissions required"),
                           text(engineStatus)].compactMap { $0 } + configurationMessages).joined(separator: "\n")
    }

    private func render() {
        guard !terminating, let target else {
            hud.hide()
            return
        }
        hud.show(
            brief, continuation: input.continuation(for: target),
            library: input.libraryList(for: target), on: target.frame, pasteEnabled: target.acceptsPaste,
            mode: input.mode)
    }

    private func destinationChanged() {
        guard !terminating else { return }
        input.reset()
        update()
    }

    private func makeProcessObserver(_ session: TTYSession) -> DispatchSourceProcess {
        let observer = DispatchSource.makeProcessSource(
            identifier: pid_t(session.processGroup),
            eventMask: [.exit, .exec], queue: .main)
        observer.setEventHandler { [weak self] in self?.update() }
        observer.resume()
        return observer
    }

    private func observeFocus(of pid: pid_t?) {
        guard observedPID != pid else { return }
        let notifications = [kAXFocusedWindowChangedNotification, kAXFocusedUIElementChangedNotification]
        if let focusObserver, let observedPID {
            let app = AXUIElementCreateApplication(observedPID)
            for notification in notifications {
                AXObserverRemoveNotification(focusObserver, app, notification as CFString)
            }
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(focusObserver), .commonModes)
        }
        focusObserver = nil
        focusContext?.release()
        focusContext = nil
        observedPID = nil
        guard let pid else { return }

        var pending: AXObserver?
        let result = AXObserverCreate(
            pid,
            { _, _, _, context in
                guard let context else { return }
                MainActor.assumeIsolated {
                    Unmanaged<FocusContext>.fromOpaque(context).takeUnretainedValue().controller?.destinationChanged()
                }
            }, &pending)
        guard result == .success, let pending else { return }
        let app = AXUIElementCreateApplication(pid)
        let context = Unmanaged.passRetained(FocusContext(self))
        for notification in notifications {
            AXObserverAddNotification(pending, app, notification as CFString, context.toOpaque())
        }
        focusContext = context
        focusObserver = pending
        observedPID = pid
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(pending), .commonModes)
    }

    private func applyDraft(suffix: String?) -> Bool {
        guard hud.isVisible, suffix == hud.visibleContinuation, let draft = suffix ?? hud.selectedPrompt,
            let target, target.acceptsPaste
        else { return false }
        return injector.insert(draft, into: target.pid) {
            guard let fresh = self.detector.current(), fresh.acceptsPaste, fresh.sameDestination(as: target) else {
                self.hud.hide()
                return false
            }
            return true
        }
    }

    private func applyLibrary(_ prompt: LibraryPrompt, deleting count: Int) -> Bool {
        guard hud.isLibraryVisible, let target, target.acceptsPaste else { return false }
        let typed = String(input.prefix.suffix(count))
        return injector.insert(prompt.text, into: target.pid, deleting: count) {
            guard let fresh = self.detector.current(), fresh.acceptsPaste, fresh.sameDestination(as: target) else {
                self.hud.hide()
                return false
            }
            if let position = fresh.textBeforeCursor(utf16Length: typed.utf16.count + 1) {
                return !position.selecting && (position.text == typed || position.text == " " + typed)
            }
            return true
        }
    }

    @objc private func toggleShortcut() {
        input.mode = input.mode == .coexist ? .exclusive : .coexist
        UserDefaults.standard.set(input.mode.rawValue, forKey: "PromptTab.shortcut")
        render()
    }

    @objc private func togglePause() {
        paused.toggle()
        UserDefaults.standard.set(paused, forKey: "PromptTab.paused")
        update()
    }

    func makeMainMenu() -> NSMenu {
        let main = NSMenu()
        let root = NSMenuItem(title: "Prompt Tab", action: nil, keyEquivalent: "")
        let app = NSMenu(title: "Prompt Tab")
        app.addItem(makeQuitItem())
        main.addItem(root)
        root.submenu = app
        return main
    }

    private func makeQuitItem() -> NSMenuItem {
        let item = NSMenuItem(title: text("Quit Prompt Tab"), action: #selector(quit), keyEquivalent: "q")
        item.target = self
        return item
    }

    @objc private func quit() {
        requestTermination(self)
    }

    @objc private func openConfiguration() {
        let file = ShellConfig.file
        do {
            guard ShellConfig.hasSafeConfigPath(file) else { throw CocoaError(.fileReadNoPermission) }
            try FileManager.default.createDirectory(
                at: ShellConfig.support, withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700])
            let descriptor = open(file.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
            if descriptor >= 0 {
                let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
                let example =
                    Bundle.main.url(forResource: "config.example", withExtension: "json")
                    .flatMap { try? Data(contentsOf: $0) } ?? Data("{}\n".utf8)
                try handle.write(contentsOf: example)
                try handle.close()
            } else if errno != EEXIST {
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
            let attributes = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            guard attributes.isRegularFile == true, attributes.isSymbolicLink == false,
                ShellConfig.hasSafeConfigPath(file), NSWorkspace.shared.open(file)
            else { throw CocoaError(.fileReadUnknown) }
            configurationOpenFailed = false
        } catch {
            configurationOpenFailed = true
        }
        updateStatusItem()
    }

    @objc private func accessibilityHelp() {
        permissions.requestAccessibility()
        openSettings("Privacy_Accessibility")
    }

    @objc private func inputMonitoringHelp() {
        permissions.requestInputMonitoring()
        openSettings("Privacy_ListenEvent")
    }

    private func openSettings(_ page: String) {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?" + page) else { return }
        NSWorkspace.shared.open(url)
    }
}

extension AppController: NSMenuDelegate {
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        menu.autoenablesItems = false
        func add(_ title: String, action: Selector? = nil) {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            item.isEnabled = action != nil
            menu.addItem(item)
        }
        let status = permissionStatus
        if !status.allGranted {
            add(text("Allow both permissions to show suggestions and use shortcuts."))
        }
        add(
            text(status.accessibility ? "Accessibility ✓" : "Grant Accessibility…"),
            action: status.accessibility ? nil : #selector(accessibilityHelp))
        add(
            text(status.inputMonitoring ? "Input Monitoring ✓" : "Grant Input Monitoring…"),
            action: status.inputMonitoring ? nil : #selector(inputMonitoringHelp))
        if !paused, status.allGranted, !input.isListening { add(text("Keyboard shortcut unavailable")) }
        add(text(engineStatus))
        configurationMessages.forEach { add($0) }
        menu.addItem(.separator())
        add(text("Open Configuration…"), action: #selector(openConfiguration))
        add(text(input.mode == .coexist ? "Use Tab (exclusive)" : "Use ⌥Tab (coexistence)"), action: #selector(toggleShortcut))
        add(text(paused ? "Resume Prompt Tab" : "Pause Prompt Tab"), action: #selector(togglePause))
        menu.addItem(.separator())
        menu.addItem(makeQuitItem())
    }
}
