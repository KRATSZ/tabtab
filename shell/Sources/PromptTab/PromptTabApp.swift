import AppKit
import ApplicationServices
import Darwin

@MainActor
package func runPromptTab() {
    signal(SIGTERM, SIG_IGN)
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let settings = SettingsModel(
        store: SettingsStore(file: ShellConfig.file, defaults: .standard, keychain: MacServiceKeychain()),
        environment: ProcessInfo.processInfo.environment,
        version: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.9.0",
        loadKeyOnInit: false)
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
    private var cardWindow: CardWindow?

    private let permissions = AppPermissions()
    private var permissionStatus = AppPermissions.Status(accessibility: false, inputMonitoring: false)
    private let summon = SummonHotkey()
    private var electron = ElectronAccessibility()
    private var workspaceObservers: [NSObjectProtocol] = []
    private var timer: Timer?
    private var statusItem: NSStatusItem?
    private var opening: UUID?
    private var polling = false
    private var engineStatus: EngineStatus = .starting
    private var engineConfigurationIssue: String?
    private var configurationOpenFailed = false
    private var nextHealth = Date.distantPast
    private var checkingHealth = false
    private let engineReload = DeferredAction()
    private var reloading = false
    private var terminating = false
    private var relaunch = false
    private let requestTermination: @MainActor (AppController) -> Void

    init(
        config: ShellConfig, engine: EngineClient? = nil, text: AppText = AppText(), settings: SettingsModel? = nil,
        requestTermination: @escaping @MainActor (AppController) -> Void = { _ in NSApp.terminate(nil) }
    ) {
        self.text = text
        configurationIssue = config.issue
        detector = ActiveTargetDetector()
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
        updateStatusItem()
        summon.action = { [weak self] in self?.showCard() }
        settings?.restart = { [weak self] in self?.restartApp() }
        settings?.configChanged = { [weak self] restart in self?.settingsChanged(restartEngine: restart) }
        permissionStatus = permissions.check()
        settings?.updatePermissions(permissionStatus, initial: true)
        observeWorkspace()
        let ticker = Timer(timeInterval: 0.35, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.update() }
        }
        RunLoop.main.add(ticker, forMode: .common)
        timer = ticker
        update()
        settings?.refreshKey()
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.terminating else { return }
            if self.settings?.store.takeFirstGuide() == true { self.windows?.showGuide(activate: false) }
        }
    }

    private var cardApp: NSRunningApplication? {
        guard let app = NSWorkspace.shared.frontmostApplication,
              let bundle = app.bundleIdentifier, TargetPolicy.supportedCardBundles.contains(bundle) else { return nil }
        return app
    }

    @objc private func showCard() {
        guard !terminating else { return }
        if cardWindow?.visible == true { cardWindow?.hide(); return }
        if opening != nil { opening = nil; return }
        guard let app = cardApp, !reloading else { return }
        guard permissions.check().accessibility else { windows?.showSettings(.permissions); return }
        if app.bundleIdentifier == TargetPolicy.codex {
            electron.ensureEnabled(pid: app.processIdentifier, bundle: TargetPolicy.codex, available: true)
        }
        let token = UUID()
        opening = token
        resolve(app, token: token, retry: true)
    }

    private func resolve(_ app: NSRunningApplication, token: UUID, retry: Bool) {
        detector.current(in: app) { [weak self] target in
            guard let self, self.opening == token else { return }
            guard !self.terminating, !self.reloading, self.cardApp?.processIdentifier == app.processIdentifier
            else { self.opening = nil; return }
            if target == nil, retry, let bundle = app.bundleIdentifier {
                self.electron.ensureEnabled(pid: app.processIdentifier, bundle: bundle,
                                            available: true, retryIfUnreadable: true)
                // Electron can need one run-loop turn after accessibility was enabled.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.09) { [weak self] in
                    guard let self, self.opening == token else { return }
                    self.resolve(app, token: token, retry: false)
                }
                return
            }
            self.opening = nil
            guard let target else { return }
            if self.cardWindow == nil {
                self.cardWindow = CardWindow(engine: self.engine) { [weak self] in self?.windows?.showSettings(.service) }
            }
            self.cardWindow?.show(target: target, detector: self.detector)
        }
    }

    private func observeWorkspace() {
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didTerminateApplicationNotification] {
            workspaceObservers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                MainActor.assumeIsolated {
                    guard let self, !self.terminating else { return }
                    if note.name == NSWorkspace.didTerminateApplicationNotification,
                       let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
                        self.electron.processExited(app.processIdentifier)
                        if self.cardWindow?.destination?.pid == app.processIdentifier { self.cardWindow?.hide() }
                    }
                    self.update()
                }
            })
        }
    }

    private func update() {
        guard !terminating else { return }
        let status = permissions.check()
        if status != permissionStatus {
            permissionStatus = status
            settings?.updatePermissions(status)
            updateStatusItem()
        }
        checkHealth()
        let app = cardApp
        if app != nil || cardWindow?.interacting == true {
            if !summon.isRegistered { _ = summon.register() }
        } else {
            summon.unregister()
            opening = nil
        }
        guard let cardWindow, cardWindow.visible, let previous = cardWindow.destination else { return }
        // A nonactivating note editor can transiently become the key window during composition.
        if cardWindow.interacting && NSWorkspace.shared.frontmostApplication?.processIdentifier == getpid() { return }
        guard let app, app.processIdentifier == previous.pid else { cardWindow.hide(); return }
        guard !polling else { return }
        polling = true
        let id = cardWindow.presentationID
        detector.current(in: app, matching: previous) { [weak self, weak cardWindow] current in
            guard let self else { return }
            self.polling = false
            // The user can click into the editor, or dismiss and reopen, while AX is responding.
            guard !self.terminating, let cardWindow, cardWindow.visible, cardWindow.presentationID == id else { return }
            if cardWindow.interacting && NSWorkspace.shared.frontmostApplication?.processIdentifier == getpid() { return }
            guard let current, self.cardApp?.processIdentifier == previous.pid else { cardWindow.hide(); return }
            cardWindow.update(current)
        }
    }

    private func checkHealth() {
        guard !reloading, !checkingHealth, Date() >= nextHealth else { return }
        checkingHealth = true
        engine.health { [weak self, weak engine] result in
            guard let self, self.engine === engine, !self.terminating else { return }
            self.checkingHealth = false
            switch result {
            case let .success(health):
                self.engineStatus = health.ok ? .ready : .unavailable
                self.engineConfigurationIssue = health.configurationIssue
            case let .failure(error):
                switch error as? RPCProblem {
                case .starting: self.engineStatus = .starting
                case .bunNotFound: self.engineStatus = .missingRuntime
                case .engineNotFound: self.engineStatus = .missingFiles
                default: self.engineStatus = .unavailable
                }
            }
            self.nextHealth = Date().addingTimeInterval(self.engineStatus == .ready ? 10 : 1)
            self.updateStatusItem()
        }
    }

    private var statusCopy: StatusMenuCopy {
        StatusMenuCopy(text: text, engineStatus: engineStatus, hasPermissions: permissionStatus.accessibility,
                       localIssue: configurationIssue, engineIssue: engineConfigurationIssue, openFailed: configurationOpenFailed)
    }

    private func updateStatusItem() {
        guard let button = statusItem?.button else { return }
        let copy = statusCopy
        button.image = NSImage(systemSymbolName: copy.symbol, accessibilityDescription: "Prompt Tab")
        button.toolTip = (["Prompt Tab", copy.label] + copy.configurationMessages).joined(separator: "\n")
    }

    private func settingsChanged(restartEngine: Bool) {
        guard let settings, !terminating else { return }
        let config = ShellConfig.load(from: settings.store.file)
        configurationIssue = config.issue
        if restartEngine { engineReload.schedule(after: 0.4) { [weak self] in self?.restartEngine() } }
        updateStatusItem()
    }

    private func drainNotes(_ completion: @escaping (Bool) -> Void) {
        if let cardWindow { cardWindow.state.flushAllNotes(completion: completion) }
        else { completion(true) }
    }

    @objc private func restartEngine() {
        guard let settings, !terminating, !reloading else { return }
        engineReload.cancel()
        reloading = true
        opening = nil
        engineStatus = .starting
        engineConfigurationIssue = nil
        drainNotes { [weak self] _ in
            guard let self, !self.terminating else { return }
            DispatchQueue.global(qos: .userInitiated).async { [weak self, old = self.engine] in
                old.stop()
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.terminating else { return }
                    self.engine = EngineClient(config: .load(from: settings.store.file),
                        support: settings.store.file.deletingLastPathComponent(), environment: settings.engineEnvironment,
                        managed: true)
                    self.reloading = false
                    self.checkingHealth = false
                    self.nextHealth = .distantPast
                    self.cardWindow?.state.replaceEngine(self.engine)
                    self.update()
                }
            }
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) { settings?.refreshLoginStatus() }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        beginTermination(onCancel: { sender.reply(toApplicationShouldTerminate: false) }) {
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    @discardableResult
    func beginTermination(onCancel: @escaping @MainActor () -> Void = {},
                          reply: @escaping @MainActor () -> Void) -> Bool {
        guard !terminating else { return false }
        terminating = true
        opening = nil
        cardWindow?.hide()
        drainNotes { [self] saved in
            if !saved {
                let alert = NSAlert()
                alert.messageText = text("Some notes haven’t been saved.")
                alert.informativeText = text("Cancel quitting to keep your changes. Check the note length or try again later.")
                alert.addButton(withTitle: text("Cancel Quit"))
                alert.addButton(withTitle: text("Discard Changes and Quit"))
                if alert.runModal() != .alertSecondButtonReturn {
                    terminating = false
                    relaunch = false
                    checkingHealth = false
                    nextHealth = .distantPast
                    onCancel()
                    return
                }
            }
            stopObserving()
            DispatchQueue.global(qos: .userInitiated).async { [engine] in
                engine.stop()
                RunLoop.main.perform(inModes: [.default, .modalPanel, .eventTracking]) {
                    MainActor.assumeIsolated { reply() }
                }
            }
        }
        return true
    }

    private func stopObserving() {
        settings?.stopKeychainWork()
        timer?.invalidate()
        timer = nil
        engineReload.cancel()
        summon.unregister()
        for observer in workspaceObservers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        workspaceObservers.removeAll()
        electron.restore { pid in
            guard let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier else { return false }
            return TargetPolicy.supportedCardBundles.contains(bundle)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        if !terminating {
            terminating = true
            cardWindow?.hide()
            stopObserving()
        }
        if relaunch {
            let opener = Process()
            opener.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            opener.arguments = ["-g", "-n", Bundle.main.bundleURL.path]
            try? opener.run()
        }
    }

    @objc private func restartApp() {
        guard Bundle.main.bundleURL.pathExtension == "app" else { return }
        relaunch = true
        requestTermination(self)
    }

    @objc private func showSettings() { cardWindow?.hide(); windows?.showSettings() }
    @objc private func showGuide() { cardWindow?.hide(); windows?.showGuide() }
    @objc private func accessibilityHelp() { PermissionKind.accessibility.open(permissions: permissions) }
    @objc private func inputMonitoringHelp() { PermissionKind.inputMonitoring.open(permissions: permissions) }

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

}

extension AppController: NSMenuDelegate {
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        menu.autoenablesItems = false
        func add(_ title: String, _ action: Selector? = nil) {
            let item = NSMenuItem(title: text(title), action: action, keyEquivalent: "")
            item.target = self
            item.isEnabled = action != nil
            menu.addItem(item)
        }
        add(cardWindow?.visible == true ? "Close Conversation Card (⌥Tab)" : "Open Conversation Card (⌥Tab)",
            #selector(showCard))
        menu.addItem(.separator())
        if !permissionStatus.accessibility { add("Grant Accessibility…", #selector(accessibilityHelp)) }
        if !permissionStatus.inputMonitoring { add("Grant Input Monitoring…", #selector(inputMonitoringHelp)) }
        if settings?.restartNeeded == true { add("Restart Now", #selector(restartApp)) }
        if let status = settings?.keyReadStatus { add(status.messageKey) }
        if engineStatus != .ready && engineStatus != .starting { add("Restart Engine", #selector(restartEngine)) }
        let messages = statusCopy.configurationMessages
        messages.forEach { add($0) }
        if !messages.isEmpty { add("Open Configuration…", #selector(openConfiguration)) }
        add("Settings…", #selector(showSettings))
        add("Show Welcome Guide…", #selector(showGuide))
        menu.addItem(.separator())
        menu.addItem(makeQuitItem())
    }
}
