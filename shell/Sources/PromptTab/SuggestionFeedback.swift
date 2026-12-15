import Foundation

package struct SuggestionFeedback {
    package struct Observation: Equatable {
        package let event: FeedbackEvent
        package let text: String
        package var eventID: String? = nil
        package var adoptionID: String? = nil
        package var editedTimes: Int? = nil
    }

    private struct Display {
        let prompts: [String]
        var interacted = false
    }

    private struct Paste {
        let adoptionID: String
        let baseline: String
        let before: String?
        var established: Bool
        var edits = 0
    }

    private struct Correction {
        let startedAt: TimeInterval
        var paste: Paste?
    }

    private static let window: TimeInterval = 120
    private var display: Display?
    private var correction: Correction?
    private var lastDraft: String?
    private var submittedAt: TimeInterval?

    package init() {}

    package mutating func show(_ prompts: [String], at now: TimeInterval) -> Observation? {
        guard (display?.prompts ?? []) != prompts else { return nil }
        // Streamed rows extend the same choice. Nobody rejected the first row.
        if let current = display, prompts.starts(with: current.prompts) {
            display = Display(prompts: prompts, interacted: current.interacted)
            return nil
        }
        let ignored = display?.interacted == false ? finish(.ignored, at: now) : nil
        display = prompts.isEmpty ? nil : Display(prompts: prompts)
        return ignored
    }

    package mutating func dismiss(at now: TimeInterval) -> Observation? {
        finish(.dismissed, at: now)
    }

    private mutating func finish(_ event: FeedbackEvent, at now: TimeInterval) -> Observation? {
        guard let text = display?.prompts.first else { return nil }
        display?.interacted = true
        // A later refresh or dismissal must not replace an active adoption baseline.
        if correction?.paste == nil || now - (correction?.startedAt ?? now) > Self.window {
            correction = Correction(startedAt: now, paste: nil)
        }
        return Observation(event: event, text: text)
    }

    package mutating func adopt(_ text: String, expectedDraft: String?, at now: TimeInterval) -> Observation {
        display?.interacted = true
        let id = UUID().uuidString
        let paste = Paste(adoptionID: id, baseline: Self.trim(expectedDraft ?? text), before: lastDraft.map(Self.trim),
                         established: expectedDraft != nil)
        correction = Correction(startedAt: now, paste: paste)
        lastDraft = nil
        return Observation(event: .adopted, text: text, eventID: id)
    }

    package mutating func expectSubmission(at now: TimeInterval) { submittedAt = now }

    package mutating func observeDraft(_ draft: String?, at now: TimeInterval) -> Observation? {
        if let correction, now - correction.startedAt > Self.window { self.correction = nil }
        guard let draft else { return nil }
        if let correction, now < correction.startedAt { return nil }
        let trimmed = Self.trim(draft)
        if !trimmed.isEmpty {
            if let paste = correction?.paste {
                if trimmed == paste.baseline { correction?.paste?.established = true }
                else if !paste.established || (lastDraft == nil && trimmed == paste.before) { return nil }
                else if lastDraft.map(Self.trim) != trimmed { correction?.paste?.edits += 1 }
            }
            lastDraft = draft
            return nil
        }
        let previous = lastDraft
        lastDraft = nil
        let submitted = submittedAt.map { now >= $0 && now - $0 <= 2 } ?? false
        submittedAt = nil
        guard correction != nil || submitted, let previous, Self.trim(previous).count >= 6 else { return nil }
        let paste = correction?.paste
        self.correction = nil
        if let paste, Self.trim(previous) == paste.baseline { return nil }
        return Observation(event: .corrected, text: previous, adoptionID: paste?.adoptionID,
                           editedTimes: paste.map { min(10_000, max(1, $0.edits)) })
    }

    package mutating func discardDraft() {
        correction = nil
        lastDraft = nil
        submittedAt = nil
    }

    private static func trim(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
