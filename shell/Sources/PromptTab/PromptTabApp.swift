import AppKit
import ApplicationServices

package func runPromptTab() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let controller = AppController(config: .load())
    app.delegate = controller
    withExtendedLifetime(controller) { app.run() }
}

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
        input.suggest = { [engine] prefix, repo, reply in engine.suggest(prefix: prefix, repo: repo, completion: reply) }
        input.search = { [engine] query, repo, reply in engine.search(query, repo: repo, completion: reply) }
        input.replacePrefix = { [weak self] prompt, count in self?.applyLibrary(prompt, deleting: count) ?? false }
        input.feedback = { [engine] prompt, event, repo, text in engine.record(prompt, event: event, repo: repo, text: text) }
        input.libraryVisible = { [weak self] in self?.hud.isLibraryVisible == true }
        input.suggestionChanged = { [weak self] in
            guard let self else { return }
            guard let target = self.target, self.input.isTracking(target) else { self.hud.hide(); return }
            self.render()
        }
        observer = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                                                    object: nil, queue: .main) { [weak self] _ in
            self?.destinationChanged()
        }
        let ticker = Timer(timeInterval: 0.35, repeats: true) { [weak self] _ in self?.update() }
        RunLoop.main.add(ticker, forMode: .common)
        timer = ticker
        update()
    }

    func applicationWillTerminate(_ notification: Notification) {
        timer?.invalidate()
        processObserver?.cancel()
        observeFocus(of: nil)
        if let observer { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    }

    private func update() {
        input.startIfPermitted()
        observeFocus(of: detector.watchedApplication()?.processIdentifier)
        let current = detector.current()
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
        guard let target else { hud.hide(); return }
        hud.show(brief, continuation: input.continuation(for: target),
                 library: input.libraryList(for: target), on: target.frame, pasteEnabled: target.acceptsPaste, mode: input.mode)
    }

    private func destinationChanged() {
        input.reset()
        update()
    }

    private func makeProcessObserver(_ session: TTYSession) -> DispatchSourceProcess {
        let observer = DispatchSource.makeProcessSource(identifier: pid_t(session.processGroup),
                                                        eventMask: [.exit, .exec], queue: .main)
        observer.setEventHandler { [weak self] in self?.update() }
        observer.resume()
        return observer
    }

    private func observeFocus(of pid: pid_t?) {
        guard observedPID != pid else { return }
        if let focusObserver {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(focusObserver), .commonModes)
        }
        focusObserver = nil
        observedPID = pid
        guard let pid else { return }
        var pending: AXObserver?
        let result = AXObserverCreate(pid, { _, _, _, context in
            guard let context else { return }
            Unmanaged<AppController>.fromOpaque(context).takeUnretainedValue().destinationChanged()
        }, &pending)
        guard result == .success, let pending else { return }
        let app = AXUIElementCreateApplication(pid)
        let context = Unmanaged.passUnretained(self).toOpaque()
        for notification in [kAXFocusedWindowChangedNotification, kAXFocusedUIElementChangedNotification] {
            AXObserverAddNotification(pending, app, notification as CFString, context)
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(pending), .commonModes)
        focusObserver = pending
    }

    private func applyDraft(suffix: String?) -> Bool {
        guard hud.isVisible, suffix == hud.visibleContinuation, let draft = suffix ?? hud.selectedPrompt,
              let target, target.acceptsPaste else { return false }
        guard let initial = detector.current(), initial.acceptsPaste, initial.sameDestination(as: target) else {
            hud.hide()
            return false
        }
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
        func add(_ title: String, action: Selector? = nil) {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            item.isEnabled = action != nil
            menu.addItem(item)
        }
        add(input.mode == .coexist ? "Use Tab (exclusive)" : "Use ⌥Tab (coexistence)", action: #selector(toggleShortcut))
        if !AXIsProcessTrusted() { add("Grant Accessibility", action: #selector(accessibilityHelp)) }
        if !CGPreflightListenEventAccess() { add("Grant Input Monitoring", action: #selector(inputMonitoringHelp)) }
        if AXIsProcessTrusted(), CGPreflightListenEventAccess(), !input.isListening { add("Keyboard shortcut unavailable") }
        if let lastError { add(lastError) }
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit Prompt Tab", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    }
}
