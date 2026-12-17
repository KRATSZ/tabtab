import Combine
import Foundation

struct CardSession {
    let path: String
    let key, title: String?
    let app: String

    static func forTarget(_ target: ActiveTarget?) -> Self? {
        guard let target, TargetPolicy.supportedCardBundles.contains(target.appBundle), let repo = target.repo, repo.hasPrefix("/") else { return nil }
        // Never pass a window title as an ID hint. It can itself look like a real session ID.
        return Self(path: repo, key: target.appBundle + "|window-" + String(CFHash(target.window), radix: 16),
                    title: target.sessionTitle, app: target.appBundle)
    }
}

struct SessionCardResult: Decodable {
    enum Status: String, Decodable { case ready, unstarted, unmatched, unavailable }
    enum Reason: String, Decodable { case unconfigured, failed }
    struct Card: Decodable {
        let title, why, progress, remind: String
    }

    let status: Status
    let reason: Reason?
    let sessionId, sessionTitle: String?
    let card: Card?
    let note: String

    enum Display: Equatable {
        case loading
        case ready(title: String, why: String, progress: String, remind: String)
        case unstarted, unmatched
        case unavailable(Reason)

        var message: String? {
            switch self {
            case .loading: return "Reading this conversation…"
            case .ready: return nil
            case .unstarted: return "This conversation hasn’t started yet."
            case .unmatched: return "Couldn’t identify this conversation. Show more of the conversation and try again."
            case .unavailable(.unconfigured): return "Set up an AI service to generate recaps and reminders."
            case .unavailable(.failed): return "Couldn’t generate a recap. Use Refresh to try again."
            }
        }
    }

    var display: Display {
        switch status {
        case .unmatched: return .unmatched
        case .unstarted: return .unstarted
        case .unavailable: return .unavailable(reason ?? .failed)
        case .ready:
            guard let card, [card.title, card.why, card.progress, card.remind].allSatisfy({ !$0.trimmed.isEmpty })
            else { return .unavailable(.failed) }
            return .ready(title: card.title, why: card.why, progress: card.progress, remind: card.remind)
        }
    }
}

struct NoteReadResult: Decodable {
    let sessionId, content: String
    let updatedAt: Double?
}

struct NoteWriteResult: Decodable {
    let sessionId: String
    let saved: Bool
    let updatedAt: Double
}

@MainActor
final class CardModel: ObservableObject {
    enum NoteSaveState: Equatable { case idle, dirty, saving, saved, failed }
    @Published private(set) var card: SessionCardResult.Display = .loading
    @Published private(set) var heading = ""
    @Published private(set) var noteSessionId: String?
    @Published private(set) var noteText = ""
    @Published private(set) var noteSaveState: NoteSaveState = .idle
    @Published var panelHeightLimit: CGFloat = 680
    var onDismiss: (() -> Void)?
    var onSettings: (() -> Void)?
    var onResize: ((CGFloat) -> Void)?

    private var engine: CardEngine
    private var session: CardSession?
    private var viewport: String?
    private var generation = UUID()
    private var cancelCard: (() -> Void)?
    private var edited = false
    private var refreshPending = false
    private let debounce = DeferredAction()

    // Keep an unsaved note until its own write is acknowledged, even across hide / reopen.
    // A session has at most one write in flight so an older write cannot finish last on disk.
    private final class PendingNote {
        var text: String
        var writing = false
        var writeAgain = false
        var failed = false
        init(_ text: String) { self.text = text }
    }
    private var pending: [String: PendingNote] = [:]
    private var drainCallbacks: [(Bool) -> Void] = []
    static let maxNoteBytes = 64 * 1024
    var noteTooLong: Bool { noteText.utf8.count > Self.maxNoteBytes }
    var loading: Bool { card == .loading || refreshPending }

    init(engine: CardEngine) { self.engine = engine }

    func replaceEngine(_ engine: CardEngine) {
        self.engine = engine
        if session != nil { loadCard(force: false) }
    }

    func showUnmatched() {
        close()
        card = .unmatched
    }

    func open(_ session: CardSession, readViewport: (@escaping @MainActor (String?) -> Void) -> Void) {
        close()
        self.session = session
        heading = Self.heading(session, title: session.title)
        let token = generation
        readViewport { [weak self] value in
            guard let self, self.generation == token else { return }
            self.viewport = value
            self.loadCard(force: false)
        }
    }

    func close() {
        refreshPending = false
        flushNoteIfNeeded()
        generation = UUID()
        cancelCard?()
        cancelCard = nil
        session = nil
        viewport = nil
        card = .loading
        heading = ""
        resetNote()
    }

