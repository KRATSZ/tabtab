import Foundation

package struct SummonSuggestions {
    struct Row {
        let prompt: String
        let application: SuggestionApplication
        let preview: HUDSuggestionText.Continuation?
    }

    private(set) var rows: [Row] = []
    package var prompts: [String] { rows.map(\.prompt) }

    package init() {}

    package mutating func append(
        _ incoming: [String], application: SuggestionApplication = SuggestionApplication(),
        preview: HUDSuggestionText.Continuation? = nil
    ) {
        let count = min(3, incoming.count)
        // Keep streamed rows stable only while they belong to the same draft.
        if count > 0, let old = rows.first?.application,
           old.mode != application.mode || (application.generatedFrom != nil &&
                DesktopDraft.hasSignificantChange(from: old.generatedFrom ?? "", to: application.generatedFrom ?? "")) {
            rows.removeAll()
        }
        guard count > rows.count else { return }
        var seen = Set(prompts)
        let additions = incoming.prefix(3).filter { seen.insert($0).inserted }.prefix(count - rows.count)
        rows.append(contentsOf: additions.map { Row(prompt: $0, application: application, preview: preview) })
    }
}

package enum SummonFailure: Equatable {
    case focusChat, permissions, paused, authorizationWindow, notReady

    package static func authorization(frontmostBundle: String?, secureInput: Bool) -> Self? {
        frontmostBundle == "com.apple.SecurityAgent" || secureInput ? .authorizationWindow : nil
    }

    package static func unavailableInput(paused: Bool, permissionsGranted: Bool, reloading: Bool) -> Self {
        if paused { return .paused }
        if !permissionsGranted { return .permissions }
        return reloading ? .notReady : .focusChat
    }

    package var messageKey: String {
        switch self {
        case .focusChat: return "Click the chat input, then press Option + Space."
        case .permissions: return "Turn on permissions in System Settings first."
        case .paused: return "Prompt Tab is paused. Resume it from the menu bar."
        case .authorizationWindow: return "A system authorization window is blocking the shortcut. Deal with the system pop-up first."
        case .notReady: return "Suggestions aren’t ready yet. Press the shortcut again."
        }
    }
}

package enum SummonWatchdog {
    package static let delay: TimeInterval = 1.5
    package enum Reason: String, Equatable {
        case hudHidden, panelHidden, frameOffscreen
    }

    package static func reason(
        hudVisible: Bool, panelVisible: Bool, hudFrame: CGRect, screens: [CGRect]
    ) -> Reason? {
        guard hudVisible else { return .hudHidden }
        guard panelVisible else { return .panelHidden }
        guard screens.contains(where: { !$0.intersection(hudFrame).isEmpty }) else { return .frameOffscreen }
        return nil
    }

    package static func notice(for reason: Reason?) -> SummonFailure? {
        reason.map { _ in .notReady }
    }
}

package struct WarmupGuide {
    private enum State { case first, showing, finished }
    private var state: State

    package init(seen: Bool) { state = seen ? .finished : .first }

    package var isShowing: Bool { state == .showing }
    package func offersCards(draft: String?) -> Bool { state != .finished && draft == "" }

    /// Returns true once, when it's time to persist that the user has seen their first HUD.
    package mutating func presented(cards: Bool) -> Bool {
        guard state == .first else { return false }
        state = cards ? .showing : .finished
        return true
    }

    package mutating func finish() {
        if state == .showing { state = .finished }
    }
}

package struct AccessibilityRetry {
    package static let interval: TimeInterval = 2
    package static let settingsPane = URL(fileURLWithPath: "/System/Library/PreferencePanes/Security.prefPane")

    private var originalPID: pid_t?
    package private(set) var isChecking = false

    package init() {}

    package mutating func opened(for pid: pid_t?) {
        originalPID = pid
        isChecking = true
    }

    package mutating func observed(granted: Bool) -> Bool {
        guard isChecking, granted else { return false }
        isChecking = false
        return true
    }

    package mutating func takeRetry(for pid: pid_t?) -> Bool {
        guard !isChecking, let originalPID, originalPID == pid else { return false }
        self.originalPID = nil
        return true
    }
}

package struct SummonRetry {
    package enum Decision: Equatable { case retry, reveal, timeout, cancel }

    package static let interval: TimeInterval = 0.15
    let deadline: TimeInterval
    private let pid: pid_t

    package init(pid: pid_t, startedAt: TimeInterval) {
        self.pid = pid
        deadline = startedAt + 0.9
    }

    package func decision(
        frontmostPID: pid_t?, hasFocus: Bool, now: TimeInterval, overlayFocused: Bool = false
    ) -> Decision {
        guard frontmostPID == pid else { return .cancel }
        if hasFocus { return .reveal }
        if now < deadline { return .retry }
        return overlayFocused ? .cancel : .timeout
    }
}

package enum SummonForeground {
    package static func pid(
        frontmost: pid_t?, own: pid_t, previous: pid_t?, overlayFocused: Bool
    ) -> pid_t? {
        frontmost == own && overlayFocused ? previous : frontmost
    }
}

package struct SummonNoticeLifetime {
    private var message: String?

    package init() {}

    package mutating func begin(_ message: String) -> Bool {
        guard message != self.message else { return false }
        self.message = message
        return true
    }

    package mutating func end() { message = nil }
}

package enum SummonNoticePlacement {
    package static func origin(size: CGSize, window: CGRect?, visible: CGRect, inset: CGFloat = 12) -> CGPoint {
        let x = (window?.midX ?? visible.midX) - size.width / 2
        let y = (window?.minY ?? visible.minY) + inset
        return CGPoint(
            x: min(max(x, visible.minX + inset), visible.maxX - size.width - inset),
            y: min(max(y, visible.minY + inset), visible.maxY - size.height - inset))
    }
}

package struct SummonPresentation {
    package let revealed: Bool
    package let clearDismissal: Bool
    package let hideForSwitch: Bool
    package let showFailure: Bool

    package init(
        explicit: Bool, acceptsPaste: Bool, wasRevealed: Bool, hasTarget: Bool,
        sessionChanged: Bool, destinationChanged: Bool, hadTarget: Bool
    ) {
        let changedInput = destinationChanged && hadTarget && hasTarget
        revealed = explicit ? acceptsPaste : wasRevealed && hasTarget && !changedInput
        clearDismissal = explicit
        hideForSwitch = !explicit && (sessionChanged || changedInput)
        showFailure = explicit && !acceptsPaste
    }
}
