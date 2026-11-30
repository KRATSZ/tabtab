import Darwin
import Foundation

struct DesktopWorkspace: Sendable {
    let repo: String
    let names: Set<String>
}

enum DesktopWorkspaces {
    private static let metadataLimit = 256 * 1024

    static func directRepo(document: String?, title: String) -> String? {
        for value in [document].compactMap({ $0 }) + [title] + titleParts(title) {
            guard let path = localPath(value.trimmingCharacters(in: .whitespacesAndNewlines)),
                FileManager.default.fileExists(atPath: path),
                let repo = ActiveTargetDetector.repoRoot(path)
            else { continue }
            return repo
        }
        return nil
    }

    static func matchingRepo(title: String, candidates: [DesktopWorkspace]) -> String? {
        let names = Set(([title] + titleParts(title)).map(normalizedName))
        let repos = Set(candidates.filter { !$0.names.isDisjoint(with: names) }.map(\.repo))
        return repos.count == 1 ? repos.first : nil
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
        let metadata = readJSON(home.appendingPathComponent(".dsh/storages/workspace.json"), under: home)
        let tables = metadata["tables"] as? [String: Any] ?? [:]
        let workspaces = tables["workspaces"] as? [String: Any] ?? [:]
        guard workspaces.count <= 256 else { return [] }
        return workspaces.values.compactMap { value in
            guard let record = value as? [String: Any], let path = localPath(record["path"] as? String) else { return nil }
            return candidate(path: path, alias: record["title"] as? String)
        }
    }

    private static func readJSON(_ url: URL, under home: URL) -> [String: Any] {
        let resolved = url.resolvingSymlinksInPath().standardizedFileURL
        guard resolved.path == url.standardizedFileURL.path, resolved.path.hasPrefix(home.path + "/"),
            !resolved.pathComponents.contains(where: { $0.lowercased().hasPrefix(".env") })
        else { return [:] }
        let descriptor = open(resolved.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else { return [:] }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
            info.st_size <= metadataLimit,
            let data = try? file.read(upToCount: metadataLimit + 1), data.count == info.st_size,
            let record = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return [:] }
        return record
    }
}
