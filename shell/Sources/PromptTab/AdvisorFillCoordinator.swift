import Foundation

/// The fill transaction shared by the real AppKit path and offline checks.
///
/// AppController supplies target validation, the TextInjector call, AX
/// readback, scheduling, and final UI effects. This object owns the one-shot
/// state transition so a second trigger or an old callback cannot write or
/// close twice.
@MainActor
package final class AdvisorFillCoordinator {
    package enum Observation: Equatable {
        case stale
        case pending
        case matched
    }

    package enum Start: Equatable {
        case ignored
        case cursorNotAtEnd
        case invalidTarget
        case started
        case writeRejected
    }

    package typealias Insert = (_ value: String, _ validate: @escaping () -> Bool) -> Bool
    package typealias Schedule = (_ callback: @escaping @MainActor () -> Void) -> Void

    private let maxAttempts: Int
    private var activeID: UUID?

    package init(maxAttempts: Int = 7) {
        self.maxAttempts = max(0, maxAttempts)
    }

    package func insertionText(
        suggestion: String,
        appendingDecision: Bool,
        baselineText: String
    ) -> String {
        let separator = appendingDecision && baselineText.last?.isPunctuation == false ? "。" : ""
        return separator + suggestion
    }

    /// Runs the complete beginning of one fill. `activate` is called only
    /// after all preflight checks and immediately before the write.
    package func start(
        isCurrent: Bool,
        isInserting: Bool,
        cursorAtEnd: Bool,
        validate: @escaping () -> Bool,
        activate: @escaping () -> Void,
        value: String,
        insert: @escaping Insert,
        schedule: @escaping Schedule,
        observe: @escaping () -> Observation,
        setInserting: @escaping (Bool) -> Void,
        confirm: @escaping () -> Void,
        fail: @escaping (String) -> Void
    ) -> Start {
        guard isCurrent, !isInserting, activeID == nil else { return .ignored }
        guard cursorAtEnd else {
            fail("请把光标放到草稿末尾，重新唤出。")
            return .cursorNotAtEnd
        }
        guard validate() else {
            fail("输入框或草稿已变，请重新唤出。")
            return .invalidTarget
        }
        activate()
        let id = UUID()
        activeID = id
        setInserting(true)
        guard insert(value, validate) else {
            activeID = nil
            setInserting(false)
            fail("这次没填进去，可以复制后粘贴。")
            return .writeRejected
        }
        schedule { [self] in
            self.check(
                id: id,
                attempt: 0,
                schedule: schedule,
                observe: observe,
                setInserting: setInserting,
                confirm: confirm,
                fail: fail)
        }
        return .started
    }

    private func check(
        id: UUID,
        attempt: Int,
        schedule: @escaping Schedule,
        observe: @escaping () -> Observation,
        setInserting: @escaping (Bool) -> Void,
        confirm: @escaping () -> Void,
        fail: @escaping (String) -> Void
    ) {
        guard activeID == id else { return }
        switch observe() {
        case .stale:
            // The window or token changed. The old attempt must not affect a
            // newly opened advisor. Retire this transaction without touching
            // the new owner's inserting state.
            activeID = nil
            return
        case .matched:
            activeID = nil
            setInserting(false)
            confirm()
        case .pending:
            guard attempt < maxAttempts else {
                activeID = nil
                setInserting(false)
                fail("我还没确认填入，请先看看输入框。")
                return
            }
            schedule { [self] in
                self.check(
                    id: id,
                    attempt: attempt + 1,
                    schedule: schedule,
                    observe: observe,
                    setInserting: setInserting,
                    confirm: confirm,
                    fail: fail)
            }
        }
    }
}
