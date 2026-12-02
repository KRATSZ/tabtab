import Darwin
import Foundation

struct DesktopWorkspace: Sendable {
    let repo: String
    let names: Set<String>
    var sessionTitles: Set<String> = []
}

enum DesktopWorkspaces {
    private static let metadataLimit = 256 * 1024

    static func directRepo(document: String?, title: String, bundle: String? = nil) -> String? {
        let titles = isHarnessSessionWindow(title, bundle: bundle) ? [] : [title] + titleParts(title)
        for value in [document].compactMap({ $0 }) + titles {
            guard let path = localPath(value.trimmingCharacters(in: .whitespacesAndNewlines)),
                FileManager.default.fileExists(atPath: path),
                let repo = ActiveTargetDetector.repoRoot(path)
            else { continue }
            return repo
        }
        return nil
    }

    static func matchingRepo(title: String, candidates: [DesktopWorkspace], bundle: String? = nil) -> String? {
        let matches: [DesktopWorkspace]
        if isHarnessSessionWindow(title, bundle: bundle) {
            let session = String(title.dropLast(harnessTitleSuffix.count))
            matches = candidates.filter { $0.sessionTitles.contains(session) }
        } else {
            let names = Set(([title] + titleParts(title)).map(normalizedName))
            matches = candidates.filter { !$0.names.isDisjoint(with: names) }
        }
        let repos = Set(matches.map(\.repo))
        return repos.count == 1 ? repos.first : nil
    }

    private static let harnessTitleSuffix = " — DeepSeek Harness"

    private static func isHarnessSessionWindow(_ title: String, bundle: String?) -> Bool {
        bundle == TargetPolicy.deepSeekHarness && title.hasSuffix(harnessTitleSuffix)
    }

    static func configured(_ paths: [String]) -> [DesktopWorkspace] {
        paths.compactMap { candidate(path: NSString(string: $0).expandingTildeInPath) }
    }

    static func read(bundle: String, home: URL) -> [DesktopWorkspace] {
        let root = home.resolvingSymlinksInPath().standardizedFileURL
        if bundle == TargetPolicy.devin { return devin(root) }
        if bundle == TargetPolicy.deepSeekHarness { return deepSeek(root) }
        return []
    }

    private static func titleParts(_ title: String) -> [String] {
        let sections = title.components(separatedBy: " — ")
        return sections + sections.flatMap { $0.components(separatedBy: " - ") }
    }

    private static func normalizedName(_ name: String) -> String {
        name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private static func localPath(_ value: String?) -> String? {
        guard let value, !value.utf8.contains(0) else { return nil }
        if value.hasPrefix("/") { return value }
        guard let url = URL(string: value), url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost"
        else { return nil }
        return url.path
    }

    private static func candidate(path: String, alias: String? = nil) -> DesktopWorkspace? {
        guard path.hasPrefix("/"), FileManager.default.fileExists(atPath: path),
            let repo = ActiveTargetDetector.repoRoot(path)
        else { return nil }
        let names = [URL(fileURLWithPath: repo).lastPathComponent, URL(fileURLWithPath: path).lastPathComponent]
            + [alias].compactMap { $0 }
        return DesktopWorkspace(repo: repo, names: Set(names.map(normalizedName).filter { !$0.isEmpty }))
    }

    private static func devin(_ home: URL) -> [DesktopWorkspace] {
        let root = home.appendingPathComponent("Library/Application Support/Devin", isDirectory: true)
        let storage = root.appendingPathComponent("User/workspaceStorage", isDirectory: true)
        let generated = root.appendingPathComponent("Workspaces", isDirectory: true)
        let stop = ProcessInfo.processInfo.systemUptime + 0.25

        func workspace(_ metadata: [String: Any]) -> [DesktopWorkspace] {
            if let folder = localPath((metadata["folder"] ?? metadata["folderUri"]) as? String) {
                return [candidate(path: folder)].compactMap { $0 }
            }
            guard let path = localPath((metadata["workspace"] ?? metadata["configURIPath"] ?? metadata["workspaceUri"]) as? String)
            else { return [] }
            let url = URL(fileURLWithPath: path).standardizedFileURL
            guard url.path.hasPrefix(generated.path + "/") else { return [] }
            let folders = readJSON(url, under: home)["folders"] as? [[String: Any]] ?? []
            return folders.compactMap { folder in
                let path = (folder["path"] as? String).flatMap { value -> String? in
                    guard !value.utf8.contains(0) else { return nil }
                    return URL(fileURLWithPath: value, relativeTo: url.deletingLastPathComponent()).standardizedFileURL.path
                } ?? localPath(folder["uri"] as? String)
                return path.flatMap { candidate(path: $0, alias: folder["name"] as? String) }
            }
        }

        var result: [DesktopWorkspace] = []
        if let entries = FileManager.default.enumerator(
            at: storage, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles, .skipsSubdirectoryDescendants]
        ) {
            for entry in entries.prefix(256) {
                guard ProcessInfo.processInfo.systemUptime < stop else { break }
                guard let url = entry as? URL else { continue }
                result += workspace(readJSON(url.appendingPathComponent("workspace.json"), under: home))
            }
        }

        let global = readJSON(root.appendingPathComponent("User/globalStorage/storage.json"), under: home)
        let windows = global["windowsState"] as? [String: Any] ?? [:]
        let recent = global["openedPathsList"] as? [String: Any] ?? [:]
        let records = [windows["lastActiveWindow"] as? [String: Any]].compactMap { $0 }
            + (windows["openedWindows"] as? [[String: Any]] ?? [])
            + (recent["entries"] as? [[String: Any]] ?? [])
        for record in records.prefix(128) where ProcessInfo.processInfo.systemUptime < stop {
            result += workspace(record)
            if let identifier = record["workspaceIdentifier"] as? [String: Any] {
                result += workspace(identifier)
            }
        }
        return result
    }

