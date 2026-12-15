import SwiftUI
import AppKit

package struct AdvisorSession {
    package let path: String
    package let key, title, app: String?

    package init(path: String, key: String?, title: String?, app: String?) {
        self.path = path
        self.key = key
        self.title = title
        self.app = app
    }

    /// A project can still be summarized when its window is known but its
    /// conversation is not.  Never pass a guessed title, key, or app bundle in
    /// that mode: the engine would use those hints to resurrect a same-named
    /// conversation from the project.
    package static func forTarget(_ target: ActiveTarget?) -> Self? {
        guard let target else { return nil }
        guard target.repositorySource != .sessionUnlocated else {
            return Self(path: target.repo, key: nil, title: nil, app: nil)
        }
        return Self(path: target.repo, key: target.contextSessionKey,
                    title: target.sessionTitle, app: target.appBundle)
    }

    /// Stable only when the detector supplied a real conversation key.  A
    /// title without that key is intentionally not a cache identity.
    var identity: String? {
        guard let key, !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        // The engine normally prefixes the key with the app bundle. Keep the
        // bundle here as well so a legacy/fixture key cannot make Codex and
        // DeepSeek Harness share a cached judgment for the same repo/thread.
        let host = app?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return path + "\u{1F}" + host + "\u{1F}" + key
    }
}

struct AdvisorNotes: Codable {
    var vision, decisions: String
}

struct AdvisorRequest: Encodable {
    struct Params: Encodable {
        let repoPath: String
        var sessionKey, sessionTitle, appBundle, text, model, history: String?
        var notes: AdvisorNotes?
        var revision, pinned: String?
        var steps: [String]?
        var threadId: String? = nil
        var hasDraft: Bool? = nil
        /// Explicit opt-in for the cross-conversation portfolio layer.  Keep
        /// this absent for the normal advisor path so older engines and old
        /// privacy expectations remain unchanged.
        var portfolio: Bool? = nil
    }
    let jsonrpc = "2.0"
    let id = 1
    var method = "advisor.read"
    let params: Params
}

struct SessionCardResult: Decodable {
    struct Card: Decodable {
        let title, why, progress: String
        let degraded: Bool?
    }
    let card: Card?

    enum Display: Equatable {
        case loading, failed, ready(String, String, String)

        var lines: [String] {
            switch self {
            case .loading: return ["正在想起这段对话…"]
            case .failed: return ["未能生成"]
            case let .ready(title, why, progress): return [title, "为什么做：" + why, "做到哪了：" + progress]
            }
        }
    }

    static func display(_ result: Self?) -> Display? {
        guard let result else { return .failed }
        guard let card = result.card else { return nil }
        guard card.degraded != true,
              [card.title, card.why, card.progress].allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
        else { return .failed }
        return .ready(card.title, card.why, card.progress)
    }
}

struct AdvisorReport: Decodable {
    struct Card: Decodable {
        let name, excerpt: String
        let primary: Bool
    }
    let projectTitle: String
    var reply, replyWhy: String
    var cards: [Card]
    struct Source: Decodable, Equatable { let source, excerpt: String }
    struct Proposal: Decodable {
        let vision, decision: String?
        let steps: [String]?
    }
    let revision, vision, progress, model: String
    var next, reason: String
    var available: Bool
    let steps, suggestedSteps: [String]
    let map: ProjectMap?
    let notes: AdvisorNotes
    let evidence: [Source]
    var answer, basis, source, currentStage, asOf: String?
    let analyzed, failed: Bool?
    var nextSource: String?
    var replySource: String?
    let proposal: Proposal?
    // The engine can decline to associate a transcript with this window.  An
    // omitted value keeps compatibility with older engines, while explicit
    // `unmatched` and `project` values prevent temporary conversation state
    // from being replayed as if it belonged to the active thread.
    let threadStatus, threadNote, threadId: String?
    /// A local-only conversation fingerprint. Older engines omit it; strict
    /// Codex restoration treats one-sided presence as a changed context.
    var threadFingerprint: String? = nil
    /// Hash of the sanitized cross-conversation selection used for a history
    /// request. It may be present even when the model chose quiet or no basis.
    /// Older engines omit it and keep the legacy restoration path.
    var portfolioFingerprint: String? = nil

    var route: [String] { steps.isEmpty ? suggestedSteps : steps }

    var current: String? {
        let signal = evidence.first { $0.source == "当前对话" }?.excerpt
        return (map ?? ProjectMap()).locate(in: route, signals: [currentStage, progress, signal].compactMap { $0 })
    }
}

