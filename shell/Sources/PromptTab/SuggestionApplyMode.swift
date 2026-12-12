import CryptoKit
import Foundation

package enum SuggestionApplyMode: String, Decodable {
    case append, `continue`, replace

    static func draftID(_ draft: String) -> String {
        SHA256.hash(data: Data(draft.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
