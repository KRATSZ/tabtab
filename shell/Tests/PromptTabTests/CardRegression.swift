import AppKit
import Carbon
import SQLite3
@testable import PromptTab

/// The XCTest and command-line runners use the same deterministic transport. Resolve even
/// cancelled reads so the checks exercise ownership of callbacks, not just cancellation.
@MainActor
enum CardRegression {
    @MainActor
    private final class Engine: CardEngine {
        var calls: [CardRequest] = []
        var replies: [@MainActor (Any?) -> Void] = []
        var methods: [String] { calls.map(\.method) }

        func consult<T: Decodable>(_ request: CardRequest, completion: @escaping @MainActor (T?) -> Void) -> () -> Void {
            calls.append(request)
            replies.append { completion($0 as? T) }
            return {}
        }

        func reply(_ index: Int, _ value: Any?) {
            guard replies.indices.contains(index) else { return }
            replies[index](value)
        }

        func saved(_ index: Int, _ id: String = "session-a", success: Bool = true) {
            reply(index, NoteWriteResult(sessionId: id, saved: success, updatedAt: 1))
        }

        func wrote(_ index: Int, _ id: String, _ value: String) -> Bool {
            guard calls.indices.contains(index), case let .writeNote(key, content) = calls[index] else { return false }
            return key == id && content == value
        }
    }

    private static let a = CardSession(path: "/fixture/repo", key: "com.deepseek.dsh|同名", title: "同名", app: TargetPolicy.deepSeekHarness)
    private static let b = CardSession(path: "/fixture/repo", key: "com.deepseek.dsh|新会话", title: "新会话", app: TargetPolicy.deepSeekHarness)
    private static func result(_ id: String? = "session-a", _ note: String = "旧笔记",
                               _ status: SessionCardResult.Status = .ready,
                               reason: SessionCardResult.Reason? = nil) -> SessionCardResult {
        .init(status: status, reason: reason, sessionId: id, sessionTitle: nil,
              card: .init(title: "主题", why: "初衷", progress: "进展", remind: "提醒"), note: note)
    }

    private static func opened() -> (CardModel, Engine) {
        let engine = Engine()
        let model = CardModel(engine: engine)
        model.open(a) { $0("可见正文") }
        engine.reply(0, result())
        return (model, engine)
    }

    static func summonDefaultsToOptionTab() -> Bool {
        _ = NSApplication.shared
        // Capture the parameters passed to Carbon without claiming a system-wide shortcut.
        var calls = 0
        var matches = false
        let hotkey = SummonHotkey { key, modifiers, _, _ in
            calls += 1
            matches = key == UInt32(kVK_Tab) && modifiers == UInt32(optionKey)
            return OSStatus(-1)
        }
        return !hotkey.register() && !hotkey.isRegistered && matches && calls == 1
    }

