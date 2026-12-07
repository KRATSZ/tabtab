import ApplicationServices
import PromptTab
import SQLite3

/// Mirrors `ActiveTargetSessionTests`: one repository can host several conversations, and switching
/// between them must be visible to the HUD instead of hiding behind an unchanged repo path.
struct ActiveTargetSessionChecks {
    private let harness = TargetPolicy.deepSeekHarness
    private let codex = "com.openai.codex"
    private let harnessSuffix = " — DeepSeek Harness"

    private func target(
        bundle: String, title: String, repo: String = "/fixture/repo", window: AXUIElement? = nil,
        session: TTYSession? = nil
    ) -> ActiveTarget {
        let element = window ?? AXUIElementCreateApplication(getpid())
        return ActiveTarget(
            pid: getpid(), window: element, focus: element, repo: repo, frame: .zero,
            acceptsPaste: true, secureInput: false, terminalSession: session,
            appBundle: bundle, windowTitle: title,
            sessionTitle: session == nil ? DesktopWorkspaces.sessionTitle(windowTitle: title, bundle: bundle) : nil)
    }

    func testHarnessSessionsInOneRepoGetDistinctKeysAndAreASwitch() {
        let first = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        let second = target(bundle: harness, title: "Review the export flow" + harnessSuffix)
        checkEqual(first.repo, second.repo)
        checkEqual(first.sessionTitle, "Fix the parser")
        checkEqual(second.sessionTitle, "Review the export flow")
        checkTrue(first.sessionKey != second.sessionKey)
        checkFalse(first.sameSwitch(as: second))
        checkFalse(first.sameDestination(as: second))
        checkTrue(first.sessionKey.hasPrefix(harness + "|Fix the parser"))
        checkEqual(first.appBundle, harness)
        checkEqual(first.windowTitle, "Fix the parser" + harnessSuffix)
    }

    func testSameAppSameSessionStaysOneSwitch() {
        let first = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        let second = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        checkEqual(first.sessionKey, second.sessionKey)
        checkTrue(first.sameSwitch(as: second))
        checkTrue(first.sameDestination(as: second))
    }

    func testTheSameTitleInTwoAppsIsTwoDifferentSessions() {
        let deepseek = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        let other = target(bundle: codex, title: "Fix the parser")
        checkEqual(deepseek.sessionTitle, "Fix the parser")
        checkEqual(other.sessionTitle, "Fix the parser")
        checkTrue(deepseek.sessionKey != other.sessionKey)
        checkFalse(deepseek.sameSwitch(as: other))
    }

    func testPureAppNamesAreNotSessionTitles() {
        checkNil(DesktopWorkspaces.sessionTitle(windowTitle: "Codex", bundle: codex))
        checkNil(DesktopWorkspaces.sessionTitle(windowTitle: "codex", bundle: codex))
        checkNil(DesktopWorkspaces.sessionTitle(windowTitle: "Cursor — Codex", bundle: codex))
        checkNil(DesktopWorkspaces.sessionTitle(windowTitle: "", bundle: codex))
        checkNil(DesktopWorkspaces.sessionTitle(windowTitle: "   ", bundle: codex))
        checkNil(DesktopWorkspaces.sessionTitle(windowTitle: "DeepSeek Harness", bundle: harness))
        checkNil(DesktopWorkspaces.sessionTitle(windowTitle: "DeepSeek Harness" + harnessSuffix, bundle: harness))
        checkEqual(
            DesktopWorkspaces.sessionTitle(windowTitle: "Fix the parser — Codex", bundle: codex), "Fix the parser")
        checkEqual(
            DesktopWorkspaces.sessionTitle(windowTitle: "Fix the parser - Codex", bundle: codex), "Fix the parser")
        checkEqual(
            DesktopWorkspaces.sessionTitle(windowTitle: "Fix the parser — fixture — Codex", bundle: codex),
            "Fix the parser — fixture")
    }

