import ApplicationServices
import Foundation
import SQLite3
#if !SELF_CHECK
import XCTest
#endif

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
                                  updated_at INTEGER, attached_thread_parent_id TEXT, id TEXT DEFAULT 'fixture');
            """)
        try test(writer)
    }

    private func execute(_ writer: OpaquePointer?, _ sql: String, line: UInt = #line) {
        XCTAssertEqual(sqlite3_exec(writer, sql, nil, nil, nil), SQLITE_OK, line: line)
    }

    func testDirectRepoAcceptsAnExplicitPlainDirectoryWithoutGit() throws {
        let plain = home.appendingPathComponent("projects/plain", isDirectory: true)
        try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)
        XCTAssertEqual(
            DesktopWorkspaces.directRepo(document: plain.absoluteString, title: "Codex", bundle: TargetPolicy.codex),
            plain.resolvingSymlinksInPath().standardizedFileURL.path)
    }

    func testCodexUsesNamesInsideOneWorkspaceButNeverGuessesBetweenProjects() throws {
        let first = try repo("projects/first")
        let second = try plainDirectory("projects/second")
        let bundle = TargetPolicy.codex
        try withNamedCodexThreads { writer in
            execute(writer, """
                INSERT INTO threads (name, cwd) VALUES
                ('Repeated title', '\(first.path)'), ('Repeated title', '\(first.path)'),
                ('C++ demo', '\(first.path)'), ('C# demo', '\(second.path)');
                """)
            func match(_ title: String) -> String? {
                ActiveTargetDetector.cardRepo(document: nil, title: title, bundle: bundle) {
                    DesktopWorkspaces.read(bundle: bundle, home: home)
                }
            }
            XCTAssertEqual(match("Repeated title — Codex"), first.path)
            XCTAssertEqual(match("C++ demo"), first.path)
            XCTAssertEqual(match("C# demo"), second.path)
            XCTAssertNil(match("Unknown"))
            XCTAssertNil(match("Codex"))
            execute(writer, "INSERT INTO threads (name, cwd) VALUES ('Repeated title', '\(second.path)')")
            XCTAssertNil(match("Repeated title — Codex"))
        }
    }

    func testCodexIgnoresArchivedSubagentExecAndAttachedThreads() throws {
        let project = try repo("projects/interactive")
        let other = try repo("projects/filtered")
        try withNamedCodexThreads { writer in
            execute(writer, """
                INSERT INTO threads (name,cwd,archived,source,updated_at,attached_thread_parent_id) VALUES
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

    func testHarnessSkipsArchivedSessionsAndDamagedSidecars() throws {
        let live = try repo("projects/live")
        let old = try repo("projects/old")
        try put(".dsh/storages/workspace.json", [
            "tables": ["workspaces": ["one": ["path": live.path, "title": "Alias"], "two": ["path": old.path]]],
            "global": ["archivedSessionIds": ["session-archived", "session-hidden"]],
        ])
        try putHarnessSidecar("session-live", title: "重名", initial: live)
        try putHarnessSidecar("session-archived", title: "重名", initial: old, bucket: "other-store")
        try putHarnessSidecar("session-hidden", title: "仅归档", initial: old)
        let base = ".dsh/storages/fixture-store/sessions/"
        try Data("{".utf8).write(to: home.appendingPathComponent(base + "session-corrupt.json"))
        for (version, format) in [(6, 4), (7, 5)] {
            try put(base + "session-v\(version).json", [
                "version": version, "record": ["identity": ["formatVersion": format, "cwd": old.path],
                                                 "rows": ["title": ["val": "重名"]]],
            ])
        }
        for i in 0..<320 {
            try putHarnessSidecar("session-\(i)", title: "标题\(i)", initial: live)
        }
        let workspaces = DesktopWorkspaces.read(bundle: TargetPolicy.deepSeekHarness, home: home)
        XCTAssertEqual(workspaces.first { $0.repo == live.path }?.sessionTitles.count, 321)
        XCTAssertEqual(workspaces.first { $0.repo == old.path }?.sessionTitles, [])
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "重名 — DeepSeek Harness", candidates: workspaces,
                                                   bundle: TargetPolicy.deepSeekHarness), live.path)
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "Alias", candidates: workspaces,
                                                   bundle: TargetPolicy.deepSeekHarness), live.path)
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
