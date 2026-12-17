import Darwin
import Foundation
import SQLite3

struct DesktopWorkspace: Sendable {
    let repo: String
    let names: Set<String>
    var sessionTitles: Set<String> = []
}

enum DesktopWorkspaces {
    private static let metadataLimit = 256 * 1024
    private static let systemRoots: Set<String> = [
        "/", "/Applications", "/Library", "/Network", "/System", "/Users", "/Volumes",
        "/bin", "/cores", "/dev", "/etc", "/opt", "/private", "/sbin", "/tmp", "/usr", "/var",
        "/private/etc", "/private/tmp", "/private/var", "/private/var/folders", "/private/var/tmp",
    ]

    static func directRepo(document: String?, title: String, bundle: String? = nil) -> String? {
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

    // Reject a snapshot if Codex changed the database, WAL or display names during the copy.
    private static func codexStoreSignature(home: URL) -> String? {
        let state = home.resolvingSymlinksInPath().standardizedFileURL
            .appendingPathComponent(".codex/state_5.sqlite")
        // Do not include `-shm`: opening the database can update its shared
        // memory bookkeeping without changing the thread index itself.
        let paths = [state, URL(fileURLWithPath: state.path + "-wal"),
                     state.deletingLastPathComponent().appendingPathComponent("session_index.jsonl")]
        var values: [String] = []
        for path in paths {
            guard let resource = try? path.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey]),
                  resource.fileSize != nil || resource.contentModificationDate != nil else { continue }
            let modified = resource.contentModificationDate?.timeIntervalSinceReferenceDate ?? -.infinity
            values.append(path.path + "=" + String(resource.fileSize ?? -1) + "@" + String(format: "%.9f", modified))
        }
        return values.isEmpty ? nil : values.joined(separator: "|")
    }

    static func matchingRepo(title: String, candidates: [DesktopWorkspace], bundle: String) -> String? {
        if bundle == TargetPolicy.codex { return codexCardWorkspace(title: title, candidates: candidates) }
        guard bundle == TargetPolicy.deepSeekHarness else { return nil }
        let matches: [DesktopWorkspace]
        if isHarnessSessionWindow(title, bundle: bundle) {
            let session = String(title.dropLast(harnessTitleSuffix.count)).trimmed
            matches = candidates.filter { $0.sessionTitles.contains(session) }
        } else {
            let names = Set(([title] + titleParts(title)).map(normalizedName))
            matches = candidates.filter { !$0.names.isDisjoint(with: names) }
        }
        let repos = Set(matches.map(\.repo))
        return repos.count == 1 ? repos.first : nil
    }

    /// Card resolution may use the single owning directory for a repeated or clipped title.
    /// Retain punctuation here so a clipped “C++” cannot select an unrelated “C#” thread.
    static func codexCardWorkspace(title: String, candidates: [DesktopWorkspace]) -> String? {
        guard let session = sessionTitle(windowTitle: title, bundle: TargetPolicy.codex) else { return nil }
        func folded(_ value: String) -> String {
            value.precomposedStringWithCompatibilityMapping.lowercased().split(whereSeparator: \.isWhitespace).joined(separator: " ")
        }
        let hint = folded(session)
        let prefix = hint.replacingOccurrences(of: #"\.{3,}$"#, with: "", options: .regularExpression).trimmed
        guard !prefix.isEmpty else { return nil }
        let exact = candidates.filter { $0.sessionTitles.contains { folded($0) == hint } }
        let pool = exact.isEmpty && (prefix != hint || prefix.count >= 3)
            ? candidates.filter { $0.sessionTitles.contains { folded($0).hasPrefix(prefix) } } : exact
        let repos = Set(pool.map(\.repo))
        return repos.count == 1 ? repos.first : nil
    }

    private static let harnessTitleSuffix = " — DeepSeek Harness"

    private static func isHarnessSessionWindow(_ title: String, bundle: String?) -> Bool {
        bundle == TargetPolicy.deepSeekHarness && title.hasSuffix(harnessTitleSuffix)
    }

    /// App names that carry no session meaning on their own.
    private static let appNames: Set<String> = ["codex", "deepseek", "deepseek harness"]

    /// Extracts the pure session title from a window title, or nil when the title is only an app name.
    ///
    /// DeepSeek Harness titles read `<session> — DeepSeek Harness`; other apps often append their own
    /// name after an em dash or a hyphen. Plain app names are not sessions.
    static func sessionTitle(windowTitle: String, bundle: String) -> String? {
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
    static func sanitizedSessionTitle(_ value: String) -> String? {
        let controls = CharacterSet.controlCharacters
        let cleaned = String(String.UnicodeScalarView(value.unicodeScalars.filter { !controls.contains($0) }))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        return String(cleaned.prefix(sessionTitleLimit))
    }

    static let sessionTitleLimit = 180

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

    static func read(bundle: String, home: URL) -> [DesktopWorkspace] {
        let root = home.resolvingSymlinksInPath().standardizedFileURL
        if bundle == TargetPolicy.codex { return codex(root) }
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
    /// repository — but broad directories are refused so a card never names `/private/tmp` or `~`.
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

    // SQLite can create -shm even for a read-only connection. Keep both WAL recovery and
    // temporary files away from Codex, and reject a snapshot taken across a checkpoint.
    private static func codex(_ home: URL) -> [DesktopWorkspace] {
        let state = home.appendingPathComponent(".codex/state_5.sqlite")
        let files = FileManager.default
        let directory = files.temporaryDirectory.appendingPathComponent("prompt-tab-index-" + UUID().uuidString)
        let copy = directory.appendingPathComponent("state.sqlite")
        let signature = codexStoreSignature(home: home)
        guard signature != nil, !files.fileExists(atPath: state.path + "-journal") else { return [] }
        do {
            try files.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        } catch { return [] }
        defer { try? files.removeItem(at: directory) }
        for suffix in ["", "-wal"] {
            let source = URL(fileURLWithPath: state.path + suffix)
            if !suffix.isEmpty && !files.fileExists(atPath: source.path) { continue }
            guard let data = readMetadata(source, under: home, limit: 128 * 1024 * 1024) else { return [] }
            do { try data.write(to: URL(fileURLWithPath: copy.path + suffix), options: .withoutOverwriting) }
            catch { return [] }
        }
        let renames = codexNames(home)
        guard signature == codexStoreSignature(home: home), !files.fileExists(atPath: state.path + "-journal") else { return [] }
        var database: OpaquePointer?
        let opened = sqlite3_open_v2(copy.path, &database, SQLITE_OPEN_READONLY, nil)
        defer { sqlite3_close(database) }
        guard opened == SQLITE_OK, let database else { return [] }
        sqlite3_busy_timeout(database, 50)
        sqlite3_exec(database, "PRAGMA trusted_schema=OFF; PRAGMA query_only=ON", nil, nil, nil)
        let columns = codexThreadColumns(database)
        guard ["id", "cwd", "archived", "source"].allSatisfy(columns.contains) else { return [] }
        let parent = columns.contains("attached_thread_parent_id") ? " AND attached_thread_parent_id IS NULL" : ""
        let fields = ["name", "title"].map { columns.contains($0) ? $0 : "NULL" }.joined(separator: ", ")
        let sql = """
            SELECT cwd, id, \(fields) FROM threads
            WHERE archived = 0 AND lower(trim(source)) <> 'exec' AND instr(lower(source), 'subagent') = 0\(parent)
            LIMIT 4097
            """
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(database, sql, -1, &statement, nil) == SQLITE_OK else { return [] }
        defer { sqlite3_finalize(statement) }

        let broad = broadPaths(home: home)
        var repos: [String: String?] = [:]
        var workspaces: [String: DesktopWorkspace] = [:]
        var count = 0
        while true {
            let step = sqlite3_step(statement)
            if step == SQLITE_DONE { return Array(workspaces.values) }
            guard step == SQLITE_ROW, count < 4096 else { return [] }
            count += 1
            guard let path = columnText(statement, 0) else { continue }
            if repos[path] == nil { repos[path] = .some(normalizedRepo(path, broad: broad)) }
            guard let repo = repos[path] ?? nil else { continue }
            let renamed = columnText(statement, 1).flatMap { renames[$0.lowercased()] }
            let titles = [renamed, columnText(statement, 2), columnText(statement, 3)]
                .compactMap { $0?.trimmed }.filter { !$0.isEmpty }
            if !titles.isEmpty {
                workspaces[repo, default: workspace(repo: repo, path: path)].sessionTitles.formUnion(titles)
            }
        }
    }

    private static func codexNames(_ home: URL) -> [String: String] {
        let index = home.appendingPathComponent(".codex/session_index.jsonl")
        guard let data = readMetadata(index, under: home, limit: 16 * 1024 * 1024) else { return [:] }
        var latest: [String: (time: Double, name: String)] = [:]
        let iso = ISO8601DateFormatter()
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        for line in data.split(separator: 10) {
            guard let row = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any],
                  let id = (row["id"] as? String)?.lowercased(), !id.isEmpty,
                  let name = (row["thread_name"] as? String)?.trimmed, !name.isEmpty else { continue }
            let stamp = row["updated_at"] as? String ?? ""
            let time = (row["updated_at"] as? Double)
                ?? (fractional.date(from: stamp) ?? iso.date(from: stamp))?.timeIntervalSince1970 ?? 0
            if time >= (latest[id]?.time ?? -.infinity) { latest[id] = (time, name) }
        }
        return latest.mapValues(\.name)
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
        let global = metadata["global"] as? [String: Any]
        let archived = Set((global?["archivedSessionIds"] as? [String] ?? []).map { $0.lowercased() })
        guard let sessions = harnessSessions(storage: storage, home: home, archived: archived) else {
            return Array(candidates.values)
        }
        for (title, key) in harnessSessionMatches(sessions: sessions, candidates: candidates, broad: broad) {
            candidates[key]?.sessionTitles.insert(title)
        }
        return Array(candidates.values)
    }

    private struct HarnessSession {
        let title: String?
        let cwd: String?
    }

    /// A truncated directory walk cannot prove uniqueness. A single obsolete or broken record,
    /// however, should not hide all the other conversations.
    private static func harnessSessions(storage: URL, home: URL, archived: Set<String>) -> [HarnessSession]? {
        var complete = true
        guard let entries = FileManager.default.enumerator(at: storage, includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles], errorHandler: { _, _ in complete = false; return false })
        else { return nil }
        let stop = ProcessInfo.processInfo.systemUptime + 0.6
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
                url.pathExtension == "json", !archived.contains(url.deletingPathExtension().lastPathComponent.lowercased())
            else { continue }
            guard let data = readMetadata(url, under: home),
                let sidecar = try? decoder.decode(HarnessSidecar.self, from: data),
                sidecar.version == 7, sidecar.record.identity.formatVersion == 4 else { continue }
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
        let stop = ProcessInfo.processInfo.systemUptime + 0.6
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

    private static func readMetadata(_ url: URL, under home: URL, limit: Int = metadataLimit) -> Data? {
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
              info.st_size >= 0, info.st_size <= limit else { return nil }
        if info.st_size == 0 { return Data() }
        guard let data = try? file.read(upToCount: Int(info.st_size) + 1), data.count == info.st_size else { return nil }
        return data
    }
}
