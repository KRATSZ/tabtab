import AppKit
import ApplicationServices
import Carbon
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
        version: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.2.0",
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
    private var advisor: AdvisorWindow?

    @objc private func showAdvisor() {
        if let target = detector.current(), DesktopDraft.isTarget(target) {
            summonHUD()
        } else {
            // A missing or non-chat target is not permission to reopen the
            // most recent project.  Open only the explicit project picker so
            // the user can choose a project without inheriting another chat.
            openAdvisor(for: nil, autoSelectProject: false,
                        notice: "我还没认出当前对话。请选择项目，或再试一次。")
        }
    }

    private func openAdvisor(for target: ActiveTarget?, autoSelectProject: Bool = true, notice: String = "") {
        if advisor == nil { advisor = AdvisorWindow(settings: settings) }
        guard let advisor else { return }
        hud.hide(immediately: true)
        summonWatchdogWork.cancel()
        advisor.state.onFill = { [weak self, weak advisor] selection in
            guard let self, let advisor, let offer = advisor.captureOffer(selection) else { return }
            self.acceptAdvisor(offer, advisor: advisor)
        }
        advisor.state.onDismiss = { [weak self] in self?.closeAdvisor() }
        advisor.state.onContextCheck = target == nil ? nil : { [weak self, weak advisor] in
            guard let self, let advisor else { return false }
            return self.validateAdvisorContext(advisor)
        }
        // Without a live target there is no trustworthy conversation identity.
        // The caller may show an explicit project picker, but never attach a
        // temporary discussion to a guessed recent project.
        let session = AdvisorSession.forTarget(target)
        advisor.show(engine: engine, session: session, target: target,
                     autoSelectProject: autoSelectProject, notice: notice)
    }

    /// Read the target app directly while the advisor owns the keyboard. The
    /// frontmost app may be Prompt Tab during a brief focus change, so using
    /// only `detector.current()` here would mistake that loss of focus for a
    /// conversation switch. A missing live identity is unsafe for sending.
    private func validateAdvisorContext(_ advisor: AdvisorWindow) -> Bool {
        guard let expected = advisor.destination,
              let app = NSRunningApplication(processIdentifier: expected.pid),
              let current = detector.current(in: app) else {
            advisor.state.invalidateContext(message: "还没确认当前对话，稍后再试。",
                                             stopRequest: !advisor.state.saving)
            return false
        }
        guard current.sameSwitch(as: expected) else {
            let wasVisible = advisor.visible
            updateTarget(current, reason: .focusNotification)
            if wasVisible && !advisor.visible {
                summonNotice.show("当前对话已切换，请重新唤出参谋。", near: current.frame)
            }
            advisor.state.invalidateContext(stopRequest: !advisor.state.saving)
            return false
        }
        advisor.state.markContextVerified()
        return true
    }

    private func closeAdvisor() {
        guard let advisor, advisor.visible else { return }
        if advisor.attached { dismissedTarget = target }
        hudRevealed = false
        advisor.hide()
    }

    // Mouse and keyboard use the same immutable offer and original Codex destination.
    private func acceptAdvisor(_ captured: AdvisorWindow.FillOffer? = nil, advisor expectedAdvisor: AdvisorWindow? = nil) {
        guard let advisor, (expectedAdvisor == nil || advisor === expectedAdvisor),
              let offer = captured ?? advisor.captureOffer() else { return }
        let state = advisor.state
        let target = offer.target
        let before = offer.baseline
        let valid = { [weak self] in
            guard let self, !self.paused, !self.terminating, self.permissionStatus.allGranted,
                  let fresh = self.detector.current(), fresh.acceptsPaste, !fresh.secureInput,
                  fresh.sameDestination(as: target), let current = DraftSnapshot(target: fresh) else { return false }
            return current.selection == before.selection && current.matchesText(before.text)
        }
        let attempt = AdvisorFillCoordinator()
        let value = attempt.insertionText(
            suggestion: offer.suggestion,
            appendingDecision: offer.appendingDecision,
            baselineText: before.text)
        var insertionToken: UUID?
        _ = attempt.start(
            isCurrent: advisor.isCurrent(offer),
            isInserting: state.inserting,
            cursorAtEnd: before.selection == before.endCaret,
            validate: valid,
            activate: {
                insertionToken = advisor.beginInsertion()
                state.insertionIssue = ""
            },
            value: value,
            insert: { [weak self] value, validate in
                guard let self else { return false }
                return self.injector.insert(value, into: target.pid, validate: validate)
            },
            schedule: { callback in
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.09) {
                    Task { @MainActor in callback() }
                }
            },
            observe: { [weak self, weak advisor] in
                guard let self, let advisor,
                      advisor.state.inserting,
                      let token = insertionToken,
                      advisor.insertionIsCurrent(token),
                      advisor.destination?.sameDestination(as: target) == true
                else { return .stale }
                guard let fresh = self.detector.current(),
                      fresh.sameDestination(as: target),
                      let after = DraftSnapshot(target: fresh)
                else { return .pending }
                return after.matchesText(before.text + value) ? .matched : .pending
            },
            setInserting: { state.inserting = $0 },
            confirm: { [weak self, weak advisor] in
                guard let self, let advisor, self.advisor === advisor else { return }
                self.closeAdvisor()
                self.input.reset()
                self.draft.capture(before.text + value)
                self.context.requestFreshDraft(before.text + value)
            },
            fail: { state.insertionIssue = $0 })
    }

    private func updateAdvisor(_ advisor: AdvisorWindow, for target: ActiveTarget) {
        let prefix = advisor.baseline?.text ?? ""
        let application = context.suggestionApplication
        var options: [String] = []
        if application.generatedFrom == prefix || (prefix.isEmpty && application.generatedFrom == nil) {
            let suggestions = context.presenting(draft: prefix)?.nextPrompts ?? []
            if application.mode != .replace {
                options = advisor.state.hasPrefix ? DesktopDraft.adjust(suggestions, for: prefix) : suggestions
            }
        }
        if advisor.state.hasPrefix, let suffix = input.continuation(for: target), !suffix.isEmpty,
           draft.latest == prefix { options.insert(suffix, at: 0) }
        advisor.update(target, options: options)
    }

    private let retirements = DispatchGroup()
    private var engineGeneration = 0
    private let engineReload = DeferredAction()
    private var reloading = false
    private var relaunch = false
    private var dismissedTarget: ActiveTarget?
    private let log = Logger(subsystem: "com.prompttab.app", category: "Engine")
    private let summonLog = Logger(subsystem: "com.prompttab.app", category: "Summon")
    private var summonLogUntil: TimeInterval = 0
    private var lastSummonHUDState: String?
    private let permissions = InputPermissions()
    private var permissionStatus = InputPermissions.Status(accessibility: false, inputMonitoring: false)
    private var accessibilityRetry = AccessibilityRetry()
    private let accessibilityRetryWork = DeferredAction()
    private let requestTermination: @MainActor (AppController) -> Void
    private let hud = GhostBarHUD()
    private let summonNotice = SummonNotice()
    private let input = InputBridge()
    private let summon = SummonHotkey()
    private var electronAccessibility = ElectronAccessibility()
    private var lastElectronCheck: TimeInterval = -.infinity
    private var previousForeground: NSRunningApplication?
    private var summonRetry: SummonRetry?
    private var freshDraftRequestedAt: TimeInterval?
    private let summonWork = DeferredAction()
    private let summonWatchdogWork = DeferredAction()
    private var triggerMode: HUDTriggerMode = .manual
    private var hudRevealed = false
    private let injector = TextInjector()
    private struct UndoOffer {
        enum State { case ready(SuggestionUndo), selecting(SuggestionUndo) }
        let target: ActiveTarget
        let offeredAt: TimeInterval
        var state: State
    }
    private var undoOffer: UndoOffer?
    private let undoCheck = DeferredAction()
    private let undoExpiry = DeferredAction()
    private let suggestionAppendWork = DeferredAction()
    private let suggestionCaretWork = DeferredAction()
    private var suggestionAppendSelection: (target: ActiveTarget, before: DraftSnapshot)?
    private var undoMessage: String?
    private static let undoTargetChanged = "Couldn’t undo because the AI input changed."
    private var statusItem: NSStatusItem?
    private var timer: Timer?
    private var workspaceObservers: [NSObjectProtocol] = []
    private var paused = false
    private lazy var focusObserver = AXFocusObserver { [weak self] notification in
        switch notification {
        case kAXTitleChangedNotification: self?.update()
        case kAXValueChangedNotification: self?.sampleDraft()
        default: self?.update(.focusNotification)
        }
    }
    private var processObserver: DispatchSourceProcess?
    private var target: ActiveTarget?
    private var context = ContextPolling()
    private var draft = DraftPolling()
    private static let warmupPreference = "didSeeFirstSuggestionHUD"
    private var warmup = WarmupGuide(seen: UserDefaults.standard.bool(forKey: AppController.warmupPreference))
    private var suggestionFeedback = SuggestionFeedback()
    private let draftWork = DeferredAction()
    private var terminating = false
    private var engineStatus: SuggestionStatus = .starting
    private var engineFailed: Bool { engineStatus != .starting && engineStatus != .ready }
    private var engineConfigurationIssue: String?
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
        bindHUD()
        bindSettings()
        bindInput()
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
            if self.settings?.store.takeFirstGuide() == true {
                self.windows?.showGuide(activate: false)
            }
        }
    }

    private func bindHUD() {
        summon.action = { [weak self] in self?.summonHUD() }
        syncGeneral()
        hud.text = text
        hud.select = { [weak self] index in _ = self?.applySuggestion(index) }
        hud.selectChoice = { [weak self] index in self?.selectChoice(index) }
        hud.dismiss = { [weak self] in _ = self?.dismissHUD() }
        hud.undo = { [weak self] in _ = self?.undoSuggestion() }
        input.undoSuggestion = { [weak self] in self?.undoSuggestion() ?? false }
        input.draftInteraction = { [weak self] in self?.undoInterruptedByInput() }
        input.draftSubmit = { [weak self] in
            guard let self, let target = self.target, self.canReadDraft(for: target) else { return }
            self.suggestionFeedback.expectSubmission(at: ProcessInfo.processInfo.systemUptime)
        }
        input.suggestionCount = { [weak self] in self?.hud.suggestionCount ?? 0 }
        input.hudVisibleForTarget = { [weak self] fresh in
            guard let self, let target = self.target else { return false }
            return self.hud.isVisible && fresh.sameDestination(as: target)
        }
        input.selectedSuggestionIndex = { [weak self] in self?.hud.selectedSuggestionIndex }
        input.pageSuggestion = { [weak self] in self?.hud.pageSuggestion(by: $0) ?? false }
        input.moveSuggestionSelection = { [weak self] step in self?.hud.moveSelection(by: step) ?? false }
        input.applySuggestion = { [weak self] index in self?.applySuggestion(index) ?? false }
        input.dismissHUD = { [weak self] in self?.dismissHUD() ?? false }
        input.hudContainsPointer = { [weak self] point in
            self?.advisor?.contains(point) == true || self?.hud.containsPointer(point) == true
        }
        input.quickAccept = { [weak self] in
            guard let self, let advisor = self.advisor, let offer = advisor.captureOffer() else { return false }
            DispatchQueue.main.async { [weak self, weak advisor] in
                guard let self, let advisor else { return }
                self.acceptAdvisor(offer, advisor: advisor)
            }
            return true
        }
    }

    private func bindSettings() {
        settings?.generalChanged = { [weak self] in
            self?.syncGeneral()
            self?.update()
        }
        settings?.configChanged = { [weak self] restartEngine in self?.settingsChanged(restartEngine: restartEngine) }
        settings?.restart = { [weak self] in self?.restartApp() }
        settings?.diagnosticState = { [weak self] in
            guard let self else { return "starting" }
            if self.engineFailed { return "failed" }
            return self.engineStatus == .ready ? "connected" : "starting"
        }
        settings?.clearHabits = { [weak self] completion in
            guard let self, !self.reloading else { completion(false); return }
            self.engine.request("habits.clear", as: HealthResult.self) { completion((try? $0.get().ok) == true) }
        }
        settings?.getMainline = { [weak self] path, completion in
            guard let self, !self.reloading else { completion(.failure(RPCProblem.unavailable)); return }
            self.engine.request("mainline.get", repo: path, as: MainlineResult.self, completion: completion)
        }
        settings?.setMainline = { [weak self] path, steps, map, completion in
            guard let self, !self.reloading else { completion(.failure(RPCProblem.unavailable)); return }
            self.engine.request("mainline.set", params: .init(repoPath: path, steps: steps, map: map),
                                as: MainlineSaveResult.self, completion: completion)
        }
        settings?.requestPhrases = { [weak self] request, completion in
            guard let self, !self.reloading else { completion(.failure(RPCProblem.unavailable)); return }
            self.engine.requestPhrases(request, completion: completion)
        }
        settings?.updatePermissions(permissions.check(), initial: true)
    }

    private func bindInput() {
        input.apply = { [weak self] suffix in self?.applyContinuation(suffix) ?? false }
        input.currentTarget = { [weak self] in
            guard let self, !self.terminating else { return nil }
            return self.detector.current()
        }
        input.suggest = { [weak self] prefix, repo, reply in
            guard let self else { return {} }
            return self.engine.suggest(
                prefix: prefix, repo: repo, sessionKey: self.target?.contextSessionKey, completion: reply)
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
                self.hideHUD()
                return
            }
            self.render()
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
        stopObserving()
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
        if !terminating {
            terminating = true
            stopObserving()
        }
        if relaunch {
            let opener = Process()
            opener.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            opener.arguments = ["-g", "-n", Bundle.main.bundleURL.path]
            try? opener.run()
        }
    }

    private func stopObserving() {
        cancelSuggestionAppend()
        settings?.stopKeychainWork()
        timer?.invalidate()
        timer = nil
        engineReload.cancel()
        cancelUndoSelection()
        undoCheck.cancel()
        undoExpiry.cancel()
        cancelSummonRetry()
        summonWatchdogWork.cancel()
        accessibilityRetryWork.cancel()
        hideHUD()
        resetDraft()
        input.stopListening()
        injector.restoreClipboard()
        processObserver?.cancel()
        processObserver = nil
        focusObserver.observe(pid: nil)
        for observer in workspaceObservers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        workspaceObservers.removeAll()
        summonNotice.hide()
        summon.unregister()
        undoOffer = nil
        restoreElectronAccessibility()
    }

    private func observeWorkspace() {
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didLaunchApplicationNotification,
                     NSWorkspace.didTerminateApplicationNotification] {
            workspaceObservers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                MainActor.assumeIsolated {
                    guard let self, !self.terminating,
                        let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                    else { return }
                    switch note.name {
                    case NSWorkspace.didActivateApplicationNotification:
                        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else { return }
                        if app.processIdentifier == getpid(), self.overlayCanPreserveForeground {
                            self.update(.activation)
                            return
                        }
                        if self.target?.pid != app.processIdentifier { self.hideHUD(immediately: true) }
                        if !self.accessibilityRetry.isChecking { self.summonNotice.hide() }
                        if let pending = self.undoOffer, pending.target.pid != app.processIdentifier {
                            self.finishUndo(Self.undoTargetChanged)
                        }
                        self.update(.activation)
                    case NSWorkspace.didLaunchApplicationNotification:
                        if let bundle = app.bundleIdentifier, ElectronAccessibility.bundles.contains(bundle) {
                            self.ensureElectronAccessibility(for: app, available: !self.paused && !self.reloading
                                && self.permissions.check().allGranted, retryIfUnreadable: true)
                        }
                    case NSWorkspace.didTerminateApplicationNotification:
                        self.electronAccessibility.processExited(app.processIdentifier)
                        if self.undoOffer?.target.pid == app.processIdentifier {
                            self.finishUndo(Self.undoTargetChanged)
                            self.hideHUD()
                        }
                    default: break
                    }
                }
            })
        }
    }

    private func ensureElectronAccessibility(
        for app: NSRunningApplication, available: Bool = true, retryIfUnreadable: Bool = false
    ) {
        guard available, !app.isTerminated, let bundle = app.bundleIdentifier else { return }
        if bundle != TargetPolicy.codex {
            guard app.isFinishedLaunching, detector.watchedApplication()?.processIdentifier == app.processIdentifier else { return }
        }
        electronAccessibility.ensureEnabled(
            pid: app.processIdentifier, bundle: bundle, available: available, retryIfUnreadable: retryIfUnreadable)
    }

    private func restoreElectronAccessibility() {
        electronAccessibility.restore { pid in
            guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
                let bundle = app.bundleIdentifier else { return false }
            return ElectronAccessibility.bundles.contains(bundle)
        }
    }

    private enum UpdateReason { case periodic, focusNotification, activation, summon, summonRetry }

    private var overlayCanPreserveForeground: Bool {
        (advisor?.attached == true || hud.isVisible || summonNotice.isVisible) && NSApp.keyWindow?.canBecomeKey != true
    }

    private func foregroundApplication(_ frontmost: NSRunningApplication?, summoning: Bool = false) -> NSRunningApplication? {
        guard let frontmost else { return nil }
        let own = getpid()
        if frontmost.processIdentifier != own { previousForeground = frontmost }
        let previous = previousForeground.flatMap { $0.isTerminated ? nil : $0 }
        let preserve = overlayCanPreserveForeground || (summoning && NSApp.keyWindow?.canBecomeKey != true)
        let pid = SummonForeground.pid(frontmost: frontmost.processIdentifier, own: own,
                                       previous: previous?.processIdentifier, overlayFocused: preserve)
        return pid == frontmost.processIdentifier ? frontmost : previous
    }

    private func update(_ reason: UpdateReason = .periodic) {
        guard !terminating else { return }
        if !accessibilityRetry.isChecking { permissionStatus = permissions.check() }
        settings?.updatePermissions(permissionStatus)
        let enabled = !paused && permissionStatus.allGranted && !reloading
        if !enabled {
            hudRevealed = false
            advisor?.hide()
            lastElectronCheck = -.infinity
        }
        input.setListening(enabled)
        updateStatusItem()
        let frontmost = NSWorkspace.shared.frontmostApplication
        if let advisor, advisor.interacting, enabled, !IsSecureEventInputEnabled(),
           frontmost?.processIdentifier == advisor.destination?.pid || frontmost?.processIdentifier == getpid() {
            // Keep protecting the active composer from a transient focus loss,
            // but still verify the target app's own focused window. Without
            // this check an in-progress chat could remain bound to an older
            // same-project thread indefinitely.
            _ = validateAdvisorContext(advisor)
            return
        }
        let foreground = foregroundApplication(frontmost, summoning: reason == .summon || summonRetry != nil)
        let overlayFocused = frontmost?.processIdentifier == getpid() && foreground?.processIdentifier != getpid()
            && overlayCanPreserveForeground
        let secure = IsSecureEventInputEnabled()
        let authorization = SummonFailure.authorization(frontmostBundle: foreground?.bundleIdentifier, secureInput: secure)
        if summonNotice.isVisible, !accessibilityRetry.isChecking, authorization == nil, let foreground,
            let frame = detector.focusedWindowFrame(pid: foreground.processIdentifier) {
            summonNotice.move(near: frame)
        }
        let app = enabled ? detector.watchedApplication(in: foreground) : nil
        let reason = accessibilityRetry.takeRetry(for: app?.processIdentifier) ? .summon : reason
        let now = ProcessInfo.processInfo.systemUptime
        if reason == .summon { beginSummon(in: app, now: now, secure: secure) }
        let tracingSummon = reason == .summon || summonRetry != nil
        let canDetect = enabled && (!tracingSummon || authorization == nil)
        if canDetect { prepareAccessibility(for: app, now: now, reason: reason) }
        focusObserver.observe(pid: canDetect ? app?.processIdentifier : nil)
        var secureFocus = false
        let current = canDetect ? detector.current(in: app, tracingSummon: tracingSummon) { secureFocus = true } : nil
        if tracingSummon {
            summonLog.notice("target reason=\(String(describing: reason), privacy: .public) bundle=\(foreground?.bundleIdentifier ?? "-", privacy: .public) pid=\(foreground?.processIdentifier ?? 0) watched=\(app != nil) currentNil=\(current == nil) acceptsPaste=\(current?.acceptsPaste == true) enabled=\(enabled) overlayFocused=\(overlayFocused) windowFrame=\(String(describing: current?.frame), privacy: .public)")
        }
        if tracingSummon {
            let failure = authorization ?? SummonFailure.authorization(frontmostBundle: nil, secureInput: secureFocus)
            if failure != nil || !enabled {
                cancelSummonRetry()
                updateTarget(nil, reason: .summon, failure: failure)
                return
            }
        }
        if let retry = summonRetry {
            let foregroundPID = foreground?.processIdentifier
            let decision = retry.decision(
                frontmostPID: foregroundPID, hasFocus: current?.pid == foregroundPID && current?.acceptsPaste == true,
                now: ProcessInfo.processInfo.systemUptime, overlayFocused: overlayFocused)
            summonLog.notice("retry decision=\(String(describing: decision), privacy: .public) pid=\(foregroundPID ?? 0)")
            switch decision {
            case .retry:
                scheduleSummonRetry(until: retry.deadline)
                return
            case .reveal, .timeout:
                cancelSummonRetry()
                updateTarget(current, reason: .summon)
                return
            case .cancel:
                cancelSummonRetry()
                if !overlayFocused {
                    updateTarget(foregroundPID == app?.processIdentifier ? current : nil, reason: .activation)
                }
                showSummonFailure(foreground: foreground)
                return
            }
        }
        if reason != .summon && enabled && overlayFocused && current == nil { return }
        updateTarget(current, reason: reason)
    }

    private func prepareAccessibility(for app: NSRunningApplication?, now: TimeInterval, reason: UpdateReason) {
        let retry = reason == .activation || reason == .summon
        // Read back periodically because Electron can reset the attribute after launch.
        if now - lastElectronCheck >= 1.5 {
            lastElectronCheck = now
            for bundle in ElectronAccessibility.bundles {
                for running in NSRunningApplication.runningApplications(withBundleIdentifier: bundle) {
                    ensureElectronAccessibility(for: running, retryIfUnreadable: retry)
                }
            }
        } else if retry, let app {
            ensureElectronAccessibility(for: app, retryIfUnreadable: true)
        }
    }

    private func beginSummon(in app: NSRunningApplication?, now: TimeInterval, secure: Bool) {
        summonLogUntil = now + 15
        lastSummonHUDState = nil
        summonLog.notice("begin bundle=\(app?.bundleIdentifier ?? "-", privacy: .public) pid=\(app?.processIdentifier ?? 0) secureInput=\(secure)")
        cancelSummonRetry()
        summonWatchdogWork.cancel()
        guard let app, !secure else { return }
        summonRetry = SummonRetry(pid: app.processIdentifier, startedAt: now)
    }

    private func scheduleSummonRetry(until deadline: TimeInterval) {
        guard !summonWork.isScheduled else {
            summonLog.notice("retry already scheduled")
            return
        }
        let delay = min(SummonRetry.interval, max(0, deadline - ProcessInfo.processInfo.systemUptime))
        summonLog.notice("retry scheduled delay=\(delay)")
        summonWork.schedule(after: delay) { [weak self] in self?.update(.summonRetry) }
    }

    private func cancelSummonRetry() {
        summonRetry = nil
        summonWork.cancel()
    }

    private func updateTarget(_ current: ActiveTarget?, reason: UpdateReason, failure: SummonFailure? = nil) {
        let sessionChanged = SessionSwitch.isSwitch(from: target, to: current)
        let destinationChanged = target.map { current?.sameDestination(as: $0) != true } ?? (current != nil)
        let presentation = SummonPresentation(
            explicit: reason == .summon, acceptsPaste: current?.acceptsPaste == true, wasRevealed: hudRevealed,
            hasTarget: current != nil, sessionChanged: sessionChanged, destinationChanged: destinationChanged,
            hadTarget: target != nil)
        if reason == .summon {
            summonLog.notice("presentation revealed=\(presentation.revealed) clearDismissal=\(presentation.clearDismissal) hideForSwitch=\(presentation.hideForSwitch) showFailure=\(presentation.showFailure) sessionChanged=\(sessionChanged) destinationChanged=\(destinationChanged)")
        }
        if let current { settings?.record(current) }
        if presentation.clearDismissal {
            dismissedTarget = nil
        } else if let dismissedTarget,
            (NSWorkspace.shared.frontmostApplication?.processIdentifier != dismissedTarget.pid
                || current.map { !$0.sameSwitch(as: dismissedTarget) } == true) {
            self.dismissedTarget = nil
        }
        if advisor?.attached == true && (destinationChanged || sessionChanged) { advisor?.hide() }
        if presentation.hideForSwitch { hideHUD(immediately: true) }
        if sessionChanged {
            context.switchTarget(hasTarget: current != nil)
            if let previous = target {
                engine.notify("context.unwatch", params: .init(repoPath: previous.repo, sessionKey: previous.contextSessionKey))
            }
        }
        if destinationChanged {
            cancelSuggestionAppend()
            undoCheck.cancel()
            if undoOffer != nil { finishUndo(Self.undoTargetChanged) }
            resetDraft()
        }
        if current?.terminalSession != target?.terminalSession {
            processObserver?.cancel()
            processObserver = current?.terminalSession.map(makeProcessObserver)
        }
        hudRevealed = presentation.revealed
        if reason == .summon || destinationChanged || sessionChanged {
            hud.resetSummon(active: reason == .summon && presentation.revealed)
        }
        target = current
        focusObserver.observeDraft(current.flatMap { DesktopDraft.isTarget($0) ? $0.focus : nil })
        input.updateTarget(current)
        if reason == .summon {
            if presentation.showFailure {
                showSummonFailure(failure, foreground: foregroundApplication(NSWorkspace.shared.frontmostApplication, summoning: true))
            } else if let current {
                summonNotice.hide()
                if DesktopDraft.isTarget(current) {
                    openAdvisor(for: current)
                } else {
                    startSummonWatchdog(near: current.frame)
                }
            }
        }
        render()
        if reason == .summon, let current, DesktopDraft.isTarget(current) {
            refreshDraftAfterDisplay()
        } else {
            sampleDraft()
        }
        fetchIfNeeded()
    }

    private func fetchIfNeeded(draftOnly: Bool = false) {
        guard !terminating, !reloading, !context.fetching else { return }
        let eligible = target.map(canReadDraft(for:)) ?? false
        guard !eligible || !draft.isTyping || context.forceRequested else { return }
        guard let fetch = context.beginFetch(draft: eligible ? draft.value : nil, draftOnly: draftOnly) else { return }
        let generation = engineGeneration
        if let target {
            fetchContext(for: target, generation: generation, draftChanged: fetch == .draftChanged)
        } else {
            context.schedule(.idle)
            engine.request("health", as: HealthResult.self) { [weak self] result in
                guard let self, !self.terminating, self.engineGeneration == generation else { return }
                self.context.finishFetch()
                defer { self.fetchIfNeeded(draftOnly: true) }
                switch result {
                case .success(let status):
                    self.updateCloudStatus(status)
                    self.updateEngineStatus()
                case .failure(let error): self.updateEngineStatus(error)
                }
            }
        }
    }

    private func resetDraft() {
        draft.reset()
        freshDraftRequestedAt = nil
        draftWork.cancel()
        suggestionFeedback.discardDraft()
    }

    private func canReadDraft(for target: ActiveTarget) -> Bool {
        DesktopDraft.canRead(target, frontmostPID: NSWorkspace.shared.frontmostApplication?.processIdentifier,
                             secureEventInput: IsSecureEventInputEnabled())
    }

    private func refreshDraftAfterDisplay() {
        freshDraftRequestedAt = ProcessInfo.processInfo.systemUptime
        sampleDraft()
    }

    private func sampleDraft() {
        guard !terminating, let target else { return }
        guard canReadDraft(for: target) else { suggestionFeedback.discardDraft(); return }
        guard let generation = draft.beginRead() else { return }
        detector.readDraft(for: target) { [weak self] text, sampledAt in
            guard let self else { return }
            let valid = !self.terminating && self.target?.sameDestination(as: target) == true
                && self.canReadDraft(for: target)
            let requestedAt = self.freshDraftRequestedAt
            let predatesRequest = requestedAt.map { sampledAt < $0 } ?? false
            let previous = self.draft.latest
            let wasTyping = self.draft.isTyping
            let observed = self.draft.finishRead(generation, text: valid && !predatesRequest ? text : nil, at: sampledAt)
            if predatesRequest || (!valid && requestedAt != nil) {
                self.sampleDraft()
                return
            }
            guard observed, let text else { return }
            if requestedAt != nil {
                self.freshDraftRequestedAt = nil
                self.draft.capture(text)
                self.context.requestFreshDraft(text)
                self.render()
            }
            let feedback = self.suggestionFeedback.observeDraft(text, at: sampledAt)
            self.recordSuggestion(feedback, repo: target.repo)
            self.draftWork.cancel()
            if let delay = self.draft.delay(at: ProcessInfo.processInfo.systemUptime) {
                self.draftWork.schedule(after: min(0.1, delay)) { [weak self] in self?.sampleDraft() }
            }
            self.fetchIfNeeded(draftOnly: true)
            if previous != text || wasTyping != self.draft.isTyping { self.render() }
        }
    }

    private func contextParams(for target: ActiveTarget) -> RPCRequest.Params {
        guard let sessionKey = target.contextSessionKey else {
            return .init(repoPath: target.repo, appBundle: target.appBundle,
                         verificationAnswer: context.verificationAnswer, supportsVerification: true)
        }
        let draftText = canReadDraft(for: target) ? context.lastDraft : nil
        return RPCRequest.Params(
            repoPath: target.repo, sessionKey: sessionKey,
            sessionTitle: target.repositorySource == .sessionUnlocated ? nil : target.sessionTitle,
            appBundle: target.appBundle, viewportText: detector.viewportText(for: target),
            draftText: draftText, verificationAnswer: context.verificationAnswer, supportsVerification: true)
    }

    private func fetchContext(for target: ActiveTarget, generation: Int, draftChanged: Bool) {
        let params = contextParams(for: target)
        let expected = context.session(for: target)
        switch context.request(for: target, title: params.sessionTitle, draftChanged: draftChanged) {
        case .watch(let force):
            watchContext(params: params, expected: expected, generation: generation, force: force)
        case .get(let force, let refresh):
            loadContext(params: force ? params.forced() : params, expected: expected, generation: generation, refresh: refresh)
        }
    }

    private func watchContext(params: RPCRequest.Params, expected: ContextPolling.Session, generation: Int, force: Bool) {
        let watchParams = force ? params.forced() : params
        engine.request("context.watch", params: watchParams, as: WatchResult.self) { [weak self] response in
            guard let self, !self.terminating, self.engineGeneration == generation else { return }
            guard self.isCurrent(expected) else {
                self.context.finishFetch()
                self.fetchIfNeeded(draftOnly: true)
                return
            }
            switch response {
            case .success(let status):
                self.context.markWatched(expected, refreshed: force)
                self.engine.request("mainline.get", repo: params.repoPath, as: MainlineResult.self) { [weak self] result in
                    guard let self, self.engineGeneration == generation, self.isCurrent(expected),
                          case .success(let value) = result else { return }
                    self.settings?.rememberRoute(value, for: params.repoPath)
                    self.render()
                }
                self.updateCloudStatus(status)
                if self.context.forceRequested {
                    self.context.finishFetch()
                    self.fetchIfNeeded(draftOnly: true)
                    return
                }
                self.loadContext(params: params, expected: expected, generation: generation, refresh: false)
            case .failure(let error):
                self.context.finishFetch()
                self.context.updating = false
                self.context.loading = error as? RPCProblem == .starting
                self.updateEngineStatus(error)
                self.render()
                self.fetchIfNeeded(draftOnly: true)
            }
        }
    }

    private func loadContext(
        params: RPCRequest.Params, expected: ContextPolling.Session, generation: Int, refresh: Bool
    ) {
        if refresh {
            // Best effort: an engine that predates `context.refresh` answers "Method not found".
            context.markRefreshed(expected)
            engine.notify("context.refresh", params: params.forced())
        }
        engine.request("context.get", params: params, as: SuggestionContextResult.self) { [weak self] response in
            guard let self, !self.terminating, self.engineGeneration == generation else { return }
            self.context.finishFetch()
            defer { self.fetchIfNeeded(draftOnly: true) }
            guard self.isCurrent(expected), !self.context.forceRequested else { return }
            switch response {
            case .success(let result):
                guard self.accepts(result.brief?.brief, for: expected) else { return }
                self.updateEngineStatus()
                let ready = result.state == "ready"
                self.context.receiveSuggestions(result, draft: params.draftText)
                self.context.loading = !ready && self.context.brief == nil
                self.context.schedule(ready ? .ready : .pending)
            case .failure(let error):
                self.context.updating = false
                self.context.loading = error as? RPCProblem == .starting
                self.updateEngineStatus(error)
            }
            self.render()
        }
    }

    private func isCurrent(_ expected: ContextPolling.Session) -> Bool {
        target.map(context.session(for:)) == expected
    }

    private func accepts(_ brief: Brief?, for expected: ContextPolling.Session) -> Bool {
        brief?.sessionKey == nil || brief?.sessionKey == expected.sessionKey
    }

    private func updateEngineStatus(_ error: Error? = nil) {
        let previous = engineStatus
        switch error as? RPCProblem {
        case .starting: engineStatus = .starting
        case .bunNotFound: engineStatus = .missingRuntime
        case .engineNotFound: engineStatus = .missingFiles
        default: engineStatus = error == nil ? .ready : .unavailable
        }
        if engineStatus != previous {
            // The state is an allowlisted message, never an RPC payload or error description.
            log.notice("\(self.engineStatus.rawValue, privacy: .public)")
        }
        if engineStatus == .starting { context.nextFetch = .distantPast }
        updateStatusItem()
    }

    private func updateCloudStatus(_ status: EngineCloudStatus) {
        engineConfigurationIssue = status.configurationIssue
    }

    private var statusCopy: StatusMenuCopy {
        StatusMenuCopy(text: text, engineStatus: engineStatus, paused: paused, hasPermissions: permissionStatus.allGranted,
                       localIssue: configurationIssue, engineIssue: engineConfigurationIssue, openFailed: configurationOpenFailed)
    }

    private func updateStatusItem() {
        guard let button = statusItem?.button else { return }
        let status = statusCopy
        let symbol = status.symbol
        if statusSymbol != symbol {
            button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: "Prompt Tab")
            statusSymbol = symbol
        }
        let keyStatus = settings?.keyReadStatus.map { [text($0.messageKey)] } ?? []
        button.toolTip = (["Prompt Tab"] + keyStatus + [status.label] + status.configurationMessages
                          + (undoMessage.map { [text($0)] } ?? []))
            .joined(separator: "\n")
    }

    private func render() {
        var outcome = "no target or dismissed"
        defer {
            if summonWatchdogWork.isScheduled, hud.summonVisibilityIssue == nil { summonWatchdogWork.cancel() }
            traceSummonHUD(outcome)
        }
        guard !terminating, let target, dismissedTarget?.sameSwitch(as: target) != true else {
            hideHUD()
            return
        }
        if let advisor, advisor.visible {
            if advisor.attached { updateAdvisor(advisor, for: target) }
            return
        }
        let library = input.libraryList(for: target)
        guard triggerMode == .automatic || hudRevealed || library != nil || undoOffer != nil else {
            outcome = "manual HUD not revealed"
            hideHUD()
            return
        }
        let canWarmUp = library == nil && input.continuation(for: target) == nil && canReadDraft(for: target)
        let offersWarmup = canWarmUp && warmup.offersCards(draft: draft.latest)
        if warmup.isShowing && !offersWarmup { warmup.finish() }
        let verification = context.verificationForPresentation(typing: draft.isTyping)
        let choices = offersWarmup
            ? HUDChoices(title: text(IntentCopy.starterTitle), options: IntentCopy.starters.map { text($0) })
            : verification.map { HUDChoices(title: $0.question, options: $0.options,
                accessibilityTitle: text(IntentCopy.verify) + ". " + $0.question) }
        outcome = "show requested"
        let presented = context.presenting(draft: draft.latest)
        hud.show(
            presented, continuation: input.continuation(for: target), library: library, on: target.frame,
            anchor: target.inputFrame, pasteEnabled: target.acceptsPaste,
            mode: input.mode, project: target.projectLabel(text),
            loading: context.loading && !engineFailed, numberShortcuts: input.numberShortcuts,
            showWhenEmpty: hudRevealed && target.acceptsPaste, showsUndo: undoOffer != nil && target.acceptsPaste,
            largeMainlineText: settings?.largeMainlineText ?? false,
            appending: context.applyMode == .continue,
            draftPreview: context.applyMode == .continue
                ? draft.latest.flatMap { HUDSuggestionText.Continuation(draft: $0) } : nil,
            updating: (draft.isTyping || context.updating) && !engineFailed, choices: choices,
            application: context.suggestionApplication,
            route: settings?.route(for: target.repo)?.located(using: presented, draft: draft.latest))
        if hud.isVisible && library == nil && target.acceptsPaste && (!canWarmUp || draft.latest != nil)
            && warmup.presented(cards: offersWarmup && hud.hasChoices) {
            UserDefaults.standard.set(true, forKey: Self.warmupPreference)
        }
        let feedback = suggestionFeedback.show(Array(hud.visiblePrompts), at: ProcessInfo.processInfo.systemUptime)
        recordSuggestion(feedback, repo: target.repo)
    }

    private func traceSummonHUD(_ outcome: String) {
        guard ProcessInfo.processInfo.systemUptime < summonLogUntil else { return }
        let state = "render=\(outcome) bundle=\(target?.appBundle ?? "-") pid=\(target?.pid ?? 0) "
            + "hudVisible=\(hud.isVisible) suggestionCount=\(hud.suggestionCount) noticeVisible=\(summonNotice.isVisible) "
            + hud.windowDiagnostics
        guard state != lastSummonHUDState else { return }
        lastSummonHUDState = state
        summonLog.notice("\(state, privacy: .public)")
    }

    private func selectChoice(_ index: Int) {
        if warmup.isShowing {
            applyStarter(index)
            return
        }
        guard let verification = context.verificationForPresentation(typing: draft.isTyping),
            verification.options.indices.contains(index),
            let target, detector.current()?.sameDestination(as: target) == true else { return }
        context.requestFreshDraft(draft.latest, answer: verification.options[index])
        render()
        fetchIfNeeded(draftOnly: true)
    }

    private func applyStarter(_ index: Int) {
        guard IntentCopy.starters.indices.contains(index), draft.latest == "", let target,
            permissionStatus.allGranted, canReadDraft(for: target) else { return }
        let prompt = text(IntentCopy.starters[index])
        var undo: SuggestionUndo?
        guard injector.insert(prompt, into: target.pid, validate: {
            guard let fresh = self.validInsertionTarget(target),
                let before = DraftSnapshot(target: fresh), before.matchesText("") else { return false }
            undo = SuggestionUndo(before: before, inserted: prompt)
            return true
        }) else { return }
        warmup.finish()
        freshDraftRequestedAt = nil
        draftWork.cancel()
        draft.capture(prompt)
        context.requestFreshDraft(prompt, answer: prompt)
        offerUndo(undo, for: target)
        fetchIfNeeded(draftOnly: true)
    }

    private func hideHUD(immediately: Bool = false) {
        warmup.finish()
        let feedback = suggestionFeedback.show([], at: ProcessInfo.processInfo.systemUptime)
        if let target { recordSuggestion(feedback, repo: target.repo) }
        hud.hide(immediately: immediately)
    }

    private func recordSuggestion(_ feedback: SuggestionFeedback.Observation?, repo: String) {
        guard let feedback else { return }
        engine.recordSuggestion(feedback, repo: repo)
    }

    private func makeProcessObserver(_ session: TTYSession) -> DispatchSourceProcess {
        let observer = DispatchSource.makeProcessSource(
            identifier: pid_t(session.processGroup),
            eventMask: [.exit, .exec], queue: .main)
        observer.setEventHandler { [weak self] in self?.update() }
        observer.resume()
        return observer
    }

    private func dismissHUD() -> Bool {
        if let advisor, advisor.visible {
            guard !advisor.interacting else { return false }
            closeAdvisor()
            return true
        }
        guard hud.isVisible, let target else { return false }
        cancelSuggestionAppend()
        let feedback = suggestionFeedback.dismiss(at: ProcessInfo.processInfo.systemUptime)
        recordSuggestion(feedback, repo: target.repo)
        dismissedTarget = target
        hudRevealed = false
        hud.resetSummon()
        summonWatchdogWork.cancel()
        cancelUndoSelection()
        undoExpiry.cancel()
        undoOffer = nil
        hideHUD(immediately: true)
        return true
    }

    private func applySuggestion(_ index: Int) -> Bool {
        guard !terminating, !paused, !isSelectingForUndo, permissionStatus.allGranted,
            let suggestion = hud.prompt(at: index), let target, let fresh = validInsertionTarget(target) else { return false }
        guard suggestionAppendSelection == nil else { return true }
        if fresh.terminalSession != nil {
            let separator = DraftSeparator.beforeSuggestion(after: nil, suggestion: suggestion, terminal: true)
            guard injector.insert(suggestion, into: fresh.pid, separator: separator,
                                  validate: { self.validInsertionTarget(fresh) != nil }) else { return false }
            adoptSuggestion(separator.rawValue + suggestion, repo: fresh.repo, expectedDraft: nil)
            offerUndo(nil, for: fresh)
            return true
        }
        guard let before = DraftSnapshot(target: fresh) else { return false }
        let application = hud.application(at: index) ?? context.suggestionApplication
        let staleAppend = application.mode == .append && application.generatedFrom.map {
            DesktopDraft.hasSignificantChange(from: $0, to: DesktopDraft.boundedText(before.text))
        } == true
        if staleAppend || application.mode == .replace || (application.mode == .continue
            && !application.canApplyContinuation(to: DesktopDraft.boundedText(before.text), sampledDraft: draft.latest)) {
            refreshDraftAfterDisplay()
            return true
        }
        if before.selection == before.endCaret {
            return appendSuggestion(suggestion, to: before, in: fresh)
        }
        guard injector.moveCaretToDraftEnd(before, in: fresh) else { return false }
        suggestionAppendSelection = (fresh, before)
        // Chromium acknowledges the caret request before its renderer applies it.
        suggestionAppendWork.schedule(after: 0.06) { [weak self] in
            guard let self, let pending = self.suggestionAppendSelection else { return }
            if self.appendSuggestion(suggestion, to: pending.before, in: pending.target) {
                self.suggestionAppendSelection = nil
            } else {
                self.cancelSuggestionAppend()
            }
        }
        return true
    }

    private func appendSuggestion(_ suggestion: String, to before: DraftSnapshot, in target: ActiveTarget) -> Bool {
        let separator = DraftSeparator.beforeSuggestion(after: before.text, suggestion: suggestion, terminal: false)
        let added = separator.rawValue + suggestion
        let atEnd = DraftSnapshot(text: before.text, selection: before.endCaret)
        guard let undo = SuggestionUndo(before: atEnd, inserted: added, preserving: before.selection) else { return false }
        let inserted = injector.insert(suggestion, into: target.pid, separator: separator) {
            guard !self.terminating, !self.paused, self.permissionStatus.allGranted,
                let fresh = self.validInsertionTarget(target), let current = DraftSnapshot(target: fresh)
            else { return false }
            return current.selection == atEnd.selection && current.matchesText(before.text)
        }
        guard inserted else { return false }
        let complete = before.text + added
        adoptSuggestion(complete, repo: target.repo, expectedDraft: DesktopDraft.boundedText(complete))
        offerUndo(undo, for: target)
        restoreSuggestionCaret(undo, in: target, attempts: 5)
        return true
    }

    private func restoreSuggestionCaret(_ edit: SuggestionUndo, in target: ActiveTarget, attempts: Int) {
        guard attempts > 0 else { return }
        suggestionCaretWork.schedule(after: 0.06) { [weak self] in
            guard let self, case .ready = self.undoOffer?.state,
                self.target?.sameDestination(as: target) == true else { return }
            if !self.injector.restoreCaretAfterAppend(edit, in: target) {
                self.restoreSuggestionCaret(edit, in: target, attempts: attempts - 1)
            }
        }
    }

    private func cancelSuggestionAppend() {
        suggestionAppendWork.cancel()
        suggestionCaretWork.cancel()
        guard let pending = suggestionAppendSelection else { return }
        suggestionAppendSelection = nil
        injector.restoreCaretAfterCancelledAppend(pending.before, in: pending.target)
    }

    private func adoptSuggestion(_ text: String, repo: String, expectedDraft: String?) {
        let feedback = suggestionFeedback.adopt(text, expectedDraft: expectedDraft,
                                                at: ProcessInfo.processInfo.systemUptime)
        recordSuggestion(feedback, repo: repo)
    }

    private func applyContinuation(_ suffix: String?) -> Bool {
        guard !terminating, !paused, !isSelectingForUndo, suggestionAppendSelection == nil, permissionStatus.allGranted,
            let suffix, suffix == hud.visibleContinuation, let target, target.acceptsPaste else { return false }
        var undo: SuggestionUndo?
        let inserted = injector.insert(suffix, into: target.pid) {
            guard let fresh = self.validInsertionTarget(target) else { return false }
            undo = self.makeUndo(for: fresh, adding: suffix)
            return true
        }
        if inserted { offerUndo(undo, for: target) }
        return inserted
    }

    private func offerUndo(_ undo: SuggestionUndo?, for target: ActiveTarget) {
        undoCheck.cancel()
        undoExpiry.cancel()
        undoOffer = undo.map {
            UndoOffer(target: target, offeredAt: ProcessInfo.processInfo.systemUptime, state: .ready($0))
        }
        if undoOffer != nil {
            undoExpiry.schedule(after: SuggestionUndo.offerDuration) { [weak self] in self?.discardUndoOffer() }
        }
        undoMessage = nil
        updateStatusItem()
        render()
    }

    private func makeUndo(for target: ActiveTarget, adding text: String) -> SuggestionUndo? {
        // A terminal's range can identify scrollback rather than the editable agent draft.
        guard let before = DraftSnapshot(target: target) else { return nil }
        return SuggestionUndo(before: before, inserted: text)
    }

    private func validInsertionTarget(_ target: ActiveTarget) -> ActiveTarget? {
        guard let fresh = detector.current(), fresh.acceptsPaste, fresh.sameDestination(as: target) else {
            hideHUD()
            return nil
        }
        return fresh
    }

    private var isSelectingForUndo: Bool {
        if case .selecting = undoOffer?.state { return true }
        return false
    }

    private func undoInterruptedByInput() {
        cancelSuggestionAppend()
        discardUndoOffer()
    }

    private func discardUndoOffer() {
        guard undoOffer != nil else { return }
        cancelUndoSelection()
        undoExpiry.cancel()
        undoOffer = nil
        render()
    }

    private func cancelUndoSelection() {
        guard let offer = undoOffer, case .selecting(let edit) = offer.state else { return }
        undoCheck.cancel()
        if let fresh = detector.current(), fresh.acceptsPaste, fresh.sameDestination(as: offer.target) {
            injector.cancelUndoSelection(edit, in: fresh)
        }
    }

    private func undoSuggestion() -> Bool {
        guard !terminating, !paused, permissionStatus.allGranted, hud.isUndoVisible,
            let offer = undoOffer else { return false }
        guard SuggestionUndo.isRecent(offeredAt: offer.offeredAt, now: ProcessInfo.processInfo.systemUptime) else {
            discardUndoOffer()
            return false
        }
        if isSelectingForUndo || suggestionAppendSelection != nil { return true }
        suggestionCaretWork.cancel()
        guard let fresh = validInsertionTarget(offer.target) else {
            finishUndo(Self.undoTargetChanged)
            return false
        }
        switch offer.state {
        case .ready(let edit):
            let result = injector.selectUndoRange(edit, in: fresh)
            if result == .selecting {
                undoOffer?.state = .selecting(edit)
                // Chromium applies AX selection through its renderer. Read it back on the next turn.
                undoCheck.schedule(after: 0.06) { [weak self] in self?.applySelectedUndo() }
            } else {
                showUndoFailure(result, near: fresh.frame)
                return false
            }
        case .selecting: break
        }
        return true
    }

    private func applySelectedUndo() {
        guard let offer = undoOffer, case .selecting(let edit) = offer.state else { return }
        guard let fresh = validInsertionTarget(offer.target) else {
            finishUndo(Self.undoTargetChanged)
            return
        }
        let result = injector.applyUndo(edit, in: fresh)
        if result == .posted {
            finishUndo(result.messageKey)
            input.reset()
            undoCheck.schedule(after: 0.18) { [weak self] in self?.confirmUndo(edit, in: fresh) }
            render()
        } else {
            cancelUndoSelection()
            showUndoFailure(result, near: fresh.frame)
        }
    }

    private func showUndoFailure(_ result: TextInjector.UndoResult, near frame: CGRect) {
        finishUndo(result.messageKey)
        summonNotice.show(text(result.messageKey), near: frame)
        render()
    }

    private func confirmUndo(_ edit: SuggestionUndo, in target: ActiveTarget) {
        guard !terminating, let fresh = detector.current(), fresh.acceptsPaste, fresh.sameDestination(as: target),
            let draft = DraftSnapshot(target: fresh) else { return }
        guard edit.isRestored(draft) else { return }
        injector.restoreCaretAfterUndo(edit, in: fresh)
        undoMessage = "Added text removed."
        updateStatusItem()
    }

    private func finishUndo(_ message: String) {
        undoCheck.cancel()
        undoExpiry.cancel()
        undoOffer = nil
        undoMessage = message
        hudRevealed = false
        updateStatusItem()
    }

    private func applyLibrary(_ prompt: LibraryPrompt, deleting count: Int) -> Bool {
        guard !isSelectingForUndo, hud.isLibraryVisible, let target, target.acceptsPaste else { return false }
        let typed = String(input.prefix.suffix(count))
        let inserted = injector.insert(prompt.text, into: target.pid, deleting: count) {
            guard let fresh = self.validInsertionTarget(target) else { return false }
            if let position = fresh.textBeforeCursor(utf16Length: typed.utf16.count + 1) {
                return !position.selecting && DraftSeparator.matchesTypedPrefix(typed, beforeCursor: position.text)
            }
            return true
        }
        if inserted { discardUndoOffer() }
        return inserted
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
        if restartEngine, !reloading {
            engineReload.schedule(after: 0.4) { [weak self] in self?.restartEngine() }
        }
        update()
    }

    @objc private func restartEngine() {
        guard let settings, !terminating else { return }
        engineReload.cancel()
        if reloading { return }
        reloading = true
        engineGeneration += 1
        let lastDraft = context.lastDraft
        context = ContextPolling()
        context.lastDraft = lastDraft
        engineStatus = .starting
        engineConfigurationIssue = nil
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
                self.advisor?.replaceEngine(self.engine)
                self.reloading = false
                self.context.nextFetch = .distantPast
                self.update()
            }
        }
    }

    @objc private func summonHUD() {
        guard !terminating else { return }
        let app = NSWorkspace.shared.frontmostApplication
        summonLog.notice("requested frontmostBundle=\(app?.bundleIdentifier ?? "-", privacy: .public) pid=\(app?.processIdentifier ?? 0)")
        dismissedTarget = nil
        update(.summon)
    }

    private func showSummonFailure(_ failure: SummonFailure? = nil, foreground app: NSRunningApplication?) {
        let feedback = failure ?? SummonFailure.unavailableInput(
            paused: paused, permissionsGranted: permissionStatus.allGranted, reloading: reloading)
        summonLog.notice("failure decision=\(String(describing: feedback), privacy: .public) accessibilityChecking=\(self.accessibilityRetry.isChecking)")
        if feedback == .authorizationWindow {
            summonNotice.show(text(feedback.messageKey), near: nil)
            return
        }
        let frame = app.flatMap { detector.focusedWindowFrame(pid: $0.processIdentifier) }
        if accessibilityRetry.isChecking {
            summonNotice.show(text(IntentCopy.waitingForAccessibility), near: frame, retain: true)
            return
        }
        if feedback == .permissions && !permissionStatus.accessibility {
            summonNotice.show(text(IntentCopy.accessibility), near: frame,
                buttonTitle: text(IntentCopy.openAccessibility), retain: true) { [weak self] in
                self?.openAccessibilitySettings(for: app?.processIdentifier, near: frame)
            }
            return
        }
        summonNotice.show(text(feedback.messageKey), near: frame)
    }

    private func startSummonWatchdog(near frame: CGRect) {
        summonWatchdogWork.schedule(after: SummonWatchdog.delay) { [weak self] in
            guard let self, let reason = self.hud.summonVisibilityIssue,
                let feedback = SummonWatchdog.notice(for: reason) else { return }
            self.summonLog.notice("watchdog=fired reason=\(reason.rawValue, privacy: .public) \(self.hud.windowDiagnostics, privacy: .public)")
            self.summonNotice.show(self.text(feedback.messageKey), near: self.target?.frame ?? frame)
        }
    }

    private func openAccessibilitySettings(for pid: pid_t?, near frame: CGRect?) {
        let workspace = NSWorkspace.shared
        let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        guard url.map({ workspace.open($0) }) == true || workspace.open(AccessibilityRetry.settingsPane) else {
            summonNotice.show(text(IntentCopy.settingsFailed), near: frame,
                buttonTitle: text(IntentCopy.openAccessibility), retain: true) { [weak self] in
                self?.openAccessibilitySettings(for: pid, near: frame)
            }
            return
        }
        accessibilityRetry.opened(for: pid)
        summonNotice.show(text(IntentCopy.waitingForAccessibility), near: frame, retain: true)
        scheduleAccessibilityRetry()
    }

    private func scheduleAccessibilityRetry() {
        accessibilityRetryWork.schedule(after: AccessibilityRetry.interval) { [weak self] in
            guard let self, !self.terminating else { return }
            self.permissionStatus = self.permissions.check()
            if self.accessibilityRetry.observed(granted: self.permissionStatus.accessibility) {
                self.summonNotice.hide()
                self.update()
            } else {
                self.settings?.updatePermissions(self.permissionStatus)
                self.scheduleAccessibilityRetry()
            }
        }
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
        let consult = NSMenuItem(title: "✦  项目参谋…", action: #selector(showAdvisor), keyEquivalent: "j")
        consult.keyEquivalentModifierMask = [.command, .shift]
        consult.target = self
        app.addItem(consult)
        app.addItem(.separator())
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
        openAccessibilitySettings(for: NSWorkspace.shared.frontmostApplication?.processIdentifier, near: nil)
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
        add("✦  项目参谋…", action: #selector(showAdvisor))
        menu.addItem(.separator())
        let status = permissionStatus
        let copy = statusCopy
        let configurationMessages = copy.configurationMessages
        if let keyStatus = settings?.keyReadStatus { add(text(keyStatus.messageKey)) }
        add(copy.label)
        if let undoMessage { add(text(undoMessage)) }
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
        if !paused, status.allGranted { add(text("Show Suggestions (⌥Space)"), action: #selector(summonHUD)) }
        if engineFailed { add(text("Retry Suggestions"), action: #selector(restartEngine)) }
        configurationMessages.forEach { add($0) }
        menu.addItem(.separator())
        add(text("Settings…"), action: #selector(showSettings))
        add(text("Show Welcome Guide…"), action: #selector(showGuide))
        if !configurationMessages.isEmpty || engineFailed {
            add(text("Open Configuration…"), action: #selector(openConfiguration))
        }
        add(text((input.mode == .coexist ? ShortcutMode.exclusive : .coexist).labelKey), action: #selector(toggleShortcut))
        add(text(paused ? "Resume Prompt Tab" : "Pause Prompt Tab"), action: #selector(togglePause))
        menu.addItem(.separator())
        menu.addItem(makeQuitItem())
    }
}
