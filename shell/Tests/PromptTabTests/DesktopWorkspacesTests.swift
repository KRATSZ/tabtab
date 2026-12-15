import ApplicationServices
import Foundation
import SQLite3
import XCTest

@testable import PromptTab

final class DesktopWorkspacesTests: XCTestCase {
    private var home: URL!

    override func setUpWithError() throws {
        home = FileManager.default.temporaryDirectory.appendingPathComponent("prompttab-workspaces-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: home)
    }

    private func repo(_ path: String) throws -> URL {
        let location = home.appendingPathComponent(path, isDirectory: true)
        try FileManager.default.createDirectory(at: location.appendingPathComponent(".git"), withIntermediateDirectories: true)
        return location.resolvingSymlinksInPath().standardizedFileURL
    }

    private func put(_ path: String, _ value: Any) throws {
        let url = home.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONSerialization.data(withJSONObject: value).write(to: url)
    }

    private func withNamedCodexThreads(_ test: (OpaquePointer?) throws -> Void) throws {
        let state = home.appendingPathComponent(".codex/state_5.sqlite")
        try FileManager.default.createDirectory(at: state.deletingLastPathComponent(), withIntermediateDirectories: true)
        var writer: OpaquePointer?
        defer { sqlite3_close(writer) }
        XCTAssertEqual(sqlite3_open(state.path, &writer), SQLITE_OK)
        execute(writer, """
            CREATE TABLE threads (name TEXT, cwd TEXT, archived INTEGER DEFAULT 0, source TEXT DEFAULT 'vscode',
                                  updated_at INTEGER, attached_thread_parent_id TEXT);
            """)
        try test(writer)
    }

    private func execute(_ writer: OpaquePointer?, _ sql: String, line: UInt = #line) {
        XCTAssertEqual(sqlite3_exec(writer, sql, nil, nil, nil), SQLITE_OK, line: line)
    }

    func testCodexReadsTheLatestInteractiveThreadFromWALForGitAndPlainDirectories() throws {
        let project = try repo("projects/Fixture One")
        let nested = project.appendingPathComponent("src")
        try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: true)
        let other = try repo("projects/other")
        let plain = home.appendingPathComponent("projects/Plain Folder", isDirectory: true)
        try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)
        let state = home.appendingPathComponent(".codex/state_5.sqlite")
        try FileManager.default.createDirectory(at: state.deletingLastPathComponent(), withIntermediateDirectories: true)
        var writer: OpaquePointer?
        XCTAssertEqual(sqlite3_open(state.path, &writer), SQLITE_OK)
        defer { sqlite3_close(writer) }
        func execute(_ sql: String, line: UInt = #line) {
            XCTAssertEqual(sqlite3_exec(writer, sql, nil, nil, nil), SQLITE_OK, line: line)
        }
        execute("""
            PRAGMA journal_mode=WAL;
            PRAGMA wal_autocheckpoint=0;
            CREATE TABLE threads (id TEXT, cwd TEXT, archived INTEGER, source TEXT, updated_at INTEGER, recency_at_ms INTEGER);
            INSERT INTO threads VALUES ('current', '\(nested.path)', 0, 'vscode', 50, 200000);
            INSERT INTO threads VALUES ('older', '\(other.path)', 0, 'vscode', 900, 100000);
            INSERT INTO threads VALUES ('archive', '\(other.path)', 1, 'vscode', 850, 400000);
            INSERT INTO threads VALUES ('script', '\(other.path)', 0, 'exec', 800, 300000);
            """)
        XCTAssertEqual(DesktopWorkspaces.read(bundle: TargetPolicy.codex, home: home).map(\.repo), [project.path])
        execute("INSERT INTO threads VALUES ('plain', '\(plain.path)/../Plain Folder/.', 0, 'vscode', 1000, 500000)")
        let plainWorkspaces = DesktopWorkspaces.read(bundle: TargetPolicy.codex, home: home)
        XCTAssertEqual(plainWorkspaces.map(\.repo), [plain.resolvingSymlinksInPath().standardizedFileURL.path])
        XCTAssertEqual(plainWorkspaces.first?.names, ["plain folder"])

