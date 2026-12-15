import Darwin
import Foundation
import SQLite3

package struct DesktopWorkspace: Sendable {
    package let repo: String
    let names: Set<String>
    package internal(set) var sessionTitles: Set<String> = []
    package internal(set) var ambiguousSessionTitles: Set<String> = []
}

package enum DesktopWorkspaces {
    private static let metadataLimit = 256 * 1024
    private static let systemRoots: Set<String> = [
        "/", "/Applications", "/Library", "/Network", "/System", "/Users", "/Volumes",
        "/bin", "/cores", "/dev", "/etc", "/opt", "/private", "/sbin", "/tmp", "/usr", "/var",
        "/private/etc", "/private/tmp", "/private/var", "/private/var/folders", "/private/var/tmp",
    ]

    package static func directRepo(document: String?, title: String, bundle: String? = nil) -> String? {
        let titles = isHarnessSessionWindow(title, bundle: bundle) ? [] : [title] + titleParts(title)
        let broad = broadPaths(home: nil)
        for value in [document].compactMap({ $0 }) + titles {
            guard let path = localPath(value.trimmingCharacters(in: .whitespacesAndNewlines)),
                let repo = normalizedRepo(path, broad: broad)
            else { continue }
            return repo
        }
        return nil
    }

    /// A cheap change marker for the Codex session index.  The desktop detector
    /// uses it to refresh a same-titled thread immediately after Codex writes the
    /// SQLite database or its WAL.  A title alone cannot distinguish two projects
    /// that happen to use the same conversation name.
    package static func codexStoreSignature(home: URL) -> String? {
        let state = home.resolvingSymlinksInPath().standardizedFileURL
            .appendingPathComponent(".codex/state_5.sqlite")
        // Do not include `-shm`: opening the database can update its shared
        // memory bookkeeping without changing the thread index itself.
        let paths = [state, URL(fileURLWithPath: state.path + "-wal")]
        var values: [String] = []
        for path in paths {
            guard let resource = try? path.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey]),
                  resource.fileSize != nil || resource.contentModificationDate != nil else { continue }
            let modified = resource.contentModificationDate?.timeIntervalSinceReferenceDate ?? -.infinity
            values.append(path.path + "=" + String(resource.fileSize ?? -1) + "@" + String(format: "%.9f", modified))
        }
        return values.isEmpty ? nil : values.joined(separator: "|")
    }

    package static func matchingRepo(title: String, candidates: [DesktopWorkspace], bundle: String? = nil) -> String? {
        let matches: [DesktopWorkspace]
        if isHarnessSessionWindow(title, bundle: bundle) {
            let session = String(title.dropLast(harnessTitleSuffix.count))
            matches = candidates.filter { $0.sessionTitles.contains(session) }
        } else if let bundle, isCodexBundle(bundle) {
            guard let session = sessionTitle(windowTitle: title, bundle: bundle) else { return nil }
            // Codex titles are the conversation identity.  Strip only the
            // punctuation/spacing that the window chrome can change, then
            // require the complete normalized title.  Substring matching
            // would turn a short title such as “首页” into “首页改版”.
            let normalizedSession = normalizedTitle(session)
            guard !normalizedSession.isEmpty else { return nil }
            let titled = candidates.filter { workspace in
                workspace.sessionTitles.contains { normalizedTitle($0) == normalizedSession }
            }
            // Any ambiguous record poisons the title globally.  Do not let a
            // second unique project survive after an ambiguous match in the
            // first project (A+A+B must still fail closed).
            guard titled.allSatisfy({ !$0.ambiguousSessionTitles.contains(normalizedSession) }) else { return nil }
            matches = titled
        } else {
            let names = Set(([title] + titleParts(title)).map(normalizedName))
            matches = candidates.filter { !$0.names.isDisjoint(with: names) }
        }
        let repos = Set(matches.map(\.repo))
        return repos.count == 1 ? repos.first : nil
    }

    private static func isCodexBundle(_ bundle: String) -> Bool {
        bundle == TargetPolicy.codex || bundle == "com.openai.chat"
    }

    private static let harnessTitleSuffix = " — DeepSeek Harness"

    private static func isHarnessSessionWindow(_ title: String, bundle: String?) -> Bool {
        bundle == TargetPolicy.deepSeekHarness && title.hasSuffix(harnessTitleSuffix)
    }

    /// App names that carry no session meaning on their own.
    private static let appNames: Set<String> = [
        "codex", "chatgpt", "openai", "cursor", "devin", "windsurf", "deepseek", "deepseek harness",
        "claude", "claude code", "terminal", "iterm2", "ghostty", "wezterm", "warp", "prompt tab",
    ]

    /// Extracts the pure session title from a window title, or nil when the title is only an app name.
    ///
    /// DeepSeek Harness titles read `<session> — DeepSeek Harness`; other apps often append their own
    /// name after an em dash or a hyphen. Plain app names are not sessions.
    package static func sessionTitle(windowTitle: String, bundle: String) -> String? {
        let trimmed = windowTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if isHarnessSessionWindow(trimmed, bundle: bundle) {
            let session = String(trimmed.dropLast(harnessTitleSuffix.count))
            guard let sanitized = sanitizedSessionTitle(session), !isAppName(sanitized) else { return nil }
            return sanitized
        }
        var value = trimmed
        // Remove at most two trailing app-name segments, for titles such as `Task — repo - Codex`.
        for _ in 0..<2 {
            guard let split = trailingAppNameSplit(value) else { break }
            value = split
        }
        guard let session = sanitizedSessionTitle(value), !isAppName(session) else { return nil }
        return session
    }

    /// Session titles travel to the engine, which rejects control characters and very long values.
    package static func sanitizedSessionTitle(_ value: String) -> String? {
        let controls = CharacterSet.controlCharacters
        let cleaned = String(String.UnicodeScalarView(value.unicodeScalars.filter { !controls.contains($0) }))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        return String(cleaned.prefix(sessionTitleLimit))
    }

    package static let sessionTitleLimit = 180


    private static func isAppName(_ value: String) -> Bool {
        appNames.contains(value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    private static func trailingAppNameSplit(_ value: String) -> String? {
        for separator in [" — ", " - "] {
            guard let range = value.range(of: separator, options: .backwards) else { continue }
            let tail = String(value[range.upperBound...])
            guard isAppName(tail) else { continue }
            return String(value[..<range.lowerBound])
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return nil
    }

    static func configured(_ paths: [String]) -> [DesktopWorkspace] {
        let broad = broadPaths(home: nil)
        return paths.compactMap { candidate(path: NSString(string: $0).expandingTildeInPath, broad: broad) }
    }

    package static func read(bundle: String, home: URL) -> [DesktopWorkspace] {
        let root = home.resolvingSymlinksInPath().standardizedFileURL
        if isCodexBundle(bundle) { return codex(root) }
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

    private static func normalizedTitle(_ title: String) -> String {
        let ignored = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters).union(.symbols)
        let folded = title.precomposedStringWithCompatibilityMapping.lowercased()
        return String(String.UnicodeScalarView(folded.unicodeScalars.filter { !ignored.contains($0) }))
    }

    private static func localPath(_ value: String?) -> String? {
        guard let value, !value.utf8.contains(0) else { return nil }
        if value.hasPrefix("/") { return value }
        guard let url = URL(string: value), url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost"
        else { return nil }
        return url.path
    }

    /// Directories that are never a repository: filesystem roots, temp roots, and the user's home itself.
    ///
    /// Codex threads and DeepSeek Harness sessions both land in `/` or `/private/tmp` when a test run
    /// forgets to set a working directory, so both paths share one rule.
    private static func broadPaths(home: URL?) -> Set<String> {
        let resolvedHome = (home ?? FileManager.default.homeDirectoryForCurrentUser)
            .resolvingSymlinksInPath().standardizedFileURL.path
        let temporaryRoot = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().standardizedFileURL.path
        return Set(systemRoots.union([resolvedHome, temporaryRoot]).map { $0.lowercased() })
    }

    /// One directory as a repository path. A missing `.git` is normal — the directory is its own
    /// repository — but broad directories are refused so the HUD never names `/private/tmp` or `~`.
    private static func normalizedRepo(_ path: String, broad: Set<String>) -> String? {
        guard path.hasPrefix("/"), !path.utf8.contains(0) else { return nil }
        var isDirectory = ObjCBool(false)
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory), isDirectory.boolValue
        else { return nil }
        let resolved = URL(fileURLWithPath: path, isDirectory: true)
            .resolvingSymlinksInPath().standardizedFileURL.path
        guard !broad.contains(resolved.lowercased()) else { return nil }
        let repo = ActiveTargetDetector.repoRoot(resolved) ?? resolved
        guard !broad.contains(repo.lowercased()) else { return nil }
        return repo
    }

    private static func candidate(path: String, alias: String? = nil, broad: Set<String>) -> DesktopWorkspace? {
        guard let repo = normalizedRepo(path, broad: broad) else { return nil }
        return workspace(repo: repo, path: URL(fileURLWithPath: path).standardizedFileURL.path, alias: alias)
    }

    private static func workspace(repo: String, path: String, alias: String? = nil) -> DesktopWorkspace {
        let names = [URL(fileURLWithPath: repo).lastPathComponent, URL(fileURLWithPath: path).lastPathComponent]
            + [alias].compactMap { $0 }
        return DesktopWorkspace(repo: repo, names: Set(names.map(normalizedName).filter { !$0.isEmpty }))
    }

    private static func codex(_ home: URL) -> [DesktopWorkspace] {
        let url = home.appendingPathComponent(".codex/state_5.sqlite")
        guard (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { return [] }
        var database: OpaquePointer?
        let opened = sqlite3_open_v2(url.path, &database, SQLITE_OPEN_READONLY, nil)
        defer { sqlite3_close(database) }
        guard opened == SQLITE_OK, let database else { return [] }
        sqlite3_busy_timeout(database, 50)
        let columns = codexThreadColumns(database)
        guard columns.contains("cwd") else { return [] }

        // Codex tracks user-facing activity separately from background updates in newer state databases.
        let timestamps = [
            ("recency_at_ms", "NULLIF(recency_at_ms, 0)"),
            ("recency_at", "NULLIF(recency_at, 0) * 1000"),
            ("updated_at_ms", "updated_at_ms"),
            ("updated_at", "updated_at * 1000"),
        ].compactMap { columns.contains($0.0) ? $0.1 : nil }
        guard !timestamps.isEmpty else { return [] }
        let activity = timestamps.count == 1 ? timestamps[0] : "COALESCE(\(timestamps.joined(separator: ", ")))"
        var filters: [String] = []
        if columns.contains("archived") { filters.append("archived = 0") }
        if columns.contains("attached_thread_parent_id") { filters.append("attached_thread_parent_id IS NULL") }
        if columns.contains("source") {
            filters.append(#"source NOT IN ('exec', 'subagent') AND source NOT LIKE '{"subagent":%'"#)
        }
        let whereClause = filters.isEmpty ? "" : " WHERE " + filters.joined(separator: " AND ")
        let tieBreaker = columns.contains("id") ? ", id DESC" : ""
        let hasName = columns.contains("name")
        let nameColumn = hasName ? "name" : "NULL"
        let limit = hasName ? 200 : 1
        let sql = "SELECT cwd, \(nameColumn) FROM threads\(whereClause) ORDER BY \(activity) DESC\(tieBreaker) LIMIT \(limit)"
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(database, sql, -1, &statement, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(statement) }

        let broad = broadPaths(home: home)
        var workspaces: [DesktopWorkspace] = []
        var sessionTitleIndexes: [String: Int] = [:]
        while sqlite3_step(statement) == SQLITE_ROW {
            guard let path = columnText(statement, 0), let repo = normalizedRepo(path, broad: broad) else { continue }
            let directory = URL(fileURLWithPath: path, isDirectory: true)
            let title = columnText(statement, 1)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let normalized = title.isEmpty ? "" : normalizedTitle(title)
            let titleKey = normalized.isEmpty ? nil : repo + "\u{1F}" + normalized
            if let titleKey, let index = sessionTitleIndexes[titleKey] {
                // Two interactive threads in one project can share a title.
                // Keep the workspace record for diagnostics, but mark that
                // title ambiguous so it cannot select one thread's memory.
                workspaces[index].ambiguousSessionTitles.insert(normalized)
                continue
            }
            var value = workspace(repo: repo, path: directory.standardizedFileURL.path)
            if !title.isEmpty { value.sessionTitles.insert(title) }
            workspaces.append(value)
            if let titleKey { sessionTitleIndexes[titleKey] = workspaces.count - 1 }
        }
        return workspaces
    }

    private static func columnText(_ statement: OpaquePointer?, _ index: Int32) -> String? {
        guard let text = sqlite3_column_text(statement, index) else { return nil }
        let bytes = UnsafeBufferPointer(start: text, count: Int(sqlite3_column_bytes(statement, index)))
        return String(bytes: bytes, encoding: .utf8)
    }

    private static func codexThreadColumns(_ database: OpaquePointer) -> Set<String> {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(database, "PRAGMA table_info(threads)", -1, &statement, nil) == SQLITE_OK
        else { return [] }
        defer { sqlite3_finalize(statement) }
        var columns: Set<String> = []
        while sqlite3_step(statement) == SQLITE_ROW {
            if let name = sqlite3_column_text(statement, 1) { columns.insert(String(cString: name)) }
        }
        return columns
    }

    private static func devin(_ home: URL) -> [DesktopWorkspace] {
        let root = home.appendingPathComponent("Library/Application Support/Devin", isDirectory: true)
        let storage = root.appendingPathComponent("User/workspaceStorage", isDirectory: true)
        let generated = root.appendingPathComponent("Workspaces", isDirectory: true)
        let stop = ProcessInfo.processInfo.systemUptime + 0.25
        let broad = broadPaths(home: home)

        func workspace(_ metadata: [String: Any]) -> [DesktopWorkspace] {
            if let folder = localPath((metadata["folder"] ?? metadata["folderUri"]) as? String) {
                return [candidate(path: folder, broad: broad)].compactMap { $0 }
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
                return path.flatMap { candidate(path: $0, alias: folder["name"] as? String, broad: broad) }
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
        let records = tables["workspaces"] as? [String: Any] ?? [:]
        guard records.count <= 256 else { return [] }
        let broad = broadPaths(home: home)
        var candidates: [String: DesktopWorkspace] = [:]
        for (key, value) in records {
            guard let record = value as? [String: Any], let path = localPath(record["path"] as? String),
                let workspace = candidate(path: path, alias: record["title"] as? String, broad: broad)
            else { continue }
            candidates[key] = workspace
        }
        guard !candidates.isEmpty else { return [] }
        // `sessionIds` membership cannot be trusted: the app rewrites it, and most sessions never show
        // up in any workspace. A session's own working directory is the dependable link, so titles are
        // mapped back to workspaces by path instead.
        guard let sessions = harnessSessions(storage: storage, home: home) else { return Array(candidates.values) }
        for (title, key) in harnessSessionMatches(sessions: sessions, candidates: candidates, broad: broad) {
            candidates[key]?.sessionTitles.insert(title)
        }
        return Array(candidates.values)
    }

    private struct HarnessSession {
        let title: String?
        let cwd: String?
    }

    /// Reads every session sidecar. Nil means the read was incomplete — over budget, too many entries,
    /// or one unreadable sidecar — and an incomplete read must yield no mapping instead of a guess.
    private static func harnessSessions(storage: URL, home: URL) -> [HarnessSession]? {
        var complete = true
        guard let entries = FileManager.default.enumerator(at: storage, includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles], errorHandler: { _, _ in complete = false; return false })
        else { return nil }
        let stop = ProcessInfo.processInfo.systemUptime + 0.25
        let decoder = JSONDecoder()
        var sessions: [HarnessSession] = []
        for (index, entry) in entries.enumerated() {
            guard index < 4096, ProcessInfo.processInfo.systemUptime < stop else { return nil }
            guard let url = entry as? URL else { return nil }
            let depth = entries.level
            if depth >= 2 && (depth != 2 || url.lastPathComponent != "sessions") {
                entries.skipDescendants()
            }
            guard depth == 3, url.deletingLastPathComponent().lastPathComponent == "sessions",
                url.pathExtension == "json" else { continue }
            guard let data = readMetadata(url, under: home),
                let sidecar = try? decoder.decode(HarnessSidecar.self, from: data),
                sidecar.version == 7, sidecar.record.identity.formatVersion == 4 else { return nil }
            let rows = sidecar.record.rows
            sessions.append(HarnessSession(
                title: rows.title?.val,
                cwd: localPath(rows.workingDirectory?.val ?? sidecar.record.identity.cwd)))
        }
        return complete ? sessions : nil
    }

    /// Maps each session title to one workspace key, or leaves it out when the answer is not unique.
    private static func harnessSessionMatches(
        sessions: [HarnessSession], candidates: [String: DesktopWorkspace], broad: Set<String>
    ) -> [String: String] {
        let stop = ProcessInfo.processInfo.systemUptime + 0.25
        var repos: [String: Set<String>] = [:]
        // One session with an unusable working directory makes its whole title unreliable.
        var unresolved: Set<String> = []
        // Hundreds of sessions share a handful of directories; resolving each one once keeps the
        // filesystem walk inside the budget.
        var cwds: [String: String?] = [:]
        func repo(for cwd: String) -> String? {
            if let cached = cwds[cwd] { return cached }
            let value = normalizedRepo(cwd, broad: broad)
            cwds[cwd] = value
            return value
        }
        for session in sessions {
            guard ProcessInfo.processInfo.systemUptime < stop else { return [:] }
            guard let title = session.title, !title.isEmpty else { continue }
            guard let cwd = session.cwd, let repo = repo(for: cwd) else {
                unresolved.insert(title)
                continue
            }
            repos[title, default: []].insert(repo)
        }
        var owners: [String: Set<String>] = [:]
        func workspaces(for repo: String) -> Set<String> {
            if let cached = owners[repo] { return cached }
            var exact: Set<String> = []
            var ancestors: Set<String> = []
            var longest = 0
            for (key, workspace) in candidates {
                if workspace.repo == repo {
                    exact.insert(key)
                    continue
                }
                guard repo.hasPrefix(workspace.repo + "/") else { continue }
                if workspace.repo.count > longest {
                    longest = workspace.repo.count
                    ancestors = [key]
                } else if workspace.repo.count == longest {
                    ancestors.insert(key)
                }
            }
            // An exact workspace wins; otherwise a session in a subdirectory belongs to the closest parent.
            let value = exact.isEmpty ? ancestors : exact
            owners[repo] = value
            return value
        }
        var matches: [String: String] = [:]
        for (title, values) in repos where !unresolved.contains(title) {
            guard ProcessInfo.processInfo.systemUptime < stop else { return [:] }
            var keys: Set<String> = []
            for repo in values {
                let found = workspaces(for: repo)
                guard found.count == 1, let key = found.first else {
                    keys.removeAll()
                    break
                }
                keys.insert(key)
            }
            guard keys.count == 1, let key = keys.first else { continue }
            matches[title] = key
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