struct AdvisorDraft: Identifiable {
    let id = UUID()
    var notes: AdvisorNotes
    var outline: String
    var pin: String
    var steps: [String] {
        outline.replacingOccurrences(of: "->", with: "→")
            .components(separatedBy: CharacterSet.newlines.union(CharacterSet(charactersIn: "→")))
            .map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }
    init(_ report: AdvisorReport, proposal: AdvisorReport.Proposal? = nil) {
        notes = report.notes
        if let vision = proposal?.vision { notes.vision = vision }
        if let decision = proposal?.decision {
            notes.decisions = [notes.decisions, decision].filter { !$0.isEmpty }.joined(separator: "\n")
        }
        if proposal == nil && notes.vision.isEmpty { notes.vision = report.vision }
        let labels = proposal?.steps ?? (proposal == nil && report.steps.isEmpty ? report.suggestedSteps : report.steps)
        outline = labels.joined(separator: " → ")
        pin = report.map?.pinned.flatMap { labels.contains($0) ? $0 : nil } ?? ""
    }
}

@MainActor
final class AdvisorModel: ObservableObject {
    struct FillSelection: Equatable {
        let windowID: UUID
        let suggestion: String
        let appendingDecision: Bool
        let contextKey: String
    }
    @Published var attachedPath: String?
    /// True only when the detector supplied a trustworthy conversation
    /// identity for the attached input. Unresolved Codex windows remain
    /// copy-only, even though their repository can still be summarized.
    @Published var attachedIdentityKnown = false
    @Published var inserting = false
    @Published var insertionIssue = ""
    @Published var alternatives: [String] = []
    @Published var hasPrefix = false
    @Published var showDecision = false
    @Published var continuationTimedOut = false
    @Published var option = 0
    @Published var expanded = false
    var onFill: ((FillSelection) -> Void)?
    var onDismiss: (() -> Void)?
    var onDiscuss: ((Bool) -> Void)?
    /// Bound windows provide a live identity check before a question or a
    /// decision is sent. Project-only views leave this unset.
    var onContextCheck: (() -> Bool)?
    var onResize: ((CGFloat) -> Void)?
    private var hasFillIdentity: Bool {
        guard attachedPath != nil, path == attachedPath, attachedIdentityKnown else { return false }
        if Self.requiresMatchedThread(session?.app) {
            guard report?.threadStatus == "matched", let threadId = report?.threadId,
                  !threadId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        }
        return true
    }
    /// The token changes whenever the advisor is attached to a new window.
    /// A delayed view action must carry it back instead of re-capturing the
    /// current window's offer.
    var fillWindowID = UUID()
    /// Local-only report identity.  It prevents a delayed click from being
    /// reused after the same window receives a different matched turn.
    var fillContextKey: String {
        [report?.threadStatus, report?.threadId, report?.revision].map { $0 ?? "" }.joined(separator: "\u{1F}")
    }