    private func resetNote() {
        noteSessionId = nil
        noteText = ""
        noteSaveState = .idle
        edited = false
    }

    private static func heading(_ session: CardSession, title: String?) -> String {
        let folder = URL(fileURLWithPath: session.path).lastPathComponent
        guard let name = title?.trimmed, !name.isEmpty else { return folder }
        return name + " · " + folder
    }

    func refreshCard() {
        guard !loading, session != nil else { return }
        if let id = noteSessionId, pending[id] != nil {
            refreshPending = true
            flushNoteIfNeeded()
        } else {
            loadCard(force: true)
        }
    }

    private func loadCard(force: Bool) {
        guard let session else { return }
        generation = UUID()
        let token = generation
        cancelCard?()
        card = .loading
        // A rapid reopen can read an older server snapshot just before the previous write finishes.
        let outstanding = pending
        // A refresh belongs to the already identified conversation, even if another
        // same-titled thread has since appeared in the index.
        let lockedID = noteSessionId
        let request = CardRequest.card(session, viewportText: lockedID == nil ? viewport : nil,
                                          force: force, threadId: lockedID)
        cancelCard = engine.consult(request) { [weak self] (result: SessionCardResult?) in
            guard let self, token == self.generation else { return }
            self.cancelCard = nil
            guard let result else {
                self.card = .unavailable(.failed)
                return
            }
            guard lockedID == nil || result.sessionId == lockedID else {
                self.showUnmatched()
                return
            }
            self.card = result.display
            let id = result.status == .unmatched ? nil : result.sessionId?.trimmed
            if id != self.noteSessionId {
                self.flushNoteIfNeeded()
                self.resetNote()
            }
            self.heading = Self.heading(session, title: result.sessionTitle ?? session.title)
            guard let id, !id.isEmpty else { return }
            self.noteSessionId = id
            guard !self.edited else { return }
            if let draft = self.pending[id] ?? outstanding[id] {
                self.noteText = draft.text
                self.edited = true
                self.noteSaveState = draft.failed ? .failed : (draft.writing ? .saving : .saved)
            } else {
                self.noteText = result.note
            }
        }
    }

    func editNote(_ text: String, for id: String) {
        guard noteSessionId == id, !noteText.utf8.elementsEqual(text.utf8) else { return }
        edited = true
        noteText = text
        let draft = pending[id] ?? PendingNote(text)
        draft.text = text
        draft.failed = noteTooLong
        pending[id] = draft
        noteSaveState = noteTooLong ? .failed : .dirty
        debounce.schedule(after: 0.5) { [weak self] in self?.flushNoteIfNeeded() }
    }

    func flushNoteIfNeeded() {
        debounce.cancel()
        guard let id = noteSessionId else { return }
        write(id)
    }

    /// Engine replacement and termination must also wait for notes from already hidden windows.
    func flushAllNotes(completion: @escaping (Bool) -> Void) {
        debounce.cancel()
        for id in Array(pending.keys) { write(id) }
        drainCallbacks.append(completion)
        finishDrainingIfNeeded()
    }

    private func finishDrainingIfNeeded() {
        guard !drainCallbacks.isEmpty, !pending.values.contains(where: { $0.writing }) else { return }
        let callbacks = drainCallbacks
        drainCallbacks.removeAll()
        let saved = pending.isEmpty
        callbacks.forEach { $0(saved) }
    }

    private func write(_ id: String) {
        guard let draft = pending[id] else { return }
        if draft.writing {
            draft.writeAgain = true
            return
        }
        let text = draft.text
        guard text.utf8.count <= Self.maxNoteBytes else {
            draft.failed = true
            if noteSessionId == id {
                refreshPending = false
                noteSaveState = .failed
            }
            return
        }
        draft.failed = false
        draft.writing = true
        draft.writeAgain = false
        if noteSessionId == id { noteSaveState = .saving }
        _ = engine.consult(.writeNote(sessionId: id, content: text)) { [weak self] (reply: NoteWriteResult?) in
            guard let self, self.pending[id] === draft else { return }
            draft.writing = false
            let current = self.noteSessionId == id
            if !draft.text.utf8.elementsEqual(text.utf8) {
                if draft.writeAgain || (current && self.refreshPending) || !self.drainCallbacks.isEmpty {
                    self.write(id)
                }
            } else {
                let saved = reply?.sessionId == id && reply?.saved == true
                draft.failed = !saved
                if saved { self.pending.removeValue(forKey: id) }
                if current {
                    self.noteSaveState = saved ? .saved : .failed
                    if self.refreshPending {
                        self.refreshPending = false
                        if saved { self.loadCard(force: true) }
                    }
                }
            }
            self.finishDrainingIfNeeded()
        }
    }
}
