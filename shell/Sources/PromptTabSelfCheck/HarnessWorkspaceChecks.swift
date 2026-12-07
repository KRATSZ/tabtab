import Foundation
import PromptTab

/// Mirrors `DesktopWorkspacesTests`' DeepSeek Harness cases: the session's own working directory links
/// a window title to a workspace, `.git` is optional, and broad directories never become a repository.
struct HarnessWorkspaceChecks {
    private let bundle = TargetPolicy.deepSeekHarness
    private let suffix = " — DeepSeek Harness"

    private func makeHome() throws -> URL {
        let home = FileManager.default.temporaryDirectory
            .appendingPathComponent("prompttab-harness-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        return home
    }

    private func put(_ home: URL, _ path: String, _ value: Any) throws {
        let url = home.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONSerialization.data(withJSONObject: value).write(to: url)
    }

    private func putWorkspaces(_ home: URL, _ records: [String: [String: Any]]) throws {
        try put(home, ".dsh/storages/workspace.json", ["tables": ["workspaces": records]])
    }

    private func putSidecar(_ home: URL, _ id: String, title: String?, cwd: URL,
                            bucket: String = "fixture-store") throws {
        var rows: [String: Any] = ["workingDirectory": ["val": cwd.path]]
        if let title { rows["title"] = ["val": title] }
        try put(home, ".dsh/storages/\(bucket)/sessions/\(id).json", [
            "version": 7,
            "record": ["identity": ["formatVersion": 4, "cwd": cwd.path], "rows": rows],
        ])
    }

    private func directory(_ home: URL, _ path: String) throws -> URL {
        let location = home.appendingPathComponent(path, isDirectory: true)
        try FileManager.default.createDirectory(at: location, withIntermediateDirectories: true)
        return location.resolvingSymlinksInPath().standardizedFileURL
    }

    private func repos(_ home: URL, _ titles: [String]) -> [String?] {
        let workspaces = DesktopWorkspaces.read(bundle: bundle, home: home)
        return titles.map { DesktopWorkspaces.matchingRepo(title: $0 + suffix, candidates: workspaces, bundle: bundle) }
    }

    func testHarnessMapsSessionTitlesToDirectoriesWithoutGit() throws {
        let home = try makeHome()
        defer { try? FileManager.default.removeItem(at: home) }
        let personal = try directory(home, "projects/个人材料")
        let agent = try directory(home, "projects/agentdecision")
        // `sessionIds` ownership is deliberately wrong — the working directory is the dependable link.
        try putWorkspaces(home, [
            "personal": ["path": personal.path, "title": "Personal", "sessionIds": ["session-elsewhere"]],
            "agent": ["path": agent.path, "title": "Agent Decision"],
        ])
        try putSidecar(home, "session-resume", title: "改简历", cwd: personal)
        try putSidecar(home, "session-gromacs", title: "Gromacs 加速", cwd: agent)
        checkEqual(DesktopWorkspaces.read(bundle: bundle, home: home).count, 2)
        checkEqual(repos(home, ["改简历", "Gromacs 加速"]), [personal.path, agent.path])
    }

    func testHarnessKeepsTwoTitlesInOneWorkspaceOnTheSameRepository() throws {
        let home = try makeHome()
        defer { try? FileManager.default.removeItem(at: home) }
        let project = try directory(home, "projects/实验室自动化")
        try putWorkspaces(home, ["only": ["path": project.path, "title": "Lab"]])
        try putSidecar(home, "session-one", title: "第一个会话", cwd: project)
        try putSidecar(home, "session-two", title: "第二个会话", cwd: project)
        let workspaces = DesktopWorkspaces.read(bundle: bundle, home: home)
        checkEqual(workspaces.map(\.repo), [project.path])
        checkEqual(workspaces.first?.sessionTitles, ["第一个会话", "第二个会话"])
        checkEqual(repos(home, ["第一个会话", "第二个会话"]), [project.path, project.path])
    }

    func testHarnessMatchesSessionsMissingFromSessionIdsThroughNestedDirectories() throws {
        let home = try makeHome()
        defer { try? FileManager.default.removeItem(at: home) }
        let project = try directory(home, "projects/agentdecision")
        let nested = try directory(home, "projects/agentdecision/.agent-runs/pilot/project")
        try putWorkspaces(home, ["only": ["path": project.path, "title": "Agent"]])
        try putSidecar(home, "session-nested", title: "读取工作区状态文件", cwd: nested)
        checkEqual(repos(home, ["读取工作区状态文件"]), [project.path])
    }

    func testHarnessDoesNotGuessTitlesWithoutSidecars() throws {
        let home = try makeHome()
        defer { try? FileManager.default.removeItem(at: home) }
        let project = try directory(home, "projects/plain")
        try putWorkspaces(home, ["only": ["path": project.path, "title": "Plain"]])
        try putSidecar(home, "session-untitled", title: nil, cwd: project)
        try put(home, ".dsh/storages/fixture-store/sessions/session-broken.json", [
            "version": 7,
            "record": [
                "identity": ["formatVersion": 4, "cwd": project.path],
                "rows": ["title": ["val": 42], "workingDirectory": ["val": project.path]],
            ],
        ])
        let workspaces = DesktopWorkspaces.read(bundle: bundle, home: home)
        checkEqual(workspaces.count, 1)
        checkEqual(workspaces.first?.sessionTitles, [])
        checkEqual(repos(home, ["Unknown session", "Plain"]), [nil, nil])
    }

    func testHarnessRejectsBroadWorkingDirectories() throws {
        let home = try makeHome()
        defer { try? FileManager.default.removeItem(at: home) }
        let project = try directory(home, "projects/real")
        let temp = URL(fileURLWithPath: "/private/tmp")
        try putWorkspaces(home, [
            "real": ["path": project.path],
            "home": ["path": home.resolvingSymlinksInPath().standardizedFileURL.path],
            "temp": ["path": temp.path],
        ])
        try putSidecar(home, "session-real", title: "真实会话", cwd: project)
        try putSidecar(home, "session-home", title: "Home session", cwd: home)
        try putSidecar(home, "session-temp", title: "Temp session", cwd: temp)
        checkEqual(DesktopWorkspaces.read(bundle: bundle, home: home).map(\.repo), [project.path])
        checkEqual(repos(home, ["Home session", "Temp session", "真实会话"]), [nil, nil, project.path])
    }

    func testHarnessTreatsOneTitleInTwoWorkspacesAsAmbiguous() throws {
        let home = try makeHome()
        defer { try? FileManager.default.removeItem(at: home) }
        let first = try directory(home, "projects/one")
        let second = try directory(home, "projects/two")
        try putWorkspaces(home, ["one": ["path": first.path], "two": ["path": second.path]])
        try putSidecar(home, "session-a", title: "同名标题", cwd: first)
        try putSidecar(home, "session-b", title: "同名标题", cwd: second)
        checkEqual(repos(home, ["同名标题"]), [nil])
        // Two sessions of one title inside the same workspace are still unambiguous.
        try putSidecar(home, "session-b", title: "同名标题", cwd: first)
        checkEqual(repos(home, ["同名标题"]), [first.path])
    }

    func testHarnessSessionTitleIsSilentForConflictingWorkingDirectories() throws {
        let home = try makeHome()
        defer { try? FileManager.default.removeItem(at: home) }
        let project = try directory(home, "projects/fixture")
        let other = try directory(home, "projects/other")
        try putWorkspaces(home, [
            "project": ["path": project.path, "sessionIds": ["session-fixture"]],
            "other": ["path": other.path, "sessionIds": ["session-other"]],
        ])
        try putSidecar(home, "session-fixture", title: "Fixture Session", cwd: project)
        checkEqual(repos(home, ["Fixture Session"]), [project.path])
        // A second session with the same title in another workspace makes the window ambiguous.
        try putSidecar(home, "session-other", title: "Fixture Session", cwd: other)
        checkEqual(repos(home, ["Fixture Session"]), [nil])
        try putSidecar(home, "session-other", title: "Other title", cwd: other)
        checkEqual(repos(home, ["Fixture Session"]), [project.path])
        // A working directory outside every workspace cannot be claimed.
        try putSidecar(home, "session-fixture", title: "Fixture Session", cwd: home)
        checkEqual(repos(home, ["Fixture Session"]), [nil])
    }

    @MainActor
    func testHarnessTitleChangeRefreshesCacheWithoutWaitingForBackgroundPoll() throws {
        let home = try makeHome()
        defer { try? FileManager.default.removeItem(at: home) }
        let first = try directory(home, "projects/first")
        let second = try directory(home, "projects/second")
        try putWorkspaces(home, ["first": ["path": first.path], "second": ["path": second.path]])
        try putSidecar(home, "session-one", title: "Original", cwd: first)
        var time: TimeInterval = 10
        let detector = ActiveTargetDetector(workspaceHome: home, workspaceClock: { time })
        checkEqual(detector.desktopRepo(document: nil, title: "Original" + suffix, bundle: bundle)?.repo, first.path)
        try putSidecar(home, "session-two", title: "New session", cwd: second)
        time += 0.5
        checkNil(detector.desktopRepo(document: nil, title: "New session" + suffix, bundle: bundle))
        time += 0.5
        let refreshed = detector.desktopRepo(document: nil, title: "New session" + suffix, bundle: bundle)
        checkEqual(refreshed?.repo, second.path)
        checkEqual(refreshed?.repositorySource, .session)
    }
}