    private static func isInvisible(_ scalar: UnicodeScalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .nonspacingMark, .spacingMark, .enclosingMark, .format,
             .control, .lineSeparator, .paragraphSeparator, .spaceSeparator:
            return true
        default:
            return false
        }
    }

    /// A reply may contain line breaks and still be useful to copy.  It must
    /// have one real visible base scalar before it can be shown at all.
    static func isDisplayableSuggestion(_ value: String) -> Bool {
        let scalars = value.unicodeScalars
        guard scalars.contains(where: { !CharacterSet.whitespacesAndNewlines.contains($0) }) else { return false }
        return scalars.contains {
            !isInvisible($0)
                && !CharacterSet.whitespacesAndNewlines.contains($0)
                && !CharacterSet.punctuationCharacters.contains($0)
                && !CharacterSet.symbols.contains($0)
        }
    }
    static func isFillableSuggestion(_ value: String) -> Bool {
        isDisplayableSuggestion(value)
            && value.unicodeScalars.allSatisfy { !forbiddenInputCharacters.contains($0) }
    }
    var canFill: Bool {
        guard !contextInvalidated, !busy, !isAsking, (!replySuppressed || completing) else { return false }
        return hasFillIdentity && suggestion.map(Self.isFillableSuggestion) == true
    }
    var completing: Bool { hasFillIdentity && hasPrefix && !showDecision }
    var appendingDecision: Bool { hasFillIdentity && hasPrefix && showDecision && option == 0 }
    var choices: [String] {
        guard let report else { return [] }
        guard !contextInvalidated, !busy, !isAsking else { return [] }
        guard !replySuppressed || completing else { return [] }
        if completing {
            // A partial draft gets one continuation.  Showing several
            // competing fragments makes the first screen harder to scan and
            // increases the chance of filling the wrong one.
            return alternatives.first.flatMap { Self.isDisplayableSuggestion($0) ? [$0] : nil } ?? []
        }
        return Self.isDisplayableSuggestion(report.reply) ? [report.reply] : []
    }
    var suggestion: String? {
        let list = choices
        return list.indices.contains(option) ? list[option] : list.first
    }
    static let decide = "结合刚才聊的内容和项目进度，想想推进的好处和可能的风险。只选一件现在最值得做的事。用一句口语化的话说清行动和验收条件，不替我承诺。说明关键取舍，资料不够就直说。"
    enum Page: String, CaseIterable { case brief = "简报", chat = "对话", sources = "依据" }
    @Published var page: Page = .brief
    @Published var isAsking = false
    @Published var failed = false
    @Published var previousPath: String?
    private var lastPrompt = ""
    struct Exchange: Identifiable {
        let id = UUID()
        let question: String
        var reply: String
        /// A reply produced from cross-conversation evidence. It can be
        /// reviewed locally, but must not be forwarded as ordinary model
        /// history after the user turns that permission off.
        let usedPortfolioEvidence: Bool
        /// The selected-history hash at the time this answer was produced.
        /// It is meaningful only when `usedPortfolioEvidence` is true.
        let portfolioFingerprint: String?

        init(question: String, reply: String, usedPortfolioEvidence: Bool = false,
             portfolioFingerprint: String? = nil) {
            self.question = question
            self.reply = reply
            self.usedPortfolioEvidence = usedPortfolioEvidence
            self.portfolioFingerprint = portfolioFingerprint
        }
    }
    // Only successful judgments survive a switch. Drafts and confirmations have
    // their own lifecycle and must never be replayed from a saved response.
    struct Judgment {
        let report: AdvisorReport
        let exchange: Exchange
        let time = Date()

        func matches(_ fresh: AdvisorReport, requireThreadFingerprint: Bool = false) -> Bool {
            guard report.revision == fresh.revision && report.evidence == fresh.evidence
                    && report.threadStatus == fresh.threadStatus && report.threadNote == fresh.threadNote
                    && report.threadId == fresh.threadId else { return false }
            if requireThreadFingerprint {
                let oldFingerprint = report.threadFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines)
                let freshFingerprint = fresh.threadFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines)
                switch (oldFingerprint?.isEmpty != false, freshFingerprint?.isEmpty != false) {
                case (true, true):
                    // Keep old-engine behavior when neither side can identify the
                    // full local turn. A one-sided fingerprint is not comparable.
                    break
                case (true, false), (false, true):
                    return false
                case (false, false):
                    guard oldFingerprint == freshFingerprint else { return false }
                }
            }
            guard exchange.usedPortfolioEvidence else { return true }
            // A missing field means an older engine/client. Keep its legacy
            // path. When both reports carry the field, an empty-selection hash
            // is still a real value and must compare exactly.
            if let oldPortfolio = report.portfolioFingerprint,
               let freshPortfolio = fresh.portfolioFingerprint {
                return oldPortfolio == freshPortfolio
            }
            return true
        }
    }
    private var judgments = [String: Judgment]()
    // Set only for a freshly answered decision whose exchange is still in the
    // active window.  This prevents a restored or switched thread from
    // offering a misleading shortcut to an old answer.
    private var decisionAnswerExchangeID: UUID?
    private struct Suspended {
        let question: String
        let exchanges: [Exchange]
        let history: [Exchange]
        let judgment: Judgment?
        let showDecision: Bool
        let expanded: Bool
    }

    private var canRestorePortfolioJudgment: Bool {
        settings?.portfolioAdvisorEnabled == true && settings?.hasKey == true
    }

    private static func portfolioBasis(_ report: AdvisorReport) -> String? {
        guard let basis = report.basis?.trimmingCharacters(in: .whitespacesAndNewlines),
              basis.hasPrefix("历史证据 ") else { return nil }
        return basis
    }

    private func reportRestoringJudgment(_ fresh: AdvisorReport, from cached: Judgment) -> AdvisorReport {
        // Keep the fresh project brief and identity. Only the confirmed answer
        // belongs to the suspended thread; copying the whole old report would
        // silently roll progress, project title, or next step back in time.
        var restored = fresh
        restored.reply = cached.report.reply
        restored.replyWhy = cached.report.replyWhy
        restored.replySource = cached.report.replySource
        if cached.report.nextSource == "paused" {
            // A deliberate stop is a complete read-only decision. Restore its
            // empty next/reason together with the empty reply; otherwise a
            // fresh base report can resurrect the old next step on a switch.
            restored.next = ""
            restored.reason = ""
            restored.nextSource = "paused"
        } else if cached.report.nextSource == "cloud" {
            // Keep one cloud decision together. Do not pair its reply with a
            // newer local next/reason while retaining the fresh project brief.
            restored.next = cached.report.next
            restored.reason = cached.report.reason
            restored.nextSource = cached.report.nextSource
        }
        // Portfolio evidence is a separate, opt-in part of a cloud judgment.
        // Restore only its attributable basis and cards while keeping the
        // current project's progress/evidence from `fresh`. Turning the
        // feature off (or losing the key) must not resurrect old portfolio
        // context from the local judgment cache.
        if canRestorePortfolioJudgment, let basis = Self.portfolioBasis(cached.report) {
            restored.basis = basis
            let historical = cached.report.cards.filter {
                $0.name.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("历史证据 ")
            }
            if !historical.isEmpty {
                let existing = Set(restored.cards.map(\.name))
                restored.cards += historical.filter { !existing.contains($0.name) }
            }
        }
        return restored
    }

    private func shouldRestoreJudgment(_ fresh: AdvisorReport, from cached: Judgment) -> Bool {
        // A portfolio-enabled request may return a useful answer without a
        // visible basis card, including quiet/guarded responses. Remember the
        // authorization at request time instead of inferring it from the
        // rendered report.
        if cached.exchange.usedPortfolioEvidence && !canRestorePortfolioJudgment {
            return false
        }
        if Self.portfolioBasis(cached.report) != nil && !canRestorePortfolioJudgment {
            return false
        }
        switch cached.report.nextSource {
        case "paused", "cloud":
            // A deliberate stop and a cloud decision are complete units; the
            // existing evidence/fingerprint match is their freshness gate.
            return true
        default:
            // A new local reply is the current local judgment, not a blank
            // base report. Do not let an older local answer replace it.
            return fresh.reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    /// A local decision is still useful when it is grounded in the matched
    /// conversation; it is not the same as falling back to project memory.
    /// Keep the notice short and only call it local when the reply source is
    /// also local (or there is no reply to label).
    package static let localDecisionNotice = "这次先保留本地判断。"

    package static func decisionNotice(for report: AdvisorReport) -> String? {
        guard report.nextSource == "local",
              report.reply.isEmpty || report.replySource == "local" else {
            return nil
        }
        switch report.threadStatus {
        case "matched": return localDecisionNotice
        case "unmatched", "project": return nil // sessionNote already says this once.
        default: return "这次先按本地记录判断。"
        }
    }

    // Kept only for a verified thread.  An unmatched or project-level view
    // remains usable until this window closes, but is never replayed later.
    private var suspended = [String: Suspended]()
    // `exchanges` remains available for reviewing an old judgment. This list
    // is the only conversation material allowed into a new advisor request.
    private var historyExchanges = [Exchange]()
    private var windowContextActive = false
    @Published private(set) var restored = false
    @Published private(set) var outdated = false
    // A pending or non-decisive float question must not re-enable a reply
    // copied from the previous base report.  Draft continuation alternatives
    // remain usable once the request has settled.
    @Published var replySuppressed = false
    /// Set when a bound window can no longer prove that the visible report
    /// belongs to the current conversation. It hides old paste/copy offers
    /// until the advisor is reopened for a verified context.
    @Published private(set) var contextInvalidated = false
    private var contextNotice: String?
    private static func scope(path: String, session: AdvisorSession?) -> String? {
        guard !path.isEmpty, session?.path == path else { return nil }
        return session?.identity
    }

    private var conversationScope: String? { Self.scope(path: path, session: session) }

    private static func requiresMatchedThread(_ app: String?) -> Bool {
        app == TargetPolicy.codex || app == TargetPolicy.deepSeekHarness
    }

    private func threadScope(_ threadID: String) -> String? {
        let value = threadID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty, !value.isEmpty else { return nil }
        let host = session?.app?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return path + "\u{1F}" + host + "\u{1F}" + value
    }

    /// The brief may offer a direct look at the answer only while the answer
    /// from the current decision round is present in this window's exchanges.
    package var shouldReviewCurrentDecisionAnswer: Bool {
        guard notice == Self.localDecisionNotice,
              let id = decisionAnswerExchangeID else { return false }
        return exchanges.contains { $0.id == id }
    }

    private var reportThreadScope: String? {
        guard report?.threadStatus == "matched", let threadId = report?.threadId else { return nil }
        return threadScope(threadId)
    }

    var last: Judgment? {
        guard let scope = reportThreadScope else { return nil }
        return judgments[scope]
    }

    /// Save the current temporary state only after the engine proved the
    /// active thread.  This is deliberately separate from project memory.
    func suspend() {
        guard let scope = reportThreadScope else { return }
        suspended[scope] = Suspended(question: question, exchanges: exchanges,
                                     history: historyExchanges, judgment: last,
                                     showDecision: showDecision, expanded: expanded)
    }

    /// Attach a new window/session before `select` starts a read.  Every show
    /// begins with a blank in-memory view.  A matching engine response may
    /// restore a suspended state later.
    func prepare(path newPath: String, session newSession: AdvisorSession?) {
        // Invalidate every in-flight result before changing the session.
        clearCard()
        stop()
        suspend()
        session = newSession
        // Attach the new project before the first read. AdvisorWindow can
        // therefore keep a bound context check while selecting its project;
        // manual menu switches still clear that check below.
        path = newPath
        question = ""
        exchanges = []
        historyExchanges = []
        report = nil
        draftExchange = nil
        draft = nil
        option = 0
        showDecision = false
        expanded = false
        restored = false
        outdated = false
        replySuppressed = false
        contextInvalidated = false
        contextNotice = nil
        notice = ""
        issue = ""
        lastPrompt = ""
        decisionAnswerExchangeID = nil
        portfolioAutoRequested = false
        portfolioAutoEligible = true
        windowContextActive = false
    }

    func forget() {
        guard !busy, !saving, draft == nil else { return }
        guard validateContextForAction() else { return }
        if let scope = reportThreadScope { judgments[scope] = nil }
        if let scope = reportThreadScope { suspended[scope] = nil }
        exchanges = []
        historyExchanges = []
        restored = false
        outdated = false
        report = nil
        windowContextActive = false
        decisionAnswerExchangeID = nil
        page = .brief
        load(message: "已清除这次讨论。")
    }

    private func display(_ fresh: AdvisorReport, prompt: String, portfolioAuthorized: Bool = false) {
        decisionAnswerExchangeID = nil
        let proposal = fresh.proposal
        let editing = proposal?.vision != nil || proposal?.decision != nil || proposal?.steps != nil
        let exchange = fresh.answer.map {
            Exchange(question: prompt, reply: $0, usedPortfolioEvidence: portfolioAuthorized,
                     portfolioFingerprint: fresh.portfolioFingerprint)
        }
        let freshScope = fresh.threadStatus == "matched" ? fresh.threadId.flatMap(threadScope) : nil
        // A matched engine report is only a resumable conversation when this
        // window carries a verified session identity. Manual project mode
        // must never resurrect a prior thread just because the report has an
        // old thread id.
        let trustedThread = freshScope != nil && conversationScope != nil
        let sameUnmatchedWindow = windowContextActive
            && report?.threadStatus == fresh.threadStatus
            && (fresh.threadStatus == "unmatched" || fresh.threadStatus == "project")
        let stored = trustedThread ? freshScope.flatMap { suspended.removeValue(forKey: $0) } : nil
        let cached = trustedThread ? (stored?.judgment ?? judgments[freshScope ?? ""]) : nil
        let strictThread = Self.requiresMatchedThread(session?.app) && fresh.threadStatus == "matched"
        let changed = cached.map { !$0.matches(fresh, requireThreadFingerprint: strictThread) } ?? false
        if !trustedThread && !sameUnmatchedWindow {
            exchanges = []
            historyExchanges = []
        } else if let stored {
            // A new transcript fingerprint is a new evidence window even when
            // the Codex thread id stayed the same. Keep the old chat visible
            // for review, but clear its request-only history so it can never
            // be sent as context for the new turn.
            exchanges = stored.exchanges
            historyExchanges = changed ? [] : stored.history
        } else if changed {
            // The current chat page remains readable after a fingerprint
            // change. `requestHistory` below fails closed while `outdated` is
            // true, so this is display-only state.
            historyExchanges = []
        }
        outdated = changed
        restored = false
        report = fresh
        updateCard()
        replySuppressed = fresh.failed == true
            || fresh.nextSource == "paused"
            || (!prompt.isEmpty && fresh.analyzed != true)
        windowContextActive = true
        if let stored {
            // A changed transcript revokes the old judgment, but keep an
            // unsent advisor question visible. It is deliberately excluded
            // from the next request because the changed exchange/history were
            // cleared above; the non-empty question also blocks auto-judgment
            // until the user decides what to do with it.
            question = stored.question
            // A live composer draft always starts in continuation mode. The
            // user can explicitly choose a decision again before appending it.
            showDecision = changed ? false : (hasPrefix ? false : stored.showDecision)
            expanded = changed ? false : stored.expanded
            if let cached, let scope = freshScope { judgments[scope] = cached }
        }
        if let exchange, fresh.analyzed == true, !editing, let scope = freshScope, trustedThread {
            judgments[scope] = Judgment(report: fresh, exchange: exchange)
            outdated = false
        } else if exchange == nil, let cached, !changed, shouldRestoreJudgment(fresh, from: cached) {
            report = reportRestoringJudgment(fresh, from: cached)
            restored = true
            if stored == nil && exchanges.isEmpty { exchanges = [cached.exchange] }
        }
        guard fresh.failed != true, let exchange else { return }
        exchanges.append(exchange)
        if changed { historyExchanges = [] }
        historyExchanges.append(exchange)
        if question == prompt { question = "" }
        option = 0
        page = prompt == Self.judgment || prompt == Self.decide ? .brief : .chat
        if fresh.analyzed == true && (prompt == Self.decide || prompt == Self.judgment) {
            showDecision = true
            expanded = false
            onDiscuss?(false)
            if let decisionNotice = Self.decisionNotice(for: fresh) {
                if decisionNotice == Self.localDecisionNotice,
                   exchanges.contains(where: { $0.id == exchange.id }) {
                    decisionAnswerExchangeID = exchange.id
                }
                notice = decisionNotice
            }
        }
        if editing {
            issue = ""
            draftExchange = exchange.id
            draft = AdvisorDraft(fresh, proposal: proposal)
        }
    }

    // Kept internal so the non-UI regression suite can exercise session
    // restoration without starting a real engine or touching a draft.
    func displayForTesting(_ fresh: AdvisorReport, prompt: String = "", requestPath: String? = nil,
                           requestSession: AdvisorSession? = nil, portfolioAuthorized: Bool = false) {
        guard requestPath == nil || requestPath == path else { return }
        guard requestSession == nil
                || Self.scope(path: path, session: requestSession) == conversationScope else { return }
        display(fresh, prompt: prompt, portfolioAuthorized: portfolioAuthorized)
    }
    struct Confirmation: Decodable { let saved: Bool }
    weak var settings: SettingsModel?
    var engine: EngineClient?
    var session: AdvisorSession?
    @Published var path = ""
    @Published var paths = [String]()
    @Published private(set) var names = UserDefaults.standard.dictionary(forKey: "advisorTitles") as? [String: String] ?? [:]
    @Published var report: AdvisorReport?
    @Published var question = ""
    @Published var exchanges = [Exchange]()
    @Published var draft: AdvisorDraft?
    @Published var busy = false
    @Published var saving = false
    @Published var notice = ""
    @Published var issue = ""
    @Published var model = UserDefaults.standard.string(forKey: "advisorModel") ?? "" {
        didSet { UserDefaults.standard.set(model, forKey: "advisorModel") }
    }
    @Published private(set) var sessionCard: SessionCardResult.Display?
    var showsReportRecap: Bool {
        if case .ready = sessionCard { return false }
        return true
    }
    @Published var panelHeightLimit: CGFloat = 720
    private var cardScope: String?
    private var cardToken = UUID()
    private var cancelCard: (() -> Void)?

    // A card belongs to the attached window, independent of advisor questions and auto-judgments.
    func clearCard() {
        cardToken = UUID()
        cancelCard?()
        cancelCard = nil
        cardScope = nil
        sessionCard = nil
    }

    typealias CardRequest = (AdvisorRequest, @escaping @MainActor (SessionCardResult?) -> Void) -> () -> Void

    func updateCard(using requestCard: CardRequest? = nil) {
        guard !contextInvalidated, hasFillIdentity, conversationScope != nil,
              let app = session?.app, Self.requiresMatchedThread(app),
              let thread = report?.threadId, let scope = reportThreadScope, let send = requestCard ?? engine?.consult
        else { clearCard(); return }
        let revision = scope + "\u{1F}" + (report?.threadFingerprint ?? "")
        guard cardScope != revision else { return }
        clearCard()
        cardScope = revision
        sessionCard = .loading
        let token = cardToken
        let request = AdvisorRequest(method: "card.read", params: .init(repoPath: path, appBundle: app, threadId: thread))
        cancelCard = send(request) { [weak self] (result: SessionCardResult?) in
            guard let self, self.cardToken == token, self.reportThreadScope == scope,
                  !self.contextInvalidated else { return }
            self.cancelCard = nil
            self.sessionCard = SessionCardResult.display(result)
        }
    }

    private var draftExchange: UUID?
    private var generation = 0
    private var cancel: (() -> Void)?
    /// One automatic portfolio judgment per freshly attached conversation.
    /// `stop()` intentionally leaves this untouched so cancel/refresh/clear
    /// cannot accidentally arm a second background request.
    private var portfolioAutoRequested = false
    /// Consumed when the first blank read for a freshly attached window starts.
    /// A later blank refresh is never treated as an automatic trigger.
    private var portfolioAutoEligible = false

    func stop() {
        generation += 1
        cancel?()
        cancel = nil
        busy = false
        isAsking = false
    }

    func retry() { load(lastPrompt) }

    func edit(_ report: AdvisorReport, stage: String? = nil) {
        guard !busy, !saving else { return }
        issue = ""
        var edit = AdvisorDraft(report)
        if let stage {
            edit.pin = stage
            // Selecting a position need not confirm an inferred vision.
            edit.notes = report.notes
        }
        draft = edit
    }

    func select(_ value: String) {
        guard !saving, draft == nil else { return }
        if value != path {
            // Manual project-menu switches do not pass through AdvisorWindow's
            // target hand-off. Preserve a verified thread before clearing the
            // visible state so returning to it can restore after a matched read.
            suspend()
            stop()
            clearCard()
            // Choosing a project from the menu is an intentional project-only
            // view, not a continuation of the previously attached window.
            onContextCheck = nil
            attachedPath = nil
            attachedIdentityKnown = false
            contextInvalidated = false
            contextNotice = nil
            session = nil
            previousPath = path.isEmpty ? nil : path
            question = ""
            option = 0
            showDecision = false
            insertionIssue = ""
            expanded = false
            page = .brief
            notice = ""
            failed = false
            exchanges = []
            historyExchanges = []
            restored = false
            outdated = false
            report = nil
            path = value
            decisionAnswerExchangeID = nil
            portfolioAutoRequested = false
            portfolioAutoEligible = true
        }
        if !value.isEmpty {
            paths.removeAll { $0 == value }
            paths.insert(value, at: 0)
            UserDefaults.standard.set(value, forKey: "advisorProject")
            load()
        }
    }

    func load(_ prompt: String = "", message: String = "") {
        guard let engine, !path.isEmpty, !saving else { return }
        guard prompt.isEmpty || (model.utf16.count <= 160 && !model.contains(where: \.isNewline)) else {
            notice = "请在模型设置中填一行有效的模型名，或清空后重试。"
            return
        }
        // The first empty read is a project brief and must not become blank
        // because the target app momentarily withholds AX identity. Once a
        // report exists, refreshes are checked just like active questions.
        if !prompt.isEmpty || report != nil {
            guard validateContextForAction() else { return }
        }
        let isInitialRead = prompt.isEmpty && portfolioAutoEligible
        if isInitialRead { portfolioAutoEligible = false }
        stop()
        failed = false
        replySuppressed = true
        decisionAnswerExchangeID = nil
        lastPrompt = prompt
        isAsking = !prompt.isEmpty
        let turn = generation
        let requestPath = path
        let requestScope = conversationScope
        // A title-only or project-level view is not a reliable conversation
        // identity.  Do not let it select a similarly named transcript.
        let context = conversationScope == nil ? nil : session
        let history = requestHistory(for: prompt)
        let portfolioAuthorized = settings?.portfolioAdvisorEnabled == true
        let request = AdvisorRequest(params: .init(repoPath: path, sessionKey: context?.key, sessionTitle: context?.title,
            appBundle: context?.app, text: prompt, model: prompt.isEmpty ? nil : model,
            history: String(history.suffix(3500)), hasDraft: hasPrefix,
            // A blank brief may read a bounded local cross-project hint by
            // default. Non-blank questions send it only after cloud history
            // has been enabled in settings.
            portfolio: prompt.isEmpty || portfolioAuthorized ? true : nil))
        busy = true
        notice = message
        cancel = engine.consult(request) { [weak self] (value: AdvisorReport?) in
            guard let self, turn == self.generation, self.path == requestPath,
                  self.conversationScope == requestScope else { return }
            self.busy = false
            self.isAsking = false
            self.cancel = nil
            guard let value else {
                self.failed = true
                self.notice = "无法读取项目。请检查文件夹或重试。"
                return
            }
            if self.names[self.path] != value.projectTitle {
                self.names[self.path] = value.projectTitle
                // Save only human-readable aliases for known projects, never their reports.
                let aliases = self.names.filter { path, title in
                    self.paths.contains(path) && title != URL(fileURLWithPath: path).lastPathComponent
                }
                UserDefaults.standard.set(aliases, forKey: "advisorTitles")
            }
            self.display(value, prompt: prompt, portfolioAuthorized: portfolioAuthorized)
            if value.failed == true {
                self.failed = true
                self.notice = self.restored ? "模型没有答复。已保留上次判断。" : "模型没有答复。已保留本地简报。"
                return
            }
            if prompt == Self.judgment, self.notice == "正在结合其他对话判断…" {
                self.notice = ""
            }
            if isInitialRead, self.shouldRequestPortfolioJudgment(for: value) {
                // Set the guard before starting the nested request. `load`
                // increments generation, so a late first-read callback cannot
                // overwrite the automatic decision or trigger it again.
                self.portfolioAutoRequested = true
                self.notice = "正在结合其他对话判断…"
                self.load(Self.judgment, message: "正在结合其他对话判断…")
            }
        }
    }

    private func shouldRequestPortfolioJudgment(for value: AdvisorReport) -> Bool {
        guard !portfolioAutoRequested,
              settings?.portfolioAdvisorEnabled == true,
              Self.requiresMatchedThread(session?.app),
              value.available,
              value.threadStatus == "matched",
              let threadID = value.threadId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !threadID.isEmpty,
              !restored,
              !failed,
              !hasPrefix,
              draft == nil,
              !showDecision,
              page == .brief,
              question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              (exchanges.isEmpty || outdated),
              lastPrompt.isEmpty,
              !contextInvalidated else { return false }
        return true
    }

    /// Verify a bound conversation before sending a question, a decision, or
    /// a refresh. A missing/negative check is deliberately fail-closed so a
    /// temporary focus change cannot send the old thread's question elsewhere.
    @discardableResult
    package func validateContextForAction() -> Bool {
        guard let check = onContextCheck else {
            markContextVerified()
            return true
        }
        guard check() else {
            if !contextInvalidated { invalidateContext() }
            return false
        }
        markContextVerified()
        return true
    }

    package func invalidateContext(message: String = "当前对话已切换，请重新唤出参谋。", stopRequest: Bool = true) {
        clearCard()
        contextInvalidated = true
        contextNotice = message
        notice = message
        if stopRequest && !saving { stop() }
    }

    package func markContextVerified() {
        let wasInvalidated = contextInvalidated
        contextInvalidated = false
        if wasInvalidated { updateCard() }
        if let contextNotice = self.contextNotice, notice == contextNotice { notice = "" }
        self.contextNotice = nil
    }

    private func requestHistory(for prompt: String, portfolioAuthorized override: Bool? = nil) -> String {
        guard !outdated, prompt != Self.judgment else { return "" }
        let authorized = override ?? (settings?.portfolioAdvisorEnabled == true)
        let currentPortfolio = report?.portfolioFingerprint
        let history = historyExchanges.filter { exchange in
            guard exchange.usedPortfolioEvidence else { return true }
            guard authorized else { return false }
            // If either side has no field, preserve the old client path. When
            // both sides report a hash, do not reuse context after a history
            // selection changed in another conversation.
            guard let currentPortfolio, let exchangePortfolio = exchange.portfolioFingerprint else { return true }
            return currentPortfolio == exchangePortfolio
        }.suffix(4)
            .map { "我：" + $0.question + "\n参谋：" + $0.reply }
            .joined(separator: "\n")
        return String(history.suffix(3500))
    }

    package func requestHistoryForTesting(_ prompt: String, portfolioAuthorized: Bool? = nil) -> String {
        requestHistory(for: prompt, portfolioAuthorized: portfolioAuthorized)
    }

    static let judgment = "结合当初为什么做和现在做到哪了，看看接下来最值得做的一件事。有什么理由反对？"

    private func finishDraft(_ result: String) {
        if let id = draftExchange, let index = exchanges.firstIndex(where: { $0.id == id }) {
            exchanges[index].reply = result
        }
        if let id = draftExchange, let index = historyExchanges.firstIndex(where: { $0.id == id }) {
            historyExchanges[index].reply = result
        }
        draftExchange = nil
        draft = nil
        page = .brief
        onDiscuss?(false)
        notice = result
    }

    func discard() {
        guard !saving else { return }
        finishDraft("已取消，项目记忆没有改变。")
    }

    func confirm(_ edit: AdvisorDraft) {
        guard let engine, let report, !saving else { return }
        let steps = edit.steps
        let keys = steps.map { $0.filter { !$0.isWhitespace }.lowercased() }
        guard steps.count <= 12, Set(keys).count == steps.count, steps.allSatisfy({
            $0.utf16.count <= 160 && $0.unicodeScalars.filter { $0.properties.isIdeographic }.count <= 24
        }), !steps.isEmpty || (report.map?.original ?? "").isEmpty else {
            issue = "请保留 1 至 12 个不同的阶段，每个最多 24 个汉字。"
            return
        }
        guard edit.notes.vision.utf16.count <= 500, edit.notes.decisions.utf16.count <= 4000 else {
            issue = "愿景最多 500 字，决定最多 4000 字。"
            return
        }
        let pin = steps.contains(edit.pin) ? edit.pin : nil
        let request = AdvisorRequest(method: "advisor.confirm", params: .init(repoPath: path, notes: edit.notes,
            revision: report.revision, pinned: pin, steps: steps))
        saving = true
        issue = ""
        cancel = engine.consult(request) { [weak self] (result: Confirmation?) in
            guard let self else { return }
            self.saving = false
            guard let result else { self.issue = "保存失败，草稿还在。请检查目录和引擎。"; return }
            guard result.saved else {
                self.issue = "项目有新进展。先复制要保留的内容，取消后刷新再改。"
                return
            }
            self.finishDraft("已保存在本机，原图未改动。")
            if let settings = self.settings {
                let map = ProjectMap(original: report.map?.original ?? "", pinned: pin)
                settings.rememberRoute(.init(repoPath: self.path, steps: steps, map: map, source: .manual), for: self.path)
                if settings.mainlinePath == self.path { settings.openMainline(refresh: true) }
            }
            self.load(message: self.notice)
        }
    }
}

