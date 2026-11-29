import Foundation

struct AppText {
    private let bundle: Bundle

    init(language: String? = nil) {
        let resources = Bundle.main.bundleURL.pathExtension == "app" ? Bundle.main : Bundle.module
        bundle = language
            .flatMap { resources.url(forResource: $0, withExtension: "lproj") }
            .flatMap(Bundle.init(url:)) ?? resources
    }

    func callAsFunction(_ key: String) -> String {
        bundle.localizedString(forKey: key, value: key, table: nil)
    }

    func format(_ key: String, _ value: String) -> String {
        String(format: self(key), value)
    }
}
