import Foundation

package struct SummonRetry {
    package enum Decision: Equatable { case retry, reveal, timeout, cancel }

    package static let interval: TimeInterval = 0.15
    let deadline: TimeInterval
    private let pid: pid_t

    package init(pid: pid_t, startedAt: TimeInterval) {
        self.pid = pid
        deadline = startedAt + 0.9
    }

    package func decision(frontmostPID: pid_t?, hasFocus: Bool, now: TimeInterval) -> Decision {
        guard frontmostPID == pid else { return .cancel }
        if hasFocus { return .reveal }
        return now < deadline ? .retry : .timeout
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
