import Foundation

struct ShellConfig: Decodable {
    var desktopBundleIDs: [String]?
    var terminalBundleIDs: [String]?
    var repositories: [String]?
    var bunPath: String?
    var engineEntry: String?
    private(set) var issue: Issue?

    enum Issue {
        case unreadable, invalidJSON, field(String)

        func message(_ text: AppText) -> String {
            switch self {
            case .unreadable: return text("Cannot read config.json. Use a regular file under 64 KiB.")
            case .invalidJSON: return text("config.json must contain a valid JSON object.")
            case .field(let name): return text.format("Check the type of %@ in config.json.", name)
            }
        }
    }

    private enum CodingKeys: String, CodingKey {
        case desktopBundleIDs, terminalBundleIDs, repositories, bunPath, engineEntry
    }

    static let support = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/PromptTab", isDirectory: true)
    static let file = support.appendingPathComponent("config.json")

    static func hasSafeConfigPath(_ url: URL) -> Bool {
        !url.resolvingSymlinksInPath().pathComponents.contains { $0.lowercased().hasPrefix(".env") }
    }

    static func load(from url: URL = file) -> ShellConfig {
        guard hasSafeConfigPath(url) else { return Self(issue: .unreadable) }
        do {
            let attributes = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard attributes.isRegularFile == true, attributes.isSymbolicLink == false,
                let size = attributes.fileSize, size <= 64 * 1024
            else { return Self(issue: .unreadable) }
            let data = try Data(contentsOf: url)
            return try JSONDecoder().decode(Self.self, from: data)
        } catch let error as DecodingError {
            if case .typeMismatch(_, let context) = error, let field = context.codingPath.first {
                return Self(issue: .field(field.stringValue))
            }
            return Self(issue: .invalidJSON)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return Self()
        } catch {
            return Self(issue: .unreadable)
        }
    }
}
