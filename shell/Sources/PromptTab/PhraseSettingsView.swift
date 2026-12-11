import SwiftUI

@MainActor
struct PhraseSettingsView: View {
    @ObservedObject var model: SettingsModel
    @State private var state = PhraseSettingsState()
    @State private var editor: PhraseDraft?
    @State private var deletion: PhraseEntry?
    @State private var revision = UUID()
    @State private var busy = true
    @State private var issue: String?

    private var text: AppText { model.text }
    private var repo: String { model.mainlinePaths.first ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !state.candidates.isEmpty { suggestions }
            HStack {
                Text(text("Type / and a keyword in the input box to find a phrase."))
                    .foregroundStyle(.secondary)
                Spacer()
                Button(text("Add Phrase")) { editor = PhraseDraft() }
                    .disabled(busy)
            }
            if let issue {
                HStack {
                    Text(text(issue)).foregroundStyle(.orange)
                    Spacer()
                    Button(text("Retry Phrases")) { Task { await reload() } }
                }
            }
            if busy && state.entries.isEmpty {
                ProgressView().controlSize(.small)
                    .accessibilityLabel(Text(text("Loading phrases…")))
            } else if state.entries.isEmpty && issue == nil {
                Text(text("No common phrases yet.")).foregroundStyle(.secondary)
            }
            ForEach(state.entries) { entry in
                SettingsCard(spacing: 6) {
                    HStack {
                        Text(entry.name).font(.headline)
                        Text(text(entry.origin.title))
                            .font(.caption)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.quaternary, in: Capsule())
                        Spacer()
                        Button(text("Edit")) { editor = PhraseDraft(entry) }
                        Button(text("Delete Phrase")) { deletion = entry }
                    }
                    .disabled(busy)
                    Text(entry.preview).lineLimit(2).foregroundStyle(.secondary)
                }
            }
        }
        .task(id: LoadKey(repo: repo, opening: model.phrasesOpening)) { await reload() }
        .sheet(item: $editor) { initial in
            PhraseEditor(draft: initial, text: text, save: save)
        }
        .alert(item: $deletion) { entry in
            Alert(title: Text(text("Delete this phrase?")), message: Text(entry.name),
                  primaryButton: .destructive(Text(text("Delete Phrase"))) { Task { await delete(entry) } },
                  secondaryButton: .cancel(Text(text("Cancel Phrase Edit"))))
        }
    }

    private var suggestions: some View {
        SettingsCard(spacing: 10) {
            Text(text(IntentCopy.phraseTitle)).font(.subheadline.weight(.semibold))
            Text(text(IntentCopy.phraseQuestion)).font(.headline)
            ForEach(state.candidates) { candidate in
                VStack(alignment: .leading, spacing: 6) {
                    Text(candidate.text).fixedSize(horizontal: false, vertical: true)
                    if let similarity = candidate.similarity, let count = candidate.count {
                        HStack(spacing: 10) {
                            Text(text.format(IntentCopy.phraseSimilarity, similarity.formatted(.percent.precision(.fractionLength(0)))))
                            Text(text.format(IntentCopy.phraseCount, count.formatted()))
                        }
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    }
                    HStack {
                        Button(text("Keep Phrase")) { Task { await respond(to: candidate, accept: true) } }
                            .buttonStyle(.borderedProminent)
                        Button(text("Dismiss Phrase")) { Task { await respond(to: candidate, accept: false) } }
                    }
                    .disabled(busy)
                }
                if candidate.id != state.candidates.last?.id { Divider() }
            }
        }
    }

    private func request(_ action: PhraseRequest) async throws -> PhraseRPCResult {
        try await withCheckedThrowingContinuation { continuation in
            model.requestPhrases(action) { continuation.resume(with: $0) }
        }
    }

    private func reload() async {
        let path = repo
        let token = UUID()
        revision = token
        busy = true
        issue = nil
        state.selectRepo(path)
        defer { if revision == token { busy = false } }

        let list = try? await request(.list).entries
        guard revision == token, !Task.isCancelled else { return }
        if let list { state.setEntries(list) }
        else { issue = "Couldn’t load common phrases." }

        guard !path.isEmpty else { return }
        let candidates = try? await request(.suggestions(repo: path)).candidates
        guard revision == token, !Task.isCancelled else { return }
        if let candidates { state.setCandidates(candidates, repo: path) }
        else if issue == nil { issue = "Couldn’t load phrase suggestions." }
    }

    private func save(_ draft: PhraseDraft) async -> Bool {
        guard !busy else { return false }
        busy = true
        issue = nil
        let token = revision
        defer { if revision == token { busy = false } }
        guard let entry = try? await request(.save(id: draft.entryID, name: draft.name, text: draft.text)).entry else {
            return false
        }
        guard revision == token else { return true }
        state.saved(entry, replacing: draft.entryID)
        let path = state.repo
        if !path.isEmpty, let candidates = try? await request(.suggestions(repo: path)).candidates, revision == token {
            state.setCandidates(candidates, repo: path)
        }
        return true
    }

    private func delete(_ entry: PhraseEntry) async {
        guard !busy else { return }
        busy = true
        issue = nil
        let token = revision
        defer { if revision == token { busy = false } }
        let deleted = try? await request(.delete(id: entry.id)).ok
        guard revision == token else { return }
        if deleted == true { state.deleted(entry.id) }
        else { issue = "Couldn’t delete the phrase." }
    }

    private func respond(to candidate: PhraseCandidate, accept: Bool) async {
        let path = state.repo
        guard !busy, !path.isEmpty else { return }
        busy = true
        issue = nil
        let token = revision
        defer { if revision == token { busy = false } }
        let action: PhraseRequest = accept
            ? .accept(repo: path, candidateId: candidate.id, name: nil) : .dismiss(repo: path, candidateId: candidate.id)
        let result = try? await request(action)
        guard revision == token else { return }
        if accept, let entry = result?.entry {
            state.saved(entry)
            state.hideCandidate(candidate.id, repo: path)
        } else if !accept, result?.ok == true {
            state.hideCandidate(candidate.id, repo: path)
        } else {
            issue = "Couldn’t update the phrase suggestion."
        }
    }

    private struct LoadKey: Equatable {
        let repo: String
        let opening: Int
    }
}

@MainActor
private struct PhraseEditor: View {
    @Environment(\.dismiss) private var dismiss
    @State var draft: PhraseDraft
    let text: AppText
    let save: (PhraseDraft) async -> Bool
    @State private var saving = false
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(text(draft.entryID == nil ? "Add Phrase" : "Edit Phrase")).font(.title2)
            TextField(text("Phrase Name"), text: $draft.name)
            Text(text("Phrase Text"))
            TextEditor(text: $draft.text)
                .font(.body)
                .frame(minHeight: 112)
                .border(.quaternary)
                .accessibilityLabel(Text(text("Phrase Text")))
            Text(text("Name up to 80 characters. Text up to 1,000 characters."))
                .font(.caption)
                .foregroundStyle(.secondary)
            if failed { Text(text("Couldn’t save the phrase.")).foregroundStyle(.orange) }
            HStack {
                Spacer()
                Button(text("Cancel Phrase Edit")) { dismiss() }.keyboardShortcut(.cancelAction)
                Button(text("Save Phrase")) {
                    saving = true
                    Task {
                        if await save(draft) { dismiss() }
                        else { failed = true }
                        saving = false
                    }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(!draft.canSave)
            }
        }
        .padding(22)
        .frame(width: 420)
        .disabled(saving)
        .interactiveDismissDisabled(saving)
    }
}
