import CryptoKit
import Foundation

package enum SuggestionApplyMode: String, Decodable {
    case append, `continue`, replace

    static func draftID(_ draft: String) -> String {
        SHA256.hash(data: Data(draft.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

package struct SuggestionApplication {
    let mode: SuggestionApplyMode
    let generatedFrom: String?

    package init(mode: SuggestionApplyMode = .append, generatedFrom: String? = nil) {
        self.mode = mode
        self.generatedFrom = generatedFrom
    }

    func canApplyContinuation(to text: String, sampledDraft: String?) -> Bool {
        guard let generatedFrom else { return false }
        if generatedFrom.utf16.elementsEqual(text.utf16) { return true }
        return sampledDraft?.utf16.elementsEqual(text.utf16) == true
            && !DesktopDraft.hasSignificantChange(from: generatedFrom, to: text)
    }
}
