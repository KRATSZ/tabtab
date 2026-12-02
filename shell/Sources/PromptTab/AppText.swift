import Foundation

struct AppText {
    private static var resources: Bundle {
        Bundle.main.bundleURL.pathExtension == "app" ? Bundle.main : Bundle.module
    }
    private let bundle: Bundle

    init(language: String? = nil) {
        let resources = Self.resources
        bundle = language
            .flatMap {
                resources.url(forResource: "Localizable", withExtension: "strings", subdirectory: nil, localization: $0)
            }
            .map { $0.deletingLastPathComponent() }
            .flatMap(Bundle.init(url:)) ?? resources
    }

    static func strings(language: String, table: String = "Localizable") throws -> [String: String] {
        guard let url = resources.url(forResource: table, withExtension: "strings", subdirectory: nil, localization: language),
            let strings = try PropertyListSerialization.propertyList(from: Data(contentsOf: url), format: nil) as? [String: String]
        else { throw CocoaError(.fileReadCorruptFile) }
        return strings
    }

    func callAsFunction(_ key: String) -> String {
        bundle.localizedString(forKey: key, value: key, table: nil)
    }

    func format(_ key: String, _ value: String) -> String {
        String(format: self(key), value)
    }
}
