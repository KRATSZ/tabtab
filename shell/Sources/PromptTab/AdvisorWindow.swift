import SwiftUI
import AppKit

private final class AdvisorPanel: NSPanel {
    var acceptsTyping = false
    override var canBecomeKey: Bool { acceptsTyping }
    override var canBecomeMain: Bool { false }
}
private final class AdvisorHosting: NSHostingView<AdvisorView> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

@MainActor
final class AdvisorWindow {
    struct FillOffer {
        let windowID: UUID
        let target: ActiveTarget
        let baseline: DraftSnapshot
        let suggestion: String
        let appendingDecision: Bool
        let contextKey: String?

        init(windowID: UUID, target: ActiveTarget, baseline: DraftSnapshot, suggestion: String,
             appendingDecision: Bool, contextKey: String? = nil) {
            self.windowID = windowID
            self.target = target
            self.baseline = baseline
            self.suggestion = suggestion
            self.appendingDecision = appendingDecision
            self.contextKey = contextKey
        }

        func matches(windowID: UUID, target: ActiveTarget?, baseline: DraftSnapshot?, suggestion: String?,
                     appendingDecision: Bool, contextKey: String? = nil, identityKnown: Bool) -> Bool {
            guard identityKnown, windowID == self.windowID,
                  target?.sameDestination(as: self.target) == true,
                  suggestion == self.suggestion,
                  appendingDecision == self.appendingDecision,
                  contextKey == self.contextKey,
                  let baseline else { return false }
            return baseline.text.utf16.elementsEqual(self.baseline.text.utf16)
                && baseline.selection == self.baseline.selection
        }
    }
    let state = AdvisorModel()
    private let panel = AdvisorPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                     backing: .buffered, defer: false)
    private(set) var destination: ActiveTarget?
    private(set) var baseline: DraftSnapshot?
    private var height: CGFloat = 245
    var visible: Bool { panel.isVisible }
    var attached: Bool { visible && destination != nil }
    var interacting: Bool { visible && (panel.acceptsTyping || state.draft != nil || state.saving) }
    var canAccept: Bool {
        attached && !interacting && !state.busy && !state.isAsking && state.canFill && state.page == .brief
    }
    private var opening = UUID()
    private var insertionToken = UUID()

    init(settings: SettingsModel?) {
        state.settings = settings
        panel.title = "项目参谋  ·  Prompt Tab"
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.level = .floating
        panel.collectionBehavior = [.moveToActiveSpace,.fullScreenAuxiliary,.ignoresCycle]
        panel.isMovableByWindowBackground = false
        panel.allowsToolTipsWhenApplicationIsInactive = true
        let host = AdvisorHosting(rootView: AdvisorView(state: state))
        host.sizingOptions = []
        panel.contentView = host
        state.onResize = { [weak self] h in
            guard let self, h > 0, abs(self.height - ceil(h)) >= 1 else { return }
            self.height = ceil(h)
            self.place()
        }
        state.onDiscuss = { [weak self] on in
            guard let self else { return }
            self.panel.acceptsTyping = on
            if on { self.panel.makeKey() }
            else if self.panel.isKeyWindow { self.panel.resignKey() }
        }
    }

    func replaceEngine(_ engine: EngineClient) {
        state.clearCard()
        state.engine = engine
        if visible && state.draft == nil && !state.saving { state.load() }
    }

    func contains(_ point: CGPoint) -> Bool {
        guard visible, let primary = NSScreen.screens.first else { return false }
        return panel.frame.contains(CGPoint(x: point.x, y: primary.frame.maxY - point.y))
    }

    func show(engine: EngineClient, session: AdvisorSession?, target: ActiveTarget?, autoSelectProject: Bool = true,
              notice: String = "") {
        guard state.draft == nil, !state.saving else { panel.orderFrontRegardless(); return }
        state.stop()
        state.onDiscuss?(false)
        destination = target
        opening = UUID()
        insertionToken = UUID()
        state.fillWindowID = opening
        baseline = target.flatMap { DraftSnapshot(target: $0) }
        state.prepare(path: session?.path ?? target?.repo ?? "", session: session)
        state.attachedPath = target?.repo
        state.attachedIdentityKnown = target.map { $0.repositorySource != .sessionUnlocated && $0.contextSessionKey != nil } ?? false
        state.inserting = false
        state.insertionIssue = ""
        state.alternatives = []
        state.option = 0
        state.hasPrefix = !(baseline?.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        state.showDecision = false
        state.continuationTimedOut = false
        if state.hasPrefix {
            let id = opening
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                guard let self, self.opening == id, self.state.alternatives.isEmpty else { return }
                self.state.continuationTimedOut = true
            }
        }
        state.page = .brief
        state.expanded = false
        state.engine = engine
        var seen = Set<String>()
        let recent = UserDefaults.standard.string(forKey: "advisorProject")
        state.paths = ([session?.path, recent].compactMap { $0 } + state.paths + (state.settings?.mainlinePaths ?? []))
            .filter { !$0.isEmpty && seen.insert($0).inserted }
        state.report = nil
        if autoSelectProject {
            state.select(state.paths.first ?? "")
        } else {
            // No live project identity means that choosing the most recent
            // path would be a silent cross-project guess.  Keep the picker
            // available, but require an explicit selection before reading.
            state.select("")
            state.notice = notice
        }
        place()
        panel.orderFrontRegardless()
    }

    func update(_ target: ActiveTarget, options: [String]) {
        guard attached, destination?.sameDestination(as: target) == true else { return }
        if target.inputFrame != destination?.inputFrame || target.frame != destination?.frame {
            destination = target
            place()
        }
        // Keep the visible row stable while the user moves to click it.
        if !options.isEmpty && state.option == 0 {
            let updated = Array((state.alternatives + options.filter { !state.alternatives.contains($0) }).prefix(3))
            if updated != state.alternatives { state.alternatives = updated }
        }
    }

    func hide() {
        guard state.draft == nil, !state.saving else { return }
        state.stop()
        state.clearCard()
        opening = UUID()
        insertionToken = UUID()
        state.fillWindowID = opening
        state.onDiscuss?(false)
        panel.orderOut(nil)
        destination = nil
        baseline = nil
        state.attachedPath = nil
        state.attachedIdentityKnown = false
        state.inserting = false
    }

    /// Capture the exact offer shown to the user. The caller must pass this
    /// value back before insertion, which prevents a delayed shortcut event
    /// from accepting a later window or a changed sentence.
    func captureOffer() -> FillOffer? {
        guard canAccept, let target = destination, let baseline, let suggestion = state.suggestion else { return nil }
        return FillOffer(windowID: opening, target: target, baseline: baseline, suggestion: suggestion,
                         appendingDecision: state.appendingDecision, contextKey: state.fillContextKey)
    }

    /// Convert a button's rendered snapshot into the same immutable offer
    /// used by the keyboard shortcut.  Never re-capture a later window or
    /// sentence after a delayed click.
    func captureOffer(_ selection: AdvisorModel.FillSelection) -> FillOffer? {
        guard selection.windowID == opening, selection.windowID == state.fillWindowID,
              selection.suggestion == state.suggestion,
              selection.appendingDecision == state.appendingDecision,
              selection.contextKey == state.fillContextKey else { return nil }
        return captureOffer()
    }

    func isCurrent(_ offer: FillOffer) -> Bool {
        guard canAccept else { return false }
        return offer.matches(windowID: opening, target: destination, baseline: baseline,
                             suggestion: state.suggestion, appendingDecision: state.appendingDecision,
                             contextKey: state.fillContextKey, identityKnown: state.attachedIdentityKnown)
    }

    /// A delayed AX readback must belong to the same fill attempt.  This
    /// token prevents an old callback from confirming a newly opened advisor
    /// that happens to point at the same input element.
    func beginInsertion() -> UUID {
        insertionToken = UUID()
        return insertionToken
    }

    func insertionIsCurrent(_ token: UUID) -> Bool {
        token == insertionToken
    }

    private func place() {
        let screens = NSScreen.screens
        guard let primary = screens.first else { return }
        let anchor = destination.map { $0.inputFrame ?? $0.frame }
        let middle = anchor.map { CGPoint(x: $0.midX, y: primary.frame.maxY - $0.midY) } ?? NSEvent.mouseLocation
        let area = (screens.first { $0.frame.contains(middle) } ?? primary).visibleFrame.insetBy(dx: 10, dy: 10)
        if state.panelHeightLimit != area.height { state.panelHeightLimit = area.height }
        let w = min(546, area.width), h = min(height, area.height)
        let x = min(max(area.minX, middle.x - w/2), area.maxX - w)
        var y = area.midY - h/2
        if let anchor {
            let above = primary.frame.maxY - anchor.minY + 9
            let below = primary.frame.maxY - anchor.maxY - 9 - h
            y = above + h <= area.maxY || below < area.minY ? above : below
        }
        panel.setFrame(NSRect(x: anchor == nil ? area.midX - w/2 : x, y: min(max(area.minY,y),area.maxY-h),
                              width: w, height: h).integral, display: true)
    }
}