    static func cardsAndNotesStayInTheirOwnApp() -> Bool {
        let window = AXUIElementCreateApplication(getpid())
        func target(_ bundle: String, title: String = "同名") -> ActiveTarget {
            ActiveTarget(pid: getpid(), window: window, repo: a.path, frame: .zero,
                         secureInput: false, inputFrame: nil, appBundle: bundle,
                         windowTitle: title, windowDocument: nil, elements: CardElements())
        }
        let codex = target(TargetPolicy.codex)
        let harness = target(TargetPolicy.deepSeekHarness)
        guard let first = CardSession.forTarget(harness), let second = CardSession.forTarget(codex),
              CardSession.forTarget(target("invalid.app")) == nil, CardSession.forTarget(nil) == nil,
              !codex.sameSwitch(as: target(TargetPolicy.codex, title: "另一段对话")),
              first.app == TargetPolicy.deepSeekHarness, second.app == TargetPolicy.codex, first.key != second.key
        else { return false }
        let id = "01a28275-3439-7ef2-b7c9-000000000001"
        let engine = Engine(), model = CardModel(engine: engine)
        model.open(first) { $0(nil) }
        engine.reply(0, result())
        model.editNote("甲的便签", for: "session-a")
        model.open(second) { $0("窗口中的聊天文字") }
        guard model.card == .loading, model.noteText.isEmpty, model.noteSessionId == nil,
              engine.methods == ["card.read", "note.write", "card.read"], engine.wrote(1, "session-a", "甲的便签"),
              let data = try? JSONEncoder().encode(engine.calls[2]),
              let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let fields = request["params"] as? [String: Any],
              fields["appBundle"] as? String == TargetPolicy.codex, fields["threadId"] == nil,
              fields["sessionTitle"] as? String == "同名", fields["viewportText"] as? String == "窗口中的聊天文字"
        else { return false }
        engine.reply(2, SessionCardResult(status: .ready, reason: nil, sessionId: id, sessionTitle: "同名",
            card: .init(title: "乙的主题", why: "乙的初衷", progress: "乙的进展", remind: "乙的提醒"), note: "乙的便签"))
        engine.saved(1)
        engine.reply(0, result())
        model.editNote("过期编辑", for: "session-a")
        guard model.noteSessionId == id, model.noteText == "乙的便签",
              model.card == .ready(title: "乙的主题", why: "乙的初衷", progress: "乙的进展", remind: "乙的提醒")
        else { return false }
        model.refreshCard()
        guard engine.calls.count == 4, case let .card(_, viewport, true, lockedID) = engine.calls[3],
              lockedID == id, viewport == nil else { return false }
        engine.reply(3, result(id, "乙的便签"))
        model.editNote("乙的新便签", for: id)
        model.open(first) { $0(nil) }
        guard engine.wrote(4, id, "乙的新便签"), model.noteText.isEmpty, model.card == .loading else { return false }
        engine.reply(5, result("session-a", "甲的便签"))
        engine.saved(4, id)
        return model.noteSessionId == "session-a" && model.noteText == "甲的便签" && model.noteSaveState == .idle
    }