    func testCodexFindsAnOrdinaryWorkspaceAndRejectsBroadDirectories() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("prompttab-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: home) }
        let project = home.appendingPathComponent("project")
        let state = home.appendingPathComponent(".codex/state_5.sqlite")
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: state.deletingLastPathComponent(), withIntermediateDirectories: true)
        var database: OpaquePointer?
        defer { sqlite3_close(database) }
        checkEqual(sqlite3_open(state.path, &database), SQLITE_OK)
        checkEqual(sqlite3_exec(database, "CREATE TABLE threads (cwd TEXT, updated_at INTEGER)", nil, nil, nil), SQLITE_OK)
        for path in [project.path + "/.", home.path, "/", "/tmp", "/var"] {
            let escaped = path.replacingOccurrences(of: "'", with: "''")
            let insert = "DELETE FROM threads; INSERT INTO threads VALUES ('\(escaped)', 1)"
            checkEqual(sqlite3_exec(database, insert, nil, nil, nil), SQLITE_OK)
            let expected = path == project.path + "/." ? [project.resolvingSymlinksInPath().standardizedFileURL.path] : []
            checkEqual(DesktopWorkspaces.read(bundle: codex, home: home).map(\.repo), expected)
        }
    }

    private func withCodexThreads(_ test: (URL, URL, URL, OpaquePointer?) throws -> Void) throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("prompttab-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: home) }
        let first = home.appendingPathComponent("first").resolvingSymlinksInPath()
        let second = home.appendingPathComponent("second").resolvingSymlinksInPath()
        let state = home.appendingPathComponent(".codex/state_5.sqlite")
        for directory in [first, second, state.deletingLastPathComponent()] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        var writer: OpaquePointer?
        defer { sqlite3_close(writer) }
        checkEqual(sqlite3_open(state.path, &writer), SQLITE_OK)
        checkEqual(sqlite3_exec(writer, """
            CREATE TABLE threads (name TEXT, cwd TEXT, updated_at INTEGER, archived INTEGER DEFAULT 0,
                                  source TEXT DEFAULT 'vscode', attached_thread_parent_id TEXT);
            INSERT INTO threads (name, cwd, updated_at) VALUES
                ('Review Parser', '\(first.path)', 1), ('Fix Export', '\(second.path)', 2);
            """, nil, nil, nil), SQLITE_OK)
        try test(home, first.resolvingSymlinksInPath(), second.resolvingSymlinksInPath(), writer)
    }

    @MainActor
    func testCodexResolvesSessionTitlesToDifferentRepositories() throws {
        try withCodexThreads { home, first, second, _ in
            let detector = ActiveTargetDetector(workspaceHome: home, workspaceClock: { 10 })
            checkEqual(detector.desktopRepo(document: nil, title: "Review Parser — Codex", bundle: codex)?.repo,
                       first.path)
            checkEqual(detector.desktopRepo(document: nil, title: "fix—export!", bundle: codex)?.repo, second.path)
        }
    }

    func testCodexResolvesMultipleSessionsInTheSameRepository() throws {
        try withCodexThreads { home, first, _, writer in
            checkEqual(sqlite3_exec(writer, """
                INSERT INTO threads (name, cwd, updated_at) VALUES
                    ('Second review', '\(first.path)', 3), (' Review Parser ', '\(first.path)', 4);
                """, nil, nil, nil), SQLITE_OK)
            let workspaces = DesktopWorkspaces.read(bundle: codex, home: home)
            checkEqual(workspaces.filter { $0.repo == first.path }.map(\.sessionTitles),
                       [["Review Parser"], ["Second review"]])
            for title in ["Review Parser", "Second review"] {
                checkEqual(DesktopWorkspaces.matchingRepo(title: title, candidates: workspaces, bundle: codex), first.path)
            }
        }
    }

    @MainActor
    func testCodexUnknownSessionFallsBackToLatestWorkspace() throws {
        try withCodexThreads { home, _, second, _ in
            let detector = ActiveTargetDetector(workspaceHome: home, workspaceClock: { 10 })
            let result = detector.desktopRepo(document: nil, title: "Unknown session", bundle: codex)
            checkEqual(result?.repo, second.path)
            checkEqual(result?.repositorySource, .sessionUnlocated)
        }
    }

    func testCodexHUDProjectLabelDoesNotRepeatRepositoryName() {
        let text = AppText(language: "en")
        checkEqual(target(bundle: codex, title: "repo").projectLabel(text), "repo")
        checkEqual(target(bundle: codex, title: "Review").projectLabel(text), "Review · repo")
        let app = AXUIElementCreateApplication(getpid())
        let unresolved = ActiveTarget(pid: getpid(), window: app, focus: nil, repo: "/fixture/repo", frame: .zero,
                                      acceptsPaste: false, secureInput: false, terminalSession: nil,
                                      repositorySource: .sessionUnlocated, appBundle: codex, sessionTitle: "Review")
        checkEqual(unresolved.projectLabel(text), "Session not identified · repo")
        checkEqual(unresolved.projectLabel(AppText(language: "zh-Hans")), "未定位到会话 · repo")
        checkEqual(unresolved.projectLabel(AppText(language: "zh-Hant")), "未定位到工作階段 · repo")
    }

    @MainActor
    func testCodexTitleChangeRefreshesCacheWithoutWaitingForBackgroundPoll() throws {
        try withCodexThreads { home, first, second, writer in
            var time: TimeInterval = 10
            let detector = ActiveTargetDetector(workspaceHome: home, workspaceClock: { time })
            checkEqual(detector.desktopRepo(document: nil, title: "Review Parser", bundle: codex)?.repo, first.path)
            checkEqual(sqlite3_exec(writer, """
                INSERT INTO threads (name, cwd, updated_at) VALUES ('New session', '\(second.path)', 3);
                """, nil, nil, nil), SQLITE_OK)
            time += 0.5
            checkEqual(detector.desktopRepo(document: nil, title: "New session", bundle: codex)?.repositorySource,
                       .sessionUnlocated)
            time += 0.5
            checkEqual(detector.desktopRepo(document: nil, title: "New session", bundle: codex)?.repositorySource,
                       .window)
        }
    }

    func testCodexIgnoresArchivedSubagentExecAndAttachedThreads() throws {
        try withCodexThreads { home, first, _, writer in
            checkEqual(sqlite3_exec(writer, """
                INSERT INTO threads VALUES
                    ('Archived', '\(first.path)', 3, 1, 'vscode', NULL),
                    ('Subagent', '\(first.path)', 4, 0, 'subagent', NULL),
                    ('Worker', '\(first.path)', 5, 0, '{"subagent":"worker"}', NULL),
                    ('Script', '\(first.path)', 6, 0, 'exec', NULL),
                    ('Attached', '\(first.path)', 7, 0, 'vscode', 'parent');
                """, nil, nil, nil), SQLITE_OK)
            let workspaces = DesktopWorkspaces.read(bundle: codex, home: home)
            checkEqual(workspaces.map(\.sessionTitles), [["Fix Export"], ["Review Parser"]])
        }
    }

    func testTerminalSessionsFallBackToTheTTYFingerprint() {
        let first = target(
            bundle: "com.apple.Terminal", title: "claude — repo", session: TTYSession(device: 3, processGroup: 300))
        let second = target(
            bundle: "com.apple.Terminal", title: "claude — repo", session: TTYSession(device: 4, processGroup: 400))
        checkNil(first.sessionTitle)
        checkEqual(first.sessionKey, "com.apple.Terminal|tty3/pg300")
        checkTrue(first.sessionKey != second.sessionKey)
        checkFalse(first.sameSwitch(as: second))
    }

    func testAWindowWithoutTitleOrSessionStillGetsAStableDistinctKey() {
        let window = AXUIElementCreateApplication(getpid())
        let first = target(bundle: codex, title: "", window: window)
        let second = target(bundle: codex, title: "", window: window)
        checkNil(first.sessionTitle)
        checkTrue(first.sessionKey.hasPrefix(codex + "|window-"))
        checkEqual(first.sessionKey, second.sessionKey)
        checkTrue(first.sameSwitch(as: second))
    }

    func testSessionSwitchDropsSuggestionsForEveryKindOfChange() {
        let first = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        let second = target(bundle: harness, title: "Review the export flow" + harnessSuffix)
        let sameAgain = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        let otherApp = target(bundle: codex, title: "Fix the parser")
        let otherRepo = target(bundle: harness, title: "Fix the parser" + harnessSuffix, repo: "/fixture/other")
        checkTrue(SessionSwitch.isSwitch(from: first, to: second))
        checkTrue(SessionSwitch.isSwitch(from: first, to: otherApp))
        checkTrue(SessionSwitch.isSwitch(from: first, to: otherRepo))
        checkFalse(SessionSwitch.isSwitch(from: first, to: sameAgain))
        checkTrue(SessionSwitch.isSwitch(from: nil, to: first))
        checkTrue(SessionSwitch.isSwitch(from: first, to: nil))
        checkFalse(SessionSwitch.isSwitch(from: nil, to: nil))
    }

    func testSessionKeyAndTitleStayEngineSafe() {
        let noisy = "Fix the parser" + String(Character(UnicodeScalar(0x07)!))
        let title = "Fix the parser \u{07} now — Codex"
        let target = target(bundle: codex, title: title)
        checkEqual(target.sessionTitle, "Fix the parser  now")
        checkFalse(target.sessionKey.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) })
        let long = String(repeating: "长标题", count: 200)
        checkEqual(
            DesktopWorkspaces.sessionTitle(windowTitle: long + " — Codex", bundle: codex)?.count,
            DesktopWorkspaces.sessionTitleLimit)
        checkEqual(DesktopWorkspaces.sanitizedSessionTitle(noisy), "Fix the parser")
        checkNil(DesktopWorkspaces.sanitizedSessionTitle("\u{0}\u{1}"))
    }

    func testExplicitSessionKeyOverridesTheDerivedOne() {
        let app = AXUIElementCreateApplication(getpid())
        let explicit = ActiveTarget(
            pid: getpid(), window: app, focus: app, repo: "/fixture/repo", frame: .zero,
            acceptsPaste: true, secureInput: false, terminalSession: nil,
            appBundle: harness, windowTitle: "anything", sessionTitle: "anything",
            sessionKey: "com.deepseek.dsh|s-42")
        checkEqual(explicit.sessionKey, "com.deepseek.dsh|s-42")
    }

    func testLegacyInitializerKeepsDerivingTheSameKey() {
        let app = AXUIElementCreateApplication(getpid())
        let legacy = ActiveTarget(
            pid: getpid(), window: app, focus: app, repo: "/fixture/repo", frame: .zero,
            acceptsPaste: true, secureInput: false, terminalSession: nil)
        checkEqual(legacy.appBundle, "")
        checkEqual(legacy.windowTitle, "")
        checkNil(legacy.sessionTitle)
        checkEqual(
            legacy.sessionKey,
            ActiveTarget.makeSessionKey(
                appBundle: "", windowTitle: "", sessionTitle: nil, terminalSession: nil,
                windowIdentifier: ActiveTarget.windowIdentifier(app)))
    }
}
