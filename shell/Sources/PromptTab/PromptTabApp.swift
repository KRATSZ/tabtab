import AppKit
import ApplicationServices
import Darwin

@MainActor
package func runPromptTab() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let controller = AppController(config: .load())
    app.delegate = controller
    withExtendedLifetime(controller) { app.run() }
}

@MainActor
private final class AppController: NSObject, NSApplicationDelegate {
    private let detector: ActiveTargetDetector
    private let engine: EngineClient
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
    private var lastError: String?

    init(config: ShellConfig) {
        detector = ActiveTargetDetector(config: config)
        engine = EngineClient(config: config)
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.image = NSImage(systemSymbolName: "text.bubble", accessibilityDescription: "Prompt Tab")
        item.button?.toolTip = "Prompt Tab"
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        statusItem = item
        input.mode = UserDefaults.standard.string(forKey: "PromptTab.shortcut").flatMap(ShortcutMode.init) ?? .coexist
        input.apply = { [weak self] suffix in self?.applyDraft(suffix: suffix) ?? false }
        input.currentTarget = { [weak self] in self?.detector.current() }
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
        if !UserDefaults.standard.bool(forKey: "PromptTab.permissionGuideShown") {
            UserDefaults.standard.set(true, forKey: "PromptTab.permissionGuideShown")
            if !AXIsProcessTrusted() || !CGPreflightListenEventAccess() {
                DispatchQueue.main.async { [weak self] in self?.permissionGuide() }
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        timer?.invalidate()
        input.stopListening()
        injector.restoreClipboard()
        engine.stop()
        processObserver?.cancel()
        observeFocus(of: nil)
        if let observer { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    }

    private func update() {
        if !paused { input.startIfPermitted() }
        observeFocus(of: paused ? nil : detector.watchedApplication()?.processIdentifier)
        let current = paused ? nil : detector.current()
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
                guard let self else { return }
                switch response {
                case .success:
                    self.engine.request("context.get", repo: repo, as: ContextResult.self) { [weak self] response in
                        guard let self else { return }
                        self.fetching = false
                        guard self.target?.repo == repo else { return }
                        switch response {
                        case .success(let result):
                            self.lastError = nil
                            self.brief = result.state == "ready" ? result.brief : nil
                        case .failure(let error):
                            self.lastError = error.localizedDescription
                        }
                        self.render()
                    }
                case .failure(let error):
                    self.fetching = false
                    self.lastError = error.localizedDescription
                }
            }
        } else {
            nextFetch = Date().addingTimeInterval(3)
            engine.request("health", as: HealthResult.self) { [weak self] result in
                self?.fetching = false
                switch result {
                case .success: self?.lastError = nil
                case .failure(let error): self?.lastError = error.localizedDescription
                }
            }
        }
    }

    private func render() {
        guard let target else {
            hud.hide()
            return
        }
        hud.show(
            brief, continuation: input.continuation(for: target),
            library: input.libraryList(for: target), on: target.frame, pasteEnabled: target.acceptsPaste,
            mode: input.mode)
    }

    private func destinationChanged() {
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
        if paused { input.stopListening() }
        update()
    }

    @objc private func permissionGuide() {
        let alert = NSAlert()
        alert.messageText = "Set up Prompt Tab"
        alert.informativeText =
            "Accessibility lets Prompt Tab identify the active AI input and paste drafts. Input Monitoring lets it detect typing and shortcuts. Restart Prompt Tab after granting access if macOS asks."
        var actions: [() -> Void] = []
        if !AXIsProcessTrusted() {
            alert.addButton(withTitle: "Open Accessibility")
            actions.append { self.accessibilityHelp() }
        }
        if !CGPreflightListenEventAccess() {
            alert.addButton(withTitle: "Open Input Monitoring")
            actions.append { self.inputMonitoringHelp() }
        }
        alert.addButton(withTitle: actions.isEmpty ? "Done" : "Later")
        NSApp.activate(ignoringOtherApps: true)
        let index = alert.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        if actions.indices.contains(index) { actions[index]() }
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
        } catch {
            let alert = NSAlert()
            alert.messageText = "Unable to open Prompt Tab configuration"
            alert.informativeText = file.path
            alert.runModal()
        }
    }

    @objc private func accessibilityHelp() {
        let options = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(options)
        openSettings("Privacy_Accessibility")
    }

    @objc private func inputMonitoringHelp() {
        _ = CGRequestListenEventAccess()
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
        add(
            input.mode == .coexist ? "Use Tab (exclusive)" : "Use ⌥Tab (coexistence)", action: #selector(toggleShortcut)
        )
        add(paused ? "Resume Prompt Tab" : "Pause Prompt Tab", action: #selector(togglePause))
        add("Open Configuration…", action: #selector(openConfiguration))
        menu.addItem(.separator())
        let axAllowed = AXIsProcessTrusted()
        let inputAllowed = CGPreflightListenEventAccess()
        add(
            axAllowed ? "Accessibility ✓" : "Grant Accessibility…",
            action: axAllowed ? nil : #selector(accessibilityHelp))
        add(
            inputAllowed ? "Input Monitoring ✓" : "Grant Input Monitoring…",
            action: inputAllowed ? nil : #selector(inputMonitoringHelp))
        add("Permission Setup…", action: #selector(permissionGuide))
        if !paused, axAllowed, inputAllowed, !input.isListening { add("Keyboard shortcut unavailable") }
        if let lastError { add(lastError) }
        menu.addItem(.separator())
        let quit = menu.addItem(
            withTitle: "Quit Prompt Tab", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        quit.target = NSApp
    }
}