    private static func deepSeek(_ home: URL) -> [DesktopWorkspace] {
        let storage = home.appendingPathComponent(".dsh", isDirectory: true)
            .appendingPathComponent("storages", isDirectory: true)
        let metadata = readJSON(storage.appendingPathComponent("workspace.json"), under: home)
        let tables = metadata["tables"] as? [String: Any] ?? [:]
        let workspaces = tables["workspaces"] as? [String: Any] ?? [:]
        guard workspaces.count <= 256 else { return [] }
        var candidates: [String: DesktopWorkspace] = [:]
        var owners: [String: Set<String>] = [:]
        for (key, value) in workspaces {
            guard let record = value as? [String: Any] else { continue }
            if let path = localPath(record["path"] as? String) {
                candidates[key] = candidate(path: path, alias: record["title"] as? String)
            }
            for id in record["sessionIds"] as? [String] ?? [] {
                owners[id, default: []].insert(key)
            }
        }
        if !candidates.isEmpty && !owners.isEmpty {
            for (title, key) in harnessSessionMatches(storage: storage, home: home, owners: owners, candidates: candidates) {
                candidates[key]?.sessionTitles.insert(title)
            }
        }
        return Array(candidates.values)
    }

    private static func harnessSessionMatches(
        storage: URL, home: URL, owners: [String: Set<String>], candidates: [String: DesktopWorkspace]
    ) -> [String: String] {
        var complete = true
        guard let entries = FileManager.default.enumerator(at: storage, includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles], errorHandler: { _, _ in complete = false; return false })
        else { return [:] }
        let stop = ProcessInfo.processInfo.systemUptime + 0.25
        let decoder = JSONDecoder()
        var titles: [String: [(id: String, cwd: String?)]] = [:]
        var idCounts: [String: Int] = [:]
        for (index, entry) in entries.enumerated() {
            guard index < 4096, ProcessInfo.processInfo.systemUptime < stop else { return [:] }
            guard let url = entry as? URL else { return [:] }
            let depth = entries.level
            if depth >= 2 && (depth != 2 || url.lastPathComponent != "sessions") {
                entries.skipDescendants()
            }
            guard depth == 3, url.deletingLastPathComponent().lastPathComponent == "sessions",
                url.pathExtension == "json" else { continue }
            guard let data = readMetadata(url, under: home),
                let sidecar = try? decoder.decode(HarnessSidecar.self, from: data),
                sidecar.version == 7, sidecar.record.identity.formatVersion == 4 else { return [:] }
            let id = url.deletingPathExtension().lastPathComponent
            idCounts[id, default: 0] += 1
            let rows = sidecar.record.rows
            guard let title = rows.title?.val, !title.isEmpty else { continue }
            let cwd = rows.workingDirectory?.val ?? sidecar.record.identity.cwd
            titles[title, default: []].append((id, localPath(cwd)))
        }
        guard complete else { return [:] }
        var matches: [String: String] = [:]
        for (title, sessions) in titles {
            guard ProcessInfo.processInfo.systemUptime < stop else { return [:] }
            // A title in another workspace or an unlisted session still makes the window ambiguous.
            var isDirectory = ObjCBool(false)
            guard sessions.count == 1, let session = sessions.first, idCounts[session.id] == 1,
                owners[session.id]?.count == 1, let owner = owners[session.id]?.first,
                let repo = candidates[owner]?.repo, let cwd = session.cwd,
                FileManager.default.fileExists(atPath: cwd, isDirectory: &isDirectory), isDirectory.boolValue,
                ActiveTargetDetector.repoRoot(cwd) == repo
            else { continue }
            matches[title] = owner
        }
        return matches
    }

    private struct HarnessSidecar: Decodable {
        struct Record: Decodable {
            struct Identity: Decodable {
                let formatVersion: Int
                let cwd: String
            }

            struct Rows: Decodable {
                struct Title: Decodable {
                    let val: String?

                    private enum CodingKeys: CodingKey { case val }

                    init(from decoder: Decoder) throws {
                        let fields = try decoder.container(keyedBy: CodingKeys.self)
                        do { val = try fields.decodeIfPresent(String.self, forKey: .val) }
                        catch DecodingError.typeMismatch { val = nil }
                    }
                }

                struct WorkingDirectory: Decodable { let val: String }

                let title: Title?
                let workingDirectory: WorkingDirectory?
            }

            let identity: Identity
            let rows: Rows
        }

        let version: Int
        let record: Record
    }

    private static func readJSON(_ url: URL, under home: URL) -> [String: Any] {
        guard let data = readMetadata(url, under: home) else { return [:] }
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    private static func readMetadata(_ url: URL, under home: URL) -> Data? {
        let resolved = url.resolvingSymlinksInPath().standardizedFileURL
        guard resolved.path == url.standardizedFileURL.path, resolved.path.hasPrefix(home.path + "/"),
            !resolved.pathComponents.contains(where: { $0.lowercased().hasPrefix(".env") })
        else { return nil }
        let descriptor = open(resolved.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else { return nil }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
            info.st_size <= metadataLimit,
            let data = try? file.read(upToCount: metadataLimit + 1), data.count == info.st_size
        else { return nil }
        return data
    }
}