    static func codexWorkspaceIndex() throws -> Bool {
        let files = FileManager.default
        let home = files.temporaryDirectory.appendingPathComponent("pt-idx-" + UUID().uuidString).resolvingSymlinksInPath()
        let root = home.appendingPathComponent(".codex")
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: home) }
        let repo = home.appendingPathComponent("project")
        try files.createDirectory(at: repo.appendingPathComponent(".git"), withIntermediateDirectories: true)
        let path = repo.resolvingSymlinksInPath().path
        let index = root.appendingPathComponent("session_index.jsonl")
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        let database = root.appendingPathComponent("state_5.sqlite")
        guard sqlite3_open(database.path, &db) == SQLITE_OK,
              sqlite3_exec(db, """
                PRAGMA journal_mode=WAL;
                PRAGMA wal_autocheckpoint=0;
                CREATE TABLE threads (id TEXT, name TEXT, title TEXT, cwd TEXT, updated_at INTEGER,
                                      archived INTEGER, source TEXT, attached_thread_parent_id TEXT);
                INSERT INTO threads VALUES
                    ('a', ' FLEX-physicalAGI ', '第一句提问', '\(path)', 1, 0, 'vscode', NULL),
                    ('b', '归档', '归档提问', '\(path)', 2, 1, 'vscode', NULL),
                    ('c', '委派', '委派提问', '\(path)', 3, 0, 'nested.SubAgent.worker', NULL),
                    ('d', '附加', '附加提问', '\(path)', 4, 0, 'vscode', 'a'),
                    ('e', '脚本', '脚本提问', '\(path)', 5, 0, 'exec', NULL),
                    ('f', '缺目录', '空目录', NULL, 6, 0, 'vscode', NULL);
                """, nil, nil, nil) == SQLITE_OK else { return false }
        let rows = """
            {"id":"a","thread_name":"新名称","updated_at":"2026-12-17T02:00:00.123Z"}
            {"id":"a","thread_name":"过期名称","updated_at":"2026-12-16T02:00:00Z"}
            {"id":"b","thread_name":"不能复活"}
            {"id":"f","thread_name":"无目录"}
            {"id":"g","thread_name":"孤立记录"}
            """
        try Data(rows.utf8).write(to: index)
        let bundle = TargetPolicy.codex
        let workspaces = DesktopWorkspaces.read(bundle: bundle, home: home)
        guard workspaces.count == 1, workspaces[0].sessionTitles == ["FLEX-physicalAGI", "第一句提问", "新名称"] else { return false }
        func lookup(document: String?, title: String, bundle: String) -> String? {
            ActiveTargetDetector.cardRepo(document: document, title: title, bundle: bundle) {
                DesktopWorkspaces.read(bundle: bundle, home: home)
            }
        }
        for title in ["FLEX-physicalAGI — Codex", "第一句提问", "新名称 - Codex", "FLEX-phys…"] {
            guard lookup(document: nil, title: title, bundle: bundle) == path else { return false }
        }
        guard lookup(document: nil, title: "Codex", bundle: bundle) == nil,
              lookup(document: path, title: "Codex", bundle: bundle) == path,
              lookup(document: nil, title: "新名称", bundle: bundle) == path else { return false }
        try Data(#"{"id":"a","thread_name":"又一次改名"}"#.utf8).write(to: index)
        return lookup(document: nil, title: "新名称", bundle: bundle) == nil
            && lookup(document: nil, title: "又一次改名", bundle: bundle) == path
    }

    static func sessionCardDisplay() -> Bool {
        let json = #"{"jsonrpc":"2.0","id":1,"result":{"status":"ready","sessionId":"session-a","sessionTitle":"对话","note":"便签","card":{"title":"标题","why":"原因","progress":"进度","remind":"提醒"}}}"#
        guard let value = try? RPCCodec.decode(SessionCardResult.self, data: Data(json.utf8), id: 1) else { return false }
        let engine = Engine()
        let model = CardModel(engine: engine)
        model.open(a) { $0(nil) }
        engine.reply(0, value)
        return model.card == .ready(title: "标题", why: "原因", progress: "进度", remind: "提醒")
            && model.noteSessionId == "session-a" && model.noteText == "便签" && model.heading == "对话 · repo"
    }

    static func requestContract() -> Bool {
        func params(_ request: CardRequest) -> [String: Any]? {
            guard let data = try? JSONEncoder().encode(request),
                  let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  payload["method"] as? String == request.method, payload["id"] as? Int == 1,
                  payload["jsonrpc"] as? String == "2.0" else { return nil }
            return payload["params"] as? [String: Any]
        }
        let card = CardRequest.card(a, viewportText: String(repeating: "🌙", count: 3000), force: true)
        let read = CardRequest.readNote(sessionId: "session-a")
        let write = CardRequest.writeNote(sessionId: "session-a", content: "一\n二")
        guard let fields = params(card), let visible = fields["viewportText"] as? String else { return false }
        return card.receiveTimeout == 18 && read.receiveTimeout == 5 && write.receiveTimeout == 5
            && fields.count == 6 && fields["repoPath"] as? String == a.path
            && fields["appBundle"] as? String == "com.deepseek.dsh" && fields["force"] as? Bool == true
            && fields["sessionKey"] as? String == a.key && fields["sessionTitle"] as? String == a.title
            && visible.utf16.count == 4000 && !visible.contains("�")
            && params(read) as? [String: String] == ["sessionId": "session-a"]
            && params(write) as? [String: String] == ["sessionId": "session-a", "content": "一\n二"]
    }

    static func sessionCardIsolation() -> Bool {
        for status in [SessionCardResult.Status.unstarted, .unmatched] {
            let (model, engine) = opened()
            model.open(b) { $0(nil) }
            guard model.card == .loading, model.noteText.isEmpty, model.noteSessionId == nil,
                  model.heading == "新会话 · repo" else { return false }
            engine.reply(1, result(nil, "不可显示", status))
            model.editNote("不可编辑", for: "session-a")
            model.flushNoteIfNeeded()
            guard model.card == (status == .unmatched ? .unmatched : .unstarted), model.card.message != nil,
                  model.noteText.isEmpty, model.noteSessionId == nil, model.noteSaveState == .idle,
                  engine.methods == ["card.read", "card.read"] else { return false }
        }
        return true
    }

    static func unavailableKeepsMatchedNote() -> Bool {
        let (model, engine) = opened()
        model.open(b) { $0(nil) }
        engine.reply(1, result("session-b", "乙", .unavailable, reason: .unconfigured))
        guard model.card == .unavailable(.unconfigured), model.noteText == "乙" else { return false }
        model.refreshCard()
        engine.reply(2, result("session-b", "乙", .unavailable, reason: .failed))
        guard model.card == .unavailable(.failed), model.noteText == "乙" else { return false }
        model.open(a) { $0(nil) }
        engine.reply(3, result("session-new", "", .unstarted))
        model.editNote("已锁定", for: "session-new")
        return model.card == .unstarted && model.noteText == "已锁定" && model.noteSaveState == .dirty
    }

    static func wrongSessionCannotReplaceLockedNote() -> Bool {
        let (model, engine) = opened()
        model.refreshCard()
        engine.reply(1, result("session-b", "不应显示"))
        return model.card == .unmatched && model.noteText.isEmpty && model.noteSessionId == nil
    }

    static func switchFlushesOldNote() -> Bool {
        let (model, engine) = opened()
        model.editNote("甲的最新内容", for: "session-a")
        model.open(b) { $0(nil) }
        guard engine.methods == ["card.read", "note.write", "card.read"],
              engine.wrote(1, "session-a", "甲的最新内容") else { return false }
        engine.reply(2, result("session-b", "乙"))
        model.editNote("乙的改动", for: "session-b")
        engine.saved(1)
        model.editNote("过期输入", for: "session-a")
        guard model.noteText == "乙的改动", model.noteSaveState == .dirty else { return false }
        model.close()
        return engine.wrote(3, "session-b", "乙的改动") && model.noteText.isEmpty && model.noteSessionId == nil
    }

    static func lateReadIsIgnored() -> Bool {
        let (model, engine) = opened()
        model.refreshCard()
        model.open(b) { $0(nil) }
        engine.reply(2, result("session-b", "乙"))
        model.editNote("本地乙", for: "session-b")
        engine.reply(1, result())
        guard model.noteSessionId == "session-b", model.noteText == "本地乙", model.noteSaveState == .dirty
        else { return false }
        var delayed: (@MainActor (String?) -> Void)?
        model.open(a) { delayed = $0 }
        model.close()
        delayed?("过期窗口")
        return engine.methods == ["card.read", "card.read", "card.read", "note.write"] && model.heading.isEmpty
    }

    static func refreshWaitsForLatestSave() -> Bool {
        let (model, engine) = opened()
        model.editNote("第一次", for: "session-a")
        model.refreshCard()
        guard engine.methods == ["card.read", "note.write"], model.noteSaveState == .saving else { return false }
        model.editNote("第二次", for: "session-a")
        engine.saved(1)
        guard engine.wrote(2, "session-a", "第二次"), engine.calls.count == 3 else { return false }
        engine.saved(2)
        guard engine.calls.count == 4, case let .card(_, viewport, force, lockedID) = engine.calls[3],
              force, viewport == nil, lockedID == "session-a", model.card == .loading else { return false }
        model.editNote("刷新中继续输入", for: "session-a")
        engine.reply(3, result())
        return model.noteText == "刷新中继续输入" && model.noteSaveState == .dirty
    }

    static func editWinsAfterSaveDuringRefresh() -> Bool {
        let (model, engine) = opened()
        model.refreshCard()
        model.editNote("已在本地编辑", for: "session-a")
        model.flushNoteIfNeeded()
        engine.saved(2)
        engine.reply(1, result())
        return model.noteText == "已在本地编辑" && model.noteSaveState == .saved
    }

    static func rapidReopenKeepsNewerWrite() -> Bool {
        let (model, engine) = opened()
        model.editNote("最新版本", for: "session-a")
        model.close()
        model.open(a) { $0(nil) }
        engine.saved(1)
        engine.reply(2, result())
        return model.noteSessionId == "session-a" && model.noteText == "最新版本" && model.noteSaveState == .saved
    }

    static func failedSavePreventsRefreshAndCanRetry() -> Bool {
        let (model, engine) = opened()
        model.editNote("保留我", for: "session-a")
        model.refreshCard()
        engine.saved(1, "session-wrong")
        guard model.noteSaveState == .failed, model.noteText == "保留我", !model.loading, engine.calls.count == 2
        else { return false }
        model.close()
        engine.saved(2, success: false)
        model.open(a) { $0(nil) }
        engine.reply(3, result())
        guard model.noteText == "保留我", model.noteSaveState == .failed else { return false }
        model.refreshCard()
        engine.saved(4)
        return engine.wrote(4, "session-a", "保留我") && engine.calls.count == 6 && model.card == .loading
    }

    static func quitDrainsHiddenAndVisibleWrites() -> Bool {
        let (model, engine) = opened()
        model.editNote("甲", for: "session-a")
        model.open(b) { $0(nil) }
        engine.reply(2, result("session-b", "乙"))
        model.editNote("乙一", for: "session-b")
        model.flushNoteIfNeeded()
        model.editNote("乙二", for: "session-b")
        model.close()
        var finished: [Bool] = []
        model.flushAllNotes { finished.append($0) }
        engine.saved(3, "session-b")
        guard engine.wrote(4, "session-b", "乙二"), finished.isEmpty else { return false }
        engine.saved(1)
        guard finished.isEmpty else { return false }
        engine.saved(4, "session-b")
        return finished == [true] && engine.calls.count == 5
    }

    static func noteByteLimit() -> Bool {
        let (model, engine) = opened()
        let full = String(repeating: "😀", count: 16_384)
        model.editNote(full + "字", for: "session-a")
        model.flushNoteIfNeeded()
        guard model.noteSaveState == .failed, engine.calls.count == 1, model.noteText == full + "字" else { return false }
        model.editNote(full, for: "session-a")
        model.flushNoteIfNeeded()
        return engine.wrote(1, "session-a", full)
    }

    static func debouncedNoteSave() -> Bool {
        let (model, engine) = opened()
        model.editNote("一", for: "session-a")
        RunLoop.main.run(until: Date().addingTimeInterval(0.25))
        model.editNote("一二", for: "session-a")
        RunLoop.main.run(until: Date().addingTimeInterval(0.30))
        guard engine.calls.count == 1, model.noteSaveState == .dirty else { return false }
        let deadline = Date().addingTimeInterval(1)
        while engine.calls.count < 2 && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        guard engine.wrote(1, "session-a", "一二"), model.noteSaveState == .saving else { return false }
        engine.saved(1)
        return model.noteSaveState == .saved && engine.calls.count == 2
    }

    /// Exercise the Swift socket codec against the real local Engine with an isolated home,
    /// no credentials and no cloud calls. The escaped reply is larger than the legacy 64 KiB frame.
    static func noteRoundTrip(entry: URL) throws -> Bool {
        let root = URL(fileURLWithPath: "/private/tmp/pt-" + UUID().uuidString.prefix(12), isDirectory: true)
        let repo = root.appendingPathComponent("repo")
        let metadata = root.appendingPathComponent(".dsh/storages/session_projcache/sessions")
        let files = FileManager.default
        try files.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? files.removeItem(at: root) }
        try files.createDirectory(at: repo, withIntermediateDirectories: true)
        try files.createDirectory(at: metadata, withIntermediateDirectories: true)
        let record: [String: Any] = ["identity": ["cwd": repo.path, "formatVersion": 4],
                                     "rows": ["title": ["val": "临时对话"]]]
        try JSONSerialization.data(withJSONObject: ["version": 7, "record": record])
            .write(to: metadata.appendingPathComponent("session-fixture.json"))
        let codexID = UUID().uuidString.lowercased()
        let codex = root.appendingPathComponent(".codex")
        let logs = codex.appendingPathComponent("sessions")
        try files.createDirectory(at: logs, withIntermediateDirectories: true)
        let log = logs.appendingPathComponent("rollout-" + codexID + ".jsonl")
        try Data("""
            {"type":"session_meta","payload":{"id":"\(codexID)","cwd":"\(repo.path)"}}
            {"type":"event_msg","payload":{"type":"user_message","message":"请帮我核对这个项目的进度。"}}
            """.utf8).write(to: log)
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        guard sqlite3_open(codex.appendingPathComponent("state_5.sqlite").path, &db) == SQLITE_OK,
              sqlite3_exec(db, """
                CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, name TEXT, title TEXT, archived INTEGER, source TEXT);
                INSERT INTO threads VALUES ('\(codexID)', '\(repo.path)', '\(log.path)', '临时对话', '原始问题', 0, 'vscode');
                """, nil, nil, nil) == SQLITE_OK else { return false }
        let environment = ProcessInfo.processInfo.environment
        let client = EngineClient(
            config: ShellConfig(bunPath: environment["PROMPT_TAB_TEST_BUN"] ?? environment["BUN"], engineEntry: entry.path),
            support: root.appendingPathComponent("Library/Application Support/PromptTab"),
            environment: ["PROMPT_TAB_HOME": root.path, "HOME": root.path, "API_KEY": "", "PATH": environment["PATH"] ?? ""])
        defer { client.stop() }
        func exchange<T: Decodable>(_ request: CardRequest) -> T? {
            var done = false
            var response: T?
            let cancel = client.consult(request) { (value: T?) in response = value; done = true }
            let end = Date().addingTimeInterval(8)
            while !done && Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
            if !done { cancel() }
            return response
        }
        let session = CardSession(path: repo.path, key: "com.deepseek.dsh|临时对话", title: "临时对话", app: TargetPolicy.deepSeekHarness)
        let card = CardRequest.card(session, viewportText: nil, force: false)
        guard let first: SessionCardResult = exchange(card), first.status == .unstarted,
              first.sessionId == "session-fixture", first.note.isEmpty else { return false }
        let value = String(repeating: "记\n", count: 16384)
        guard let saved: NoteWriteResult = exchange(.writeNote(sessionId: "session-fixture", content: value)),
              saved.sessionId == "session-fixture", saved.saved, saved.updatedAt > 0,
              let read: NoteReadResult = exchange(.readNote(sessionId: "session-fixture")),
              read.content == value, read.updatedAt == saved.updatedAt,
              let other: NoteReadResult = exchange(.readNote(sessionId: "session-other")),
              other.sessionId == "session-other", other.content.isEmpty, other.updatedAt == nil,
              let refreshed: SessionCardResult = exchange(.card(session, viewportText: nil, force: true))
        else { return false }
        guard refreshed.note == value, refreshed.sessionId == "session-fixture", refreshed.status == .unstarted else { return false }
        let otherSession = CardSession(path: repo.path, key: "com.openai.codex|临时对话", title: "临时对话", app: TargetPolicy.codex)
        let otherCard = CardRequest.card(otherSession, viewportText: nil, force: false)
        guard let blank: SessionCardResult = exchange(otherCard), blank.status == .unavailable,
              blank.reason == .unconfigured, blank.sessionId == codexID, blank.note.isEmpty,
              let write: NoteWriteResult = exchange(.writeNote(sessionId: codexID, content: "只属于 Codex")),
              write.saved, let reread: SessionCardResult = exchange(otherCard), reread.sessionId == codexID,
              reread.note == "只属于 Codex", let original: SessionCardResult = exchange(card)
        else { return false }
        return original.sessionId == "session-fixture" && original.note == value
    }

    static func placementUsesInputOrLowerRight() -> Bool {
        let area = CGRect(x: 10, y: 10, width: 1420, height: 880)
        let window = CGRect(x: 90, y: 40, width: 1100, height: 800)
        let input = CGRect(x: 300, y: 680, width: 680, height: 90)
        func frame(_ rect: CGRect?) -> CGRect {
            CardWindow.placement(window: window, input: rect, height: 450, primaryTop: 900, area: area)
        }
        let above = frame(input), fallback = frame(nil)
        return above.midX == input.midX && above.minY == 900 - input.minY + 9 && fallback.width == 448
            && fallback.maxX < window.maxX && fallback.midX > window.midX && fallback.minY < 200
            && area.contains(fallback) && area.contains(above)
    }

    /// Deliver Escape directly to an off-screen panel. Nothing is posted to other apps.
    static func escapeProtectsComposition() -> Bool {
        _ = NSApplication.shared
        let panel = CardPanel(contentRect: CGRect(x: 0, y: 0, width: 448, height: 128),
                                 styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.acceptsTyping = true
        let editor = NSTextView(frame: panel.contentRect(forFrameRect: panel.frame))
        panel.contentView = editor
        var dismissals = 0
        panel.dismiss = { dismissals += 1 }
        guard panel.canBecomeKey, panel.makeFirstResponder(editor),
              let escape = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
                                            windowNumber: panel.windowNumber, context: nil, characters: "\u{1b}",
                                            charactersIgnoringModifiers: "\u{1b}", isARepeat: false,
                                            keyCode: UInt16(kVK_Escape)) else { return false }
        let committed = "已经输入"
        editor.string = committed
        editor.setMarkedText("zhong", selectedRange: NSRange(location: 5, length: 0),
                             replacementRange: NSRange(location: committed.utf16.count, length: 0))
        guard editor.hasMarkedText() else { return false }
        panel.sendEvent(escape)
        guard !editor.hasMarkedText(), editor.string == committed, dismissals == 0 else { return false }
        panel.sendEvent(escape)
        return dismissals == 1
    }
}
