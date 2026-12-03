import AppKit
import ApplicationServices
import Darwin
import os

@MainActor
package func runPromptTab() {
    signal(SIGTERM, SIG_IGN)
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let settings = SettingsModel(
        store: SettingsStore(file: ShellConfig.file, defaults: .standard, keychain: MacServiceKeychain()),
        environment: ProcessInfo.processInfo.environment,
        version: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.2.0")
    let controller = AppController(config: .load(), settings: settings)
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
    private var configurationIssue: ShellConfig.Issue?
    private let detector: ActiveTargetDetector
    private var engine: EngineClient
    private let settings: SettingsModel?
    private let windows: SettingsWindows?
    private let retirements = DispatchGroup()
    private var engineGeneration = 0
    private var engineReload: DispatchWorkItem?
    private var reloading = false
    private var relaunch = false
    private var dismissedTarget: ActiveTarget?
    private var contextLoading = false
    private let log = Logger(subsystem: "com.prompttab.app", category: "Engine")
    private let permissions = InputPermissions()
    private var permissionStatus = InputPermissions.Status(accessibility: false, inputMonitoring: false)
    private let requestTermination: @MainActor (AppController) -> Void
    private let hud = GhostBarHUD()
    private let input = InputBridge()
    private let summon = SummonHotkey()
    private var triggerMode: HUDTriggerMode = .manual
    private var hudRevealed = false
    private var flashWork: DispatchWorkItem?
    private let injector = TextInjector()
    private var statusItem: NSStatusItem?
    private var timer: Timer?
    private var observer: NSObjectProtocol?
    private var focusObserver: AXObserver?
    private var observedPID: pid_t?
    private var focusContext: Unmanaged<FocusContext>?
    private var paused = false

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
        config: ShellConfig, engine: EngineClient? = nil, text: AppText = AppText(), settings: SettingsModel? = nil,
        requestTermination: @escaping @MainActor (AppController) -> Void = { _ in NSApp.terminate(nil) }
    ) {
        self.text = text
        configurationIssue = config.issue
        detector = ActiveTargetDetector(config: config)
        self.settings = settings
        windows = settings.map(SettingsWindows.init)
        self.engine = engine ?? settings.map {
            EngineClient(config: config, support: $0.store.file.deletingLastPathComponent(),
                         environment: $0.engineEnvironment, managed: true)
        } ?? EngineClient(config: config)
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
        summon.action = { [weak self] in self?.summonHUD() }
        syncGeneral()
        hud.text = text
        hud.select = { [weak self] index in _ = self?.applySuggestion(index) }
        hud.dismiss = { [weak self] in _ = self?.dismissHUD() }
        input.suggestionCount = { [weak self] in self?.hud.suggestionCount ?? 0 }
        input.selectedSuggestionIndex = { [weak self] in self?.hud.selectedSuggestionIndex }
        input.moveSuggestionSelection = { [weak self] step in self?.hud.moveSelection(by: step) ?? false }
        input.applySuggestion = { [weak self] index in self?.applySuggestion(index) ?? false }
        input.dismissHUD = { [weak self] in self?.dismissHUD() ?? false }
        input.hudContainsPointer = { [weak self] point in self?.hud.containsPointer(point) ?? false }
        settings?.generalChanged = { [weak self] in
            self?.syncGeneral()
            self?.update()
        }
        settings?.configChanged = { [weak self] restartEngine in self?.settingsChanged(restartEngine: restartEngine) }
        settings?.restart = { [weak self] in self?.restartApp() }
        settings?.diagnosticState = { [weak self] in
            guard let self else { return "starting" }
            if self.engineFailed { return "failed" }
            return self.engineStatus.hasPrefix("Engine connected") ? "connected" : "starting"
        }
        settings?.clearHabits = { [weak self] completion in
            guard let self, !self.reloading else { completion(false); return }
            self.engine.request("habits.clear", as: HealthResult.self) { completion((try? $0.get().ok) == true) }
        }
        settings?.updatePermissions(permissions.check(), initial: true)
        input.apply = { [weak self] suffix in self?.applyContinuation(suffix) ?? false }
        input.currentTarget = { [weak self] in
            guard let self, !self.terminating else { return nil }
            return self.detector.current()
        }
        input.suggest = { [weak self] prefix, repo, reply in
            self?.engine.suggest(prefix: prefix, repo: repo, completion: reply) ?? {}
        }
        input.search = { [weak self] query, repo, reply in
            self?.engine.search(query, repo: repo, completion: reply) ?? {}
        }
        input.replacePrefix = { [weak self] prompt, count in self?.applyLibrary(prompt, deleting: count) ?? false }
        input.feedback = { [weak self] prompt, event, repo, text in
            self?.engine.record(prompt, event: event, repo: repo, text: text)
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
            if self.settings?.store.takeFirstGuide() == true {
                self.windows?.showGuide(activate: false)
            }
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        settings?.refreshLoginStatus()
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
        engineReload?.cancel()
        DispatchQueue.global(qos: .userInitiated).async { [engine, retirements] in
            engine.stop()
            _ = retirements.wait(timeout: .now() + .milliseconds(1350))
            // AppKit may be waiting for a termination reply in its modal run-loop mode.
            RunLoop.main.perform(inModes: [.default, .modalPanel, .eventTracking]) {
                MainActor.assumeIsolated { reply() }
            }
        }
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        if relaunch {
            let opener = Process()
            opener.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            opener.arguments = ["-g", "-n", Bundle.main.bundleURL.path]
            try? opener.run()
        }
        input.stopListening()
        injector.restoreClipboard()
        processObserver?.cancel()
        if let observer { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    }

    private func update() {
        guard !terminating else { return }
        permissionStatus = permissions.check()
        settings?.updatePermissions(permissionStatus)
        let enabled = !paused && permissionStatus.allGranted && !reloading
        if !enabled { hudRevealed = false }
        input.setListening(enabled)
        updateStatusItem()
        observeFocus(of: enabled ? detector.watchedApplication()?.processIdentifier : nil)
        let current = enabled ? detector.current() : nil
        if current == nil { hudRevealed = false }
        if let current { settings?.record(current) }
        if let dismissedTarget,
            (NSWorkspace.shared.frontmostApplication?.processIdentifier != dismissedTarget.pid
                || current.map { !$0.sameSwitch(as: dismissedTarget) } == true) {
            self.dismissedTarget = nil
        }
        if current?.repo != target?.repo {
            brief = nil
            contextLoading = current != nil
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
        guard !reloading, !fetching, Date() >= nextFetch else { return }
        fetching = true
        let generation = engineGeneration
        if let repo = current?.repo {
            nextFetch = Date().addingTimeInterval(0.7)
            engine.request("context.watch", repo: repo, as: WatchResult.self) { [weak self] response in
                guard let self, !self.terminating, self.engineGeneration == generation else { return }
                switch response {
                case .success(let status):
                    guard self.target?.repo == repo else { self.fetching = false; return }
                    self.updateCloudStatus(status)
                    self.engine.request("context.get", repo: repo, as: ContextResult.self) { [weak self] response in
                        guard let self, !self.terminating, self.engineGeneration == generation else { return }
                        self.fetching = false
                        guard self.target?.repo == repo else { return }
                        switch response {
                        case .success(let result):
                            self.updateEngineStatus()
                            self.brief = result.state == "ready" ? result.brief : nil
                            self.contextLoading = result.state == "pending"
                        case .failure(let error):
                            self.contextLoading = error as? RPCProblem == .starting
                            self.updateEngineStatus(error)
                        }
                        self.render()
                    }
                case .failure(let error):
                    self.fetching = false
                    self.contextLoading = error as? RPCProblem == .starting
                    self.updateEngineStatus(error)
                    self.render()
                }
            }
        } else {
            nextFetch = Date().addingTimeInterval(3)
            engine.request("health", as: HealthResult.self) { [weak self] result in
                guard let self, !self.terminating, self.engineGeneration == generation else { return }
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
        let problem = error as? RPCProblem
        let starting = problem == .starting
        let previous = engineStatus
        if let problem {
            switch problem {
            case .starting: engineStatus = "Engine starting…"
            case .bunNotFound: engineStatus = "Bun not found. Install Bun or reopen the bundled app."
            case .engineNotFound: engineStatus = "The engine file is missing. Reopen the bundled app."
            default: engineStatus = "Engine unavailable. Choose Restart Engine from the menu."
            }
        } else if error != nil {
            engineStatus = "Engine unavailable. Choose Restart Engine from the menu."
        } else if cloudEnabled == false {
            engineStatus = "Engine connected · Local suggestions"
        } else {
            engineStatus = "Engine connected"
        }
        engineFailed = error != nil && !starting
        if engineStatus != previous {
            // The state is an allowlisted message, never an RPC payload or error description.
            log.notice("\(self.engineStatus, privacy: .public)")
        }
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
        if !messages.isEmpty { messages.append(text("Check AI Service settings, or open the configuration to repair the file.")) }
        if configurationOpenFailed { messages.append(text("Unable to open Prompt Tab configuration")) }
        return messages
    }

    private func updateStatusItem() {
        let symbol: String
        if paused { symbol = "pause.circle" }
        else if !permissionStatus.allGranted { symbol = "lock.circle" }
        else if engineFailed || !configurationMessages.isEmpty { symbol = "exclamationmark.bubble" }
        else { symbol = "text.bubble" }
        guard let button = statusItem?.button else { return }
        if statusSymbol != symbol {
            button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: "Prompt Tab")
            statusSymbol = symbol
        }
        button.toolTip = (["Prompt Tab", paused ? text("Suggestions paused") : nil, permissionStatus.allGranted ? nil : text("Permissions required"),
                           text(engineStatus)].compactMap { $0 } + configurationMessages).joined(separator: "\n")
    }

    private func render() {
        guard !terminating, let target, dismissedTarget?.sameSwitch(as: target) != true else {
            hud.hide()
            return
        }
        let library = input.libraryList(for: target)
        // Manual mode keeps the HUD out of the way until the user asks for it.
        // Typing the library trigger is already an explicit request.
        guard triggerMode == .automatic || hudRevealed || library != nil else {
            hud.hide()
            return
        }
        hud.show(
            brief, continuation: input.continuation(for: target), library: library, on: target.frame,
            anchor: target.inputFrame, pasteEnabled: target.acceptsPaste,
            mode: input.mode, project: URL(fileURLWithPath: target.repo).lastPathComponent,
            loading: contextLoading && !engineFailed, numberShortcuts: input.numberShortcuts)
    }

    private func destinationChanged() {
        guard !terminating else { return }
        hudRevealed = false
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

    private func dismissHUD() -> Bool {
        guard hud.isVisible, let target, let fresh = detector.current(), fresh.sameSwitch(as: target) else { return false }
        dismissedTarget = target
        hudRevealed = false
        hud.hide()
        return true
    }

    private func applySuggestion(_ index: Int) -> Bool {
        guard let draft = hud.prompt(at: index) else { return false }
        return insertDraft(draft)
    }

    private func applyContinuation(_ suffix: String?) -> Bool {
        guard let suffix, suffix == hud.visibleContinuation else { return false }
        return insertDraft(suffix)
    }

    private func insertDraft(_ draft: String) -> Bool {
        guard !terminating, !paused, permissionStatus.allGranted, let target, target.acceptsPaste else { return false }
        let inserted = injector.insert(draft, into: target.pid) {
            guard let fresh = self.detector.current(), fresh.acceptsPaste, fresh.sameDestination(as: target) else {
                self.hud.hide()
                return false
            }
            return true
        }
        if inserted, triggerMode == .manual {
            // One insertion per summon: get out of the way immediately.
            hudRevealed = false
            hud.hide()
        }
        return inserted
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

    private func syncGeneral() {
        let trigger = settings?.trigger ?? .manual
        if trigger != triggerMode {
            triggerMode = trigger
            hudRevealed = false
        }
        if trigger == .manual {
            if !summon.isRegistered, !summon.register() { log.notice("Summon shortcut unavailable") }
        } else {
            summon.unregister()
        }
        input.mode = settings?.shortcut ?? .coexist
        input.numberShortcuts = settings?.numberShortcuts ?? true
        paused = settings?.paused ?? false
    }

    private func settingsChanged(restartEngine: Bool) {
        guard let settings else { return }
        let config = ShellConfig.load(from: settings.store.file)
        configurationIssue = config.issue
        detector.configure(config)
        if restartEngine {
            engineReload?.cancel()
            let work = DispatchWorkItem { [weak self] in self?.restartEngine() }
            engineReload = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: work)
        }
        update()
    }

    @objc private func restartEngine() {
        guard let settings, !terminating else { return }
        engineReload?.cancel()
        engineReload = nil
        if reloading { return }
        reloading = true
        engineGeneration += 1
        fetching = false
        brief = nil
        engineStatus = "Engine starting…"
        engineFailed = false
        engineConfigurationIssue = nil
        cloudEnabled = nil
        update()
        let old = engine
        let retirements = self.retirements
        retirements.enter()
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            old.stop()
            retirements.leave()
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.terminating else { return }
                let config = ShellConfig.load(from: settings.store.file)
                self.engine = EngineClient(config: config, support: settings.store.file.deletingLastPathComponent(),
                    environment: settings.engineEnvironment, managed: true)
                self.reloading = false
                self.nextFetch = .distantPast
                self.update()
            }
        }
    }

    @objc private func summonHUD() {
        guard !terminating else { return }
        log.notice("Summon pressed")
        permissionStatus = permissions.check()
        settings?.updatePermissions(permissionStatus)
        guard !paused, permissionStatus.allGranted else {
            flashStatusItem()
            return
        }
        update()
        guard let target, target.focus != nil else {
            flashStatusItem()
            return
        }
        dismissedTarget = nil
        hudRevealed = true
        render()
    }

    /// A short icon blink is the only feedback when summoning cannot work.
    private func flashStatusItem() {
        log.notice("Summon blocked")
        flashWork?.cancel()
        guard let button = statusItem?.button else { return }
        button.image = NSImage(systemSymbolName: "text.bubble.fill", accessibilityDescription: "Prompt Tab")
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.statusSymbol = nil
            self.updateStatusItem()
        }
        flashWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6, execute: work)
    }

    @objc private func toggleShortcut() {
        settings?.setShortcut(input.mode == .coexist ? .exclusive : .coexist)
    }

    @objc private func togglePause() {
        settings?.setPaused(!paused)
    }

    @objc private func showSettings() { windows?.showSettings() }
    @objc private func showGuide() { windows?.showGuide() }

    @objc private func restartApp() {
        guard Bundle.main.bundleURL.pathExtension == "app" else { return }
        relaunch = true
        requestTermination(self)
    }

    func makeMainMenu() -> NSMenu {
        let main = NSMenu()
        let root = NSMenuItem(title: "Prompt Tab", action: nil, keyEquivalent: "")
        let app = NSMenu(title: "Prompt Tab")
        let preferences = NSMenuItem(title: text("Settings…"), action: #selector(showSettings), keyEquivalent: ",")
        preferences.target = self
        app.addItem(preferences)
        let close = NSMenuItem(title: text("Close Window"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        app.addItem(close)
        app.addItem(.separator())
        app.addItem(makeQuitItem())
        main.addItem(root)
        root.submenu = app
        let editRoot = NSMenuItem(title: text("Edit"), action: nil, keyEquivalent: "")
        let edit = NSMenu(title: text("Edit"))
        for (title, selector, key) in [("Undo", "undo:", "z"), ("Redo", "redo:", "Z"),
                                       ("Cut", "cut:", "x"), ("Copy", "copy:", "c"),
                                       ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
            edit.addItem(withTitle: text(title), action: NSSelectorFromString(selector), keyEquivalent: key)
        }
        editRoot.submenu = edit
        main.addItem(editRoot)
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
        PermissionKind.accessibility.open(permissions: permissions)
    }

    @objc private func inputMonitoringHelp() {
        PermissionKind.inputMonitoring.open(permissions: permissions)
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
        if Bundle.main.bundleURL.pathExtension == "app", !status.allGranted || settings?.restartNeeded == true {
            add(text("Restart Now"), action: #selector(restartApp))
        }
        if !paused, status.allGranted, !input.isListening { add(text("Keyboard shortcut unavailable")) }
        if paused { add(text("Suggestions paused")) }
        if !paused, status.allGranted { add(text("Show Suggestions (⌥Space)"), action: #selector(summonHUD)) }
        add(text(engineStatus))
        if engineFailed { add(text("Restart Engine"), action: #selector(restartEngine)) }
        configurationMessages.forEach { add($0) }
        menu.addItem(.separator())
        add(text("Settings…"), action: #selector(showSettings))
        add(text("Show Welcome Guide…"), action: #selector(showGuide))
        if !configurationMessages.isEmpty || engineFailed {
            add(text("Open Configuration…"), action: #selector(openConfiguration))
        }
        add(text(input.mode == .coexist ? "Use Tab (exclusive)" : "Use ⌥Tab (coexistence)"), action: #selector(toggleShortcut))
        add(text(paused ? "Resume Prompt Tab" : "Pause Prompt Tab"), action: #selector(togglePause))
        menu.addItem(.separator())
        menu.addItem(makeQuitItem())
    }
}