        let homeAlias = home.appendingPathComponent("home-alias")
        try FileManager.default.createSymbolicLink(at: homeAlias, withDestinationURL: home)
        let file = home.appendingPathComponent("not-a-directory")
        try Data().write(to: file)
        execute("INSERT INTO threads VALUES ('invalid', '/', 0, 'vscode', 1100, 600000)")
        for path in [home.path, homeAlias.path, "/", "/tmp/.", "/var", "/private/var",
                     FileManager.default.temporaryDirectory.path, file.path, plain.path + "/missing"] {
            execute("UPDATE threads SET cwd = '\(path)' WHERE id = 'invalid'")
            XCTAssertTrue(DesktopWorkspaces.read(bundle: TargetPolicy.codex, home: home).isEmpty, path)
        }
    }

    @MainActor
    func testCodexResolvesSessionTitlesToDifferentRepositories() throws {
        let first = try repo("projects/Alpha")
        let second = home.appendingPathComponent("projects/Beta")
        try FileManager.default.createDirectory(at: second, withIntermediateDirectories: true)
        let secondPath = second.resolvingSymlinksInPath().standardizedFileURL.path
        let configured = try repo("configured/Publish Report")
        let configuredOnly = try repo("configured/Settings Project")
        var config = ShellConfig()
        config.repositories = [configured.path, configuredOnly.path]
        let detector = ActiveTargetDetector(config: config, workspaceHome: home)
        let bundle = TargetPolicy.codex
        try withNamedCodexThreads { writer in
            execute(writer, """
                INSERT INTO threads (name, cwd, updated_at) VALUES
                    ('  Publish Report  ', '\(first.path)', 1),
                    ('Review HUD', '\(secondPath)/.', 2),
                    ('Shared Title', '\(first.path)', 3),
                    ('Shared Title', '\(secondPath)', 4),
                    ('', '\(secondPath)', 5),
                    (NULL, '\(secondPath)', 6);
                """)
            let workspaces = DesktopWorkspaces.read(bundle: "com.openai.chat", home: home)
            XCTAssertEqual(workspaces.count, 6)
            XCTAssertEqual(workspaces.filter { $0.sessionTitles.isEmpty }.count, 2)
            XCTAssertEqual(workspaces.last?.sessionTitles, ["Publish Report"])
            XCTAssertEqual(workspaces.last?.names, ["alpha"])
            XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "Publish Report", candidates: workspaces,
                                                          bundle: "com.openai.chat"), first.path)
            XCTAssertNil(DesktopWorkspaces.matchingRepo(title: "Shared Title", candidates: workspaces, bundle: bundle))
            XCTAssertNil(DesktopWorkspaces.matchingRepo(title: "Shared-Title", candidates: workspaces, bundle: bundle))
            XCTAssertNil(DesktopWorkspaces.matchingRepo(title: "Review", candidates: workspaces, bundle: bundle))
            XCTAssertNil(DesktopWorkspaces.matchingRepo(title: "Beta", candidates: workspaces, bundle: bundle))
            XCTAssertNil(DesktopWorkspaces.matchingRepo(title: "Codex", candidates: workspaces, bundle: bundle))
            let result = detector.desktopRepo(document: nil, title: "publish report — Codex", bundle: bundle)
            XCTAssertEqual(result?.repo, first.path)
            XCTAssertEqual(result?.repositorySource, .window)
            XCTAssertEqual(detector.desktopRepo(document: nil, title: "Review HUD - Codex", bundle: bundle)?.repo,
                           secondPath)
            XCTAssertEqual(detector.desktopRepo(document: nil, title: "Review— ＨＵＤ! - Codex", bundle: bundle)?.repo,
                           secondPath)
            XCTAssertNil(detector.desktopRepo(document: nil, title: "Settings Project — Codex", bundle: bundle))
            let explicit = detector.desktopRepo(document: configuredOnly.absoluteString,
                                                title: "Settings Project — Codex", bundle: bundle)
            XCTAssertEqual(explicit?.repo, configuredOnly.path)
            XCTAssertEqual(explicit?.repositorySource, .sessionUnlocated)
            XCTAssertEqual(detector.desktopRepo(document: configured.path, title: configured.path, bundle: bundle)?.repo,
                           configured.path)
        }
    }

    func testCodexResolvesMultipleSessionsInTheSameRepository() throws {
        let project = try repo("projects/shared")
        try withNamedCodexThreads { writer in
            execute(writer, """
                INSERT INTO threads (name, cwd, updated_at) VALUES
                    ('Fix parser', '\(project.path)', 1), (' Fix parser ', '\(project.path)', 2),
                    ('Fix parser tests', '\(project.path)', 3);
                """)
            let bundle = TargetPolicy.codex
            let workspaces = DesktopWorkspaces.read(bundle: bundle, home: home)
            XCTAssertEqual(workspaces.map(\.sessionTitles), [["Fix parser tests"], ["Fix parser"]])
            XCTAssertEqual(workspaces.map(\.names), [["shared"], ["shared"]])
            XCTAssertNil(DesktopWorkspaces.matchingRepo(title: "Fix parser", candidates: workspaces, bundle: bundle))
            XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "Fix parser tests", candidates: workspaces, bundle: bundle),
                           project.path)
            XCTAssertNil(DesktopWorkspaces.matchingRepo(title: "Fix-parser", candidates: workspaces, bundle: bundle))
        }
    }

    @MainActor
    func testCodexUnknownSessionFailsClosedInsteadOfUsingLatestWorkspace() throws {
        let older = try repo("projects/older")
        let latest = try repo("projects/latest")
        try withNamedCodexThreads { writer in
            execute(writer, """
                INSERT INTO threads (name, cwd, updated_at) VALUES
                    ('Earlier thread', '\(older.path)', 1), ('Latest thread', '\(latest.path)', 2),
                    ('Unsafe thread', '/', 3);
                """)
            let detector = ActiveTargetDetector(config: ShellConfig(), workspaceHome: home)
            let result = detector.desktopRepo(document: nil, title: "Unknown session", bundle: TargetPolicy.codex)
            XCTAssertNil(result)
        }
    }

    func testCodexHUDProjectLabelDoesNotRepeatRepositoryName() {
        let app = AXUIElementCreateApplication(getpid())
        func target(_ title: String, source: RepositorySource = .window) -> ActiveTarget {
            ActiveTarget(pid: getpid(), window: app, focus: nil, repo: "/fixture/project", frame: .zero,
                         acceptsPaste: false, secureInput: false, terminalSession: nil, repositorySource: source,
                         appBundle: TargetPolicy.codex, sessionTitle: title)
        }
        XCTAssertEqual(target("Project").projectLabel(AppText(language: "en")), "project")
        XCTAssertEqual(target("Review").projectLabel(AppText(language: "en")), "Review · project")
        let unresolved = target("Review", source: .sessionUnlocated)
        XCTAssertTrue(unresolved.contextSessionKey?.hasPrefix(TargetPolicy.codex + "|unresolved-") == true)
        XCTAssertNil(AdvisorSession.forTarget(unresolved)?.identity)
        XCTAssertTrue(SessionSwitch.isSwitch(from: unresolved, to: target("Review")))
        XCTAssertEqual(unresolved.projectLabel(AppText(language: "en")), "Session not identified · project")
        XCTAssertEqual(unresolved.projectLabel(AppText(language: "zh-Hans")), "未定位到会话 · project")
        XCTAssertEqual(unresolved.projectLabel(AppText(language: "zh-Hant")), "未定位到工作階段 · project")
    }

    @MainActor
    func testCodexTitleChangeRefreshesCacheWithoutWaitingForBackgroundPoll() throws {
        let first = try repo("projects/first")
        let second = try repo("projects/second")
        var time: TimeInterval = 10
        let bundle = TargetPolicy.codex
        let detector = ActiveTargetDetector(workspaceHome: home, workspaceClock: { time })
        try withNamedCodexThreads { writer in
            execute(writer, "INSERT INTO threads (name, cwd, updated_at) VALUES ('Original', '\(first.path)', 1)")
            XCTAssertEqual(detector.desktopRepo(document: nil, title: "Original", bundle: bundle)?.repo, first.path)
            execute(writer, "INSERT INTO threads (name, cwd, updated_at) VALUES ('New session', '\(second.path)', 2)")
            time += 0.5
            let refreshedImmediately = detector.desktopRepo(document: nil, title: "New session", bundle: bundle)
            XCTAssertEqual(refreshedImmediately?.repo, second.path)
            XCTAssertEqual(refreshedImmediately?.repositorySource, .window)
            time += 0.5
            let refreshed = detector.desktopRepo(document: nil, title: "New session", bundle: bundle)
            XCTAssertEqual(refreshed?.repo, second.path)
            XCTAssertEqual(refreshed?.repositorySource, .window)
            execute(writer, "UPDATE threads SET cwd = '\(first.path)' WHERE name = 'New session'")
            time += 1
            // The SQLite/WAL signature invalidates a cached match even with an unchanged window title.
            XCTAssertEqual(detector.desktopRepo(document: nil, title: "New session", bundle: bundle)?.repo, first.path)
        }
    }

    @MainActor
    func testCodexSameTitleRefreshesWhenTheSessionIndexMovesToAnotherProject() throws {
        let first = try repo("projects/first")
        let second = try repo("projects/second")
        let bundle = TargetPolicy.codex
        let detector = ActiveTargetDetector(workspaceHome: home, workspaceClock: { 10 })
        try withNamedCodexThreads { writer in
            execute(writer, "INSERT INTO threads (name, cwd, updated_at) VALUES ('Review', '\(first.path)', 1)")
            XCTAssertEqual(detector.desktopRepo(document: nil, title: "Review", bundle: bundle)?.repo, first.path)
            execute(writer, "UPDATE threads SET cwd = '\(second.path)', updated_at = 2 WHERE name = 'Review'")
            XCTAssertEqual(detector.desktopRepo(document: nil, title: "Review", bundle: bundle)?.repo, second.path)
        }
    }

    func testDirectRepoAcceptsAnExplicitPlainDirectoryWithoutGit() throws {
        let plain = home.appendingPathComponent("projects/plain", isDirectory: true)
        try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)
        XCTAssertEqual(
            DesktopWorkspaces.directRepo(document: plain.absoluteString, title: "Codex", bundle: TargetPolicy.codex),
            plain.resolvingSymlinksInPath().standardizedFileURL.path)
    }

    @MainActor
    func testCodexConfiguredFolderCannotOverrideAmbiguousSessionTitle() throws {
        let first = try repo("projects/first")
        let second = try repo("projects/second")
        let configured = home.appendingPathComponent("configured/Shared Title", isDirectory: true)
        try FileManager.default.createDirectory(at: second, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: configured, withIntermediateDirectories: true)
        var config = ShellConfig()
        config.repositories = [configured.path]
        let detector = ActiveTargetDetector(config: config, workspaceHome: home, workspaceClock: { 10 })
        try withNamedCodexThreads { writer in
            execute(writer, """
                INSERT INTO threads (name, cwd, updated_at) VALUES
                    ('Shared Title', '\(first.path)', 3), ('Shared Title', '\(second.path)', 4);
                """)
            XCTAssertNil(detector.desktopRepo(document: nil, title: "Shared Title — Codex", bundle: TargetPolicy.codex))
            XCTAssertEqual(detector.desktopRepo(document: configured.absoluteString,
                                                title: "Shared Title — Codex", bundle: TargetPolicy.codex)?.repo,
                           configured.path)
        }
    }

    @MainActor
    func testCodexDuplicateSessionTitleInOneProjectFailsClosed() throws {
        let first = try repo("projects/first")
        let detector = ActiveTargetDetector(workspaceHome: home, workspaceClock: { 10 })
        try withNamedCodexThreads { writer in
            execute(writer, """
                INSERT INTO threads (name, cwd, updated_at) VALUES
                    ('Repeated title', '\(first.path)', 3), ('Repeated title', '\(first.path)', 4);
                """)
            XCTAssertNil(detector.desktopRepo(document: nil, title: "Repeated title — Codex", bundle: TargetPolicy.codex))
        }
    }

    func testCodexIgnoresArchivedSubagentExecAndAttachedThreads() throws {
        let project = try repo("projects/interactive")
        let other = try repo("projects/filtered")
        try withNamedCodexThreads { writer in
            execute(writer, """
                INSERT INTO threads VALUES
                    ('Interactive', '\(project.path)', 0, 'vscode', 1, NULL),
                    ('Archived', '\(other.path)', 1, 'vscode', 2, NULL),
                    ('Subagent', '\(other.path)', 0, 'subagent', 3, NULL),
                    ('Worker', '\(other.path)', 0, '{"subagent":"worker"}', 4, NULL),
                    ('Script', '\(other.path)', 0, 'exec', 5, NULL),
                    ('Attached', '\(other.path)', 0, 'vscode', 6, 'parent');
                """)
            let bundle = TargetPolicy.codex
            let workspaces = DesktopWorkspaces.read(bundle: bundle, home: home)
            XCTAssertEqual(workspaces.map(\.repo), [project.path])
            for title in ["Archived", "Subagent", "Worker", "Script", "Attached"] {
                XCTAssertNil(DesktopWorkspaces.matchingRepo(title: title, candidates: workspaces, bundle: bundle))
            }
        }
    }

    func testDevinResolvesFolderURIsGeneratedWorkspacesAndRecentWindows() throws {
        let first = try repo("projects/Fixture One")
        let second = try repo("projects/fixture-two")
        let third = try repo("projects/fixture-three")
        let base = "Library/Application Support/Devin"
        let generated = "\(base)/Workspaces/fixture/workspace.json"
        try put("\(base)/User/workspaceStorage/one/workspace.json", ["folder": first.absoluteString])
        try put("\(base)/User/workspaceStorage/two/workspace.json", [
            "workspace": home.appendingPathComponent(generated).absoluteString,
        ])
        try put(generated, ["folders": [["path": second.path, "name": "Fixture Alias"]]])
        try put("\(base)/User/globalStorage/storage.json", [
            "windowsState": ["openedWindows": [["folderUri": third.absoluteString]]],
        ])
        let candidates = DesktopWorkspaces.read(bundle: TargetPolicy.devin, home: home)
        XCTAssertEqual(DesktopWorkspaces.directRepo(document: first.absoluteString, title: "Devin"), first.path)
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "source.swift — Fixture One - Devin", candidates: candidates), first.path)
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "Fixture Alias — Devin", candidates: candidates), second.path)
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "fixture-three — Devin", candidates: candidates), third.path)
    }

    func testHarnessUsesWorkspaceMetadataAndConfiguredRepositoryNames() throws {
        let project = try repo("projects/fixture")
        let configured = try repo("different/configured")
        let collision = try repo("different/fixture")
        try put(".dsh/storages/workspace.json", ["tables": ["workspaces": [
            "fixture-id": ["path": project.path, "title": "Team Workspace"],
        ]]])
        let metadata = DesktopWorkspaces.read(bundle: TargetPolicy.deepSeekHarness, home: home)
        let config = DesktopWorkspaces.configured([configured.path, collision.path])
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "DeepSeek Harness — Team Workspace", candidates: metadata + config), project.path)
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "configured - DeepSeek Harness", candidates: metadata + config), configured.path)
        XCTAssertNil(DesktopWorkspaces.matchingRepo(title: "fixture - DeepSeek Harness", candidates: metadata + config))
        XCTAssertNil(DesktopWorkspaces.matchingRepo(title: "DeepSeek Harness", candidates: metadata + config))
    }

    private func putHarnessSidecar(_ id: String, title: String, initial: URL, current: URL? = nil,
                                   bucket: String = "fixture-store") throws {
        var rows: [String: Any] = ["title": ["val": title]]
        if let current { rows["workingDirectory"] = ["val": current.path] }
        try put(".dsh/storages/\(bucket)/sessions/\(id).json", [
            "version": 7,
            "record": ["identity": ["formatVersion": 4, "cwd": initial.path], "rows": rows],
        ])
    }

    func testHarnessResolvesTheWholeSessionTitleThroughWorkspaceMembership() throws {
        let project = try repo("projects/fixture")
        let bundle = TargetPolicy.deepSeekHarness
        let sessionTitle = "Review — fixture - release"
        let title = sessionTitle + " — DeepSeek Harness"
        try put(".dsh/storages/workspace.json", ["tables": ["workspaces": [
            "fixture-id": ["path": project.path, "title": "Team Workspace", "sessionIds": ["session-fixture"]],
        ]]])
        try putHarnessSidecar("session-fixture", title: sessionTitle, initial: project)
        // Chromium's JSON can contain an unpaired surrogate in an unused row.
        let unrelated = #"{"version":7,"record":{"identity":{"formatVersion":4,"cwd":"/fixture"},"rows":{"title":{"val":{}},"turnOutline":{"val":"\ud800"}}}}"#
        try Data(unrelated.utf8).write(to: home.appendingPathComponent(".dsh/storages/fixture-store/sessions/session-unlisted.json"))
        let candidates = DesktopWorkspaces.read(bundle: bundle, home: home)
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: title, candidates: candidates, bundle: bundle), project.path)
        XCTAssertNil(DesktopWorkspaces.matchingRepo(
            title: "fixture — DeepSeek Harness", candidates: candidates, bundle: bundle))
        let pathTitle = project.path + " — DeepSeek Harness"
        XCTAssertNil(DesktopWorkspaces.directRepo(document: nil, title: pathTitle, bundle: bundle))
        XCTAssertEqual(DesktopWorkspaces.directRepo(document: project.absoluteString, title: pathTitle, bundle: bundle), project.path)
    }

    func testHarnessSessionTitleIsSilentForConflictingWorkingDirectories() throws {
        let project = try repo("projects/fixture")
        let other = try repo("projects/other")
        let bundle = TargetPolicy.deepSeekHarness
        let title = "Fixture Session"
        let metadataPath = ".dsh/storages/workspace.json"
        let workspaces: [String: [String: Any]] = [
            "project": ["path": project.path, "sessionIds": ["session-fixture"]],
            "other": ["path": other.path, "sessionIds": ["session-other"]],
        ]
        func match() -> String? {
            DesktopWorkspaces.matchingRepo(title: title + " — DeepSeek Harness",
                candidates: DesktopWorkspaces.read(bundle: bundle, home: home), bundle: bundle)
        }
        try put(metadataPath, ["tables": ["workspaces": workspaces]])
        try putHarnessSidecar("session-fixture", title: title, initial: project)
        XCTAssertEqual(match(), project.path)
        // A second session with the same title in another workspace makes the window ambiguous.
        try putHarnessSidecar("session-other", title: title, initial: other)
        XCTAssertNil(match())
        try putHarnessSidecar("session-other", title: "Other title", initial: other)
        XCTAssertEqual(match(), project.path)
        // The working directory moved outside every workspace, so nothing can be claimed.
        try putHarnessSidecar("session-fixture", title: title, initial: project, current: home)
        XCTAssertNil(match())
    }

    private func plainDirectory(_ path: String) throws -> URL {
        let location = home.appendingPathComponent(path, isDirectory: true)
        try FileManager.default.createDirectory(at: location, withIntermediateDirectories: true)
        return location.resolvingSymlinksInPath().standardizedFileURL
    }

    private func putHarnessWorkspaces(_ records: [String: [String: Any]]) throws {
        try put(".dsh/storages/workspace.json", ["tables": ["workspaces": records]])
    }

    private func harnessRepos(_ workspaces: [DesktopWorkspace], _ titles: [String]) -> [String?] {
        titles.map {
            DesktopWorkspaces.matchingRepo(
                title: $0 + " — DeepSeek Harness", candidates: workspaces, bundle: TargetPolicy.deepSeekHarness)
        }
    }

    func testHarnessMapsSessionTitlesToDirectoriesWithoutGit() throws {
        let personal = try plainDirectory("projects/个人材料")
        let agent = try plainDirectory("projects/agentdecision")
        // `sessionIds` ownership is deliberately wrong — the working directory is the dependable link.
        try putHarnessWorkspaces([
            "personal": ["path": personal.path, "title": "Personal", "sessionIds": ["session-elsewhere"]],
            "agent": ["path": agent.path, "title": "Agent Decision"],
        ])
        try putHarnessSidecar("session-resume", title: "改简历", initial: personal)
        try putHarnessSidecar("session-gromacs", title: "Gromacs 加速", initial: agent)
        let workspaces = DesktopWorkspaces.read(bundle: TargetPolicy.deepSeekHarness, home: home)
        XCTAssertEqual(workspaces.count, 2)
        XCTAssertEqual(harnessRepos(workspaces, ["改简历", "Gromacs 加速"]), [personal.path, agent.path])
    }

    func testHarnessKeepsTwoTitlesInOneWorkspaceOnTheSameRepository() throws {
        let project = try plainDirectory("projects/实验室自动化")
        try putHarnessWorkspaces(["only": ["path": project.path, "title": "Lab"]])
        try putHarnessSidecar("session-one", title: "第一个会话", initial: project)
        try putHarnessSidecar("session-two", title: "第二个会话", initial: project)
        let workspaces = DesktopWorkspaces.read(bundle: TargetPolicy.deepSeekHarness, home: home)
        XCTAssertEqual(workspaces.map(\.repo), [project.path])
        XCTAssertEqual(workspaces.first?.sessionTitles, ["第一个会话", "第二个会话"])
        XCTAssertEqual(harnessRepos(workspaces, ["第一个会话", "第二个会话"]), [project.path, project.path])
    }

    func testHarnessMatchesSessionsMissingFromSessionIdsThroughNestedDirectories() throws {
        let project = try plainDirectory("projects/agentdecision")
        let nested = try plainDirectory("projects/agentdecision/.agent-runs/pilot/project")
        try putHarnessWorkspaces(["only": ["path": project.path, "title": "Agent"]])
        try putHarnessSidecar("session-nested", title: "读取工作区状态文件", initial: nested)
        let workspaces = DesktopWorkspaces.read(bundle: TargetPolicy.deepSeekHarness, home: home)
        XCTAssertEqual(harnessRepos(workspaces, ["读取工作区状态文件"]), [project.path])
    }

    func testHarnessDoesNotGuessTitlesWithoutSidecars() throws {
        let project = try plainDirectory("projects/plain")
        try putHarnessWorkspaces(["only": ["path": project.path, "title": "Plain"]])
        try put(".dsh/storages/fixture-store/sessions/session-untitled.json", [
            "version": 7,
            "record": [
                "identity": ["formatVersion": 4, "cwd": project.path],
                "rows": ["workingDirectory": ["val": project.path]],
            ],
        ])
        try put(".dsh/storages/fixture-store/sessions/session-broken.json", [
            "version": 7,
            "record": [
                "identity": ["formatVersion": 4, "cwd": project.path],
                "rows": ["title": ["val": 42], "workingDirectory": ["val": project.path]],
            ],
        ])
        let workspaces = DesktopWorkspaces.read(bundle: TargetPolicy.deepSeekHarness, home: home)
        XCTAssertEqual(workspaces.count, 1)
        XCTAssertEqual(workspaces.first?.sessionTitles, [])
        XCTAssertEqual(harnessRepos(workspaces, ["Unknown session", "Plain"]), [nil, nil])
    }

    func testHarnessRejectsBroadWorkingDirectories() throws {
        let project = try plainDirectory("projects/real")
        let temp = URL(fileURLWithPath: "/private/tmp")
        try putHarnessWorkspaces([
            "real": ["path": project.path],
            "home": ["path": home.resolvingSymlinksInPath().standardizedFileURL.path],
            "temp": ["path": temp.path],
        ])
        try putHarnessSidecar("session-real", title: "真实会话", initial: project)
        try putHarnessSidecar("session-home", title: "Home session", initial: home)
        try putHarnessSidecar("session-temp", title: "Temp session", initial: temp)
        let workspaces = DesktopWorkspaces.read(bundle: TargetPolicy.deepSeekHarness, home: home)
        XCTAssertEqual(workspaces.map(\.repo), [project.path])
        XCTAssertEqual(harnessRepos(workspaces, ["Home session", "Temp session", "真实会话"]),
                       [nil, nil, project.path])
    }

    func testHarnessTreatsOneTitleInTwoWorkspacesAsAmbiguous() throws {
        let first = try plainDirectory("projects/one")
        let second = try plainDirectory("projects/two")
        try putHarnessWorkspaces(["one": ["path": first.path], "two": ["path": second.path]])
        try putHarnessSidecar("session-a", title: "同名标题", initial: first)
        try putHarnessSidecar("session-b", title: "同名标题", initial: second)
        var workspaces = DesktopWorkspaces.read(bundle: TargetPolicy.deepSeekHarness, home: home)
        let ambiguous = harnessRepos(workspaces, ["同名标题"])
        XCTAssertNil(ambiguous[0])
        // Two sessions of one title inside the same workspace are still unambiguous.
        try putHarnessSidecar("session-b", title: "同名标题", initial: first)
        workspaces = DesktopWorkspaces.read(bundle: TargetPolicy.deepSeekHarness, home: home)
        XCTAssertEqual(harnessRepos(workspaces, ["同名标题"]), [first.path])
    }
}
