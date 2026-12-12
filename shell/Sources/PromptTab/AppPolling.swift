import Foundation

@MainActor
final class DeferredAction {
    private var work: DispatchWorkItem?
    var isScheduled: Bool { work != nil }

    func schedule(after delay: TimeInterval, _ action: @escaping () -> Void) {
        cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.work = nil
            action()
        }
        self.work = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    func cancel() {
        work?.cancel()
        work = nil
    }

    deinit { work?.cancel() }
}

package struct DraftPolling {
    private var debounce = DesktopDraftDebounce()
    private var generation = 0
    private var reading = false
    package var value: String? { debounce.value }
    var latest: String? { debounce.candidate }
    var isTyping: Bool { debounce.deadline != nil }

    package init() {}

    package mutating func reset() { capture(nil) }

    mutating func capture(_ text: String?) {
        generation += 1
        debounce = DesktopDraftDebounce(captured: text)
    }

    package mutating func beginRead() -> Int? {
        guard !reading else { return nil }
        reading = true
        return generation
    }

    package mutating func finishRead(_ revision: Int, text: String?, at now: TimeInterval) -> Bool {
        reading = false
        guard revision == generation, let text else { return false }
        debounce.observe(text, at: now)
        return true
    }

    package func delay(at now: TimeInterval) -> TimeInterval? {
        debounce.deadline.map { max(0, $0 - now) }
    }
}

package struct ContextPolling {
    package struct Session: Equatable {
        let repo: String
        let sessionKey: String?
        private let revision: Int

        fileprivate init(_ target: ActiveTarget, revision: Int) {
            repo = target.repo
            sessionKey = target.contextSessionKey
            self.revision = revision
        }
    }

    enum Pace: TimeInterval { case pending = 0.4, ready = 1.5, idle = 3 }
    enum Request { case watch(force: Bool), get(force: Bool, refresh: Bool) }
    package enum Fetch: Equatable { case scheduled, draftChanged }

    private(set) var fetching = false
    var loading = false
    var updating = false
    private(set) var forceRequested = false
    private(set) var applyMode: SuggestionApplyMode = .append
    private(set) var generatedFrom: String?
    private(set) var verificationAnswer: String?
    private var evaluatedDraft: String?
    var nextFetch = Date.distantPast
    var lastDraft = ""
    package private(set) var brief: Brief?
    private var revision = 0
    private var watched: Session?
    private var refreshed: Session?
    private var titles: [String: String] = [:]

    mutating func schedule(_ pace: Pace) { nextFetch = Date().addingTimeInterval(pace.rawValue) }

    package init() {}

    package mutating func beginFetch(draft: String?, draftOnly: Bool, now: Date = Date()) -> Fetch? {
        guard !fetching else { return nil }
        if forceRequested {
            forceRequested = false
            fetching = true
            return .draftChanged
        }
        if let draft, draft != evaluatedDraft {
            evaluatedDraft = draft
            if DesktopDraft.hasSignificantChange(from: lastDraft, to: draft) {
                lastDraft = draft
                verificationAnswer = nil
                updating = brief != nil
                fetching = true
                return .draftChanged
            }
        }
        guard !draftOnly, now >= nextFetch else { return nil }
        fetching = true
        return .scheduled
    }

    func presenting(draft: String?) -> Brief? {
        guard let brief, let draft, draft != (generatedFrom ?? lastDraft) else { return brief }
        return brief.withPrompts(DesktopDraft.adjust(brief.nextPrompts, for: draft))
    }

    package func verificationForPresentation(typing: Bool) -> Brief.Verification? {
        guard !typing, !updating, let brief, brief.nextPrompts.isEmpty else { return nil }
        return brief.verification
    }

    func canApplyContinuation(to text: String, sampledDraft: String?) -> Bool {
        guard let generatedFrom else { return false }
        if generatedFrom.utf16.elementsEqual(text.utf16) { return true }
        return sampledDraft?.utf16.elementsEqual(text.utf16) == true
            && !DesktopDraft.hasSignificantChange(from: generatedFrom, to: text)
    }

    package mutating func requestFreshDraft(_ text: String?, answer: String? = nil) {
        if answer != nil || text != lastDraft { verificationAnswer = answer }
        lastDraft = text ?? ""
        evaluatedDraft = text
        if answer != nil { brief = brief?.resolvingVerification() }
        forceRequested = true
        loading = brief == nil
        updating = brief != nil
    }

    mutating func receiveSuggestions(_ result: SuggestionContextResult, draft: String?) {
        let ready = result.state == "ready"
        let streamed = !ready && result.brief?.brief.nextPrompts.isEmpty == false
        receive(result.brief?.brief, ready: ready || streamed)
        updating = !ready && brief != nil
        if ready || streamed {
            applyMode = result.brief?.applyMode ?? .append
            if let draft, result.brief?.draftId == SuggestionApplyMode.draftID(draft) {
                generatedFrom = draft
            } else {
                generatedFrom = nil
            }
        }
    }

    package mutating func finishFetch() { fetching = false }

    package func session(for target: ActiveTarget) -> Session { Session(target, revision: revision) }

    package mutating func receive(_ update: Brief?, ready: Bool = true) {
        if ready {
            if let update, update.chain == nil, let previous = brief?.chain {
                brief = update.withChain(previous)
            } else {
                brief = update
            }
        } else if let chain = update?.chain, let current = brief {
            brief = current.withChain(chain)
        }
    }

    package mutating func switchTarget(hasTarget: Bool) {
        brief = nil
        revision += 1
        loading = hasTarget
        updating = false
        forceRequested = false
        applyMode = .append
        generatedFrom = nil
        verificationAnswer = nil
        evaluatedDraft = nil
        nextFetch = .distantPast
        lastDraft = ""
        watched = nil
        refreshed = nil
    }

    mutating func request(for target: ActiveTarget, title: String?, draftChanged: Bool) -> Request {
        let session = session(for: target)
        let refresh = draftChanged || refreshed != session || titles[target.sessionKey] != title
        titles[target.sessionKey] = title
        schedule(.pending)
        if watched != session { return .watch(force: refresh) }
        if draftChanged { markRefreshed(session) }
        return .get(force: draftChanged, refresh: !draftChanged && refresh)
    }

    mutating func markWatched(_ session: Session, refreshed: Bool) {
        watched = session
        if refreshed { markRefreshed(session) }
    }

    mutating func markRefreshed(_ session: Session) { refreshed = session }
}
