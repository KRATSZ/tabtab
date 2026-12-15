import SwiftUI
import AVFoundation

@MainActor
final class ReplyReader: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
    private let voice = AVSpeechSynthesizer()
    @Published private(set) var speaking = false
    private var active: ObjectIdentifier?

    override init() {
        super.init()
        voice.delegate = self
    }

    func toggle(_ text: String) {
        if speaking { stop(); return }
        let phrase = AVSpeechUtterance(string: text)
        phrase.voice = AVSpeechSynthesisVoice(language: "zh-CN")
        phrase.rate = 0.45
        speaking = true
        active = ObjectIdentifier(phrase)
        voice.speak(phrase)
    }

    func stop() {
        active = nil
        speaking = false
        voice.stopSpeaking(at: .immediate)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        finish(ObjectIdentifier(utterance))
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        finish(ObjectIdentifier(utterance))
    }

    nonisolated private func finish(_ id: ObjectIdentifier) {
        Task { @MainActor [weak self] in
            guard let self, self.active == id else { return }
            self.active = nil
            self.speaking = false
        }
    }
}

