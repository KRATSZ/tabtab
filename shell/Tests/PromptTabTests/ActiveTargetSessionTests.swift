import ApplicationServices
import XCTest

@testable import PromptTab

/// Session identity: one repository can host several conversations, and a switch between them
/// must be visible to the HUD, not hidden behind an unchanged repo path.
final class ActiveTargetSessionTests: XCTestCase {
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
            sessionTitle: session == nil
                ? DesktopWorkspaces.sessionTitle(windowTitle: title, bundle: bundle) : nil)
    }

    func testHarnessSessionsInOneRepoGetDistinctKeysAndAreASwitch() {
        let first = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        let second = target(bundle: harness, title: "Review the export flow" + harnessSuffix)
        XCTAssertEqual(first.repo, second.repo)
        XCTAssertEqual(first.sessionTitle, "Fix the parser")
        XCTAssertEqual(second.sessionTitle, "Review the export flow")
        XCTAssertNotEqual(first.sessionKey, second.sessionKey)
        XCTAssertFalse(first.sameSwitch(as: second))
        XCTAssertFalse(first.sameDestination(as: second))
        XCTAssertTrue(first.sessionKey.hasPrefix(harness + "|Fix the parser"))
        XCTAssertEqual(first.appBundle, harness)
        XCTAssertEqual(first.windowTitle, "Fix the parser" + harnessSuffix)
    }

    func testSameAppSameSessionStaysOneSwitch() {
        let first = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        let second = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        XCTAssertEqual(first.sessionKey, second.sessionKey)
        XCTAssertTrue(first.sameSwitch(as: second))
        XCTAssertTrue(first.sameDestination(as: second))
    }

    func testTheSameTitleInTwoAppsIsTwoDifferentSessions() {
        let deepseek = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        let other = target(bundle: codex, title: "Fix the parser")
        XCTAssertEqual(deepseek.sessionTitle, "Fix the parser")
        XCTAssertEqual(other.sessionTitle, "Fix the parser")
        XCTAssertNotEqual(deepseek.sessionKey, other.sessionKey)
        XCTAssertFalse(deepseek.sameSwitch(as: other))
    }

    func testPureAppNamesAreNotSessionTitles() {
        XCTAssertNil(DesktopWorkspaces.sessionTitle(windowTitle: "Codex", bundle: codex))
        XCTAssertNil(DesktopWorkspaces.sessionTitle(windowTitle: "codex", bundle: codex))
        XCTAssertNil(DesktopWorkspaces.sessionTitle(windowTitle: "Cursor — Codex", bundle: codex))
        XCTAssertNil(DesktopWorkspaces.sessionTitle(windowTitle: "", bundle: codex))
        XCTAssertNil(DesktopWorkspaces.sessionTitle(windowTitle: "   ", bundle: codex))
        // A harness title without its suffix carries no session name either.
        XCTAssertNil(DesktopWorkspaces.sessionTitle(windowTitle: "DeepSeek Harness", bundle: harness))
        XCTAssertNil(DesktopWorkspaces.sessionTitle(windowTitle: "DeepSeek Harness" + harnessSuffix, bundle: harness))
        // Meaningful titles survive, with the trailing app name stripped.
        XCTAssertEqual(DesktopWorkspaces.sessionTitle(windowTitle: "Fix the parser — Codex", bundle: codex), "Fix the parser")
        XCTAssertEqual(DesktopWorkspaces.sessionTitle(windowTitle: "Fix the parser - Codex", bundle: codex), "Fix the parser")
        XCTAssertEqual(
            DesktopWorkspaces.sessionTitle(windowTitle: "Fix the parser — fixture — Codex", bundle: codex),
            "Fix the parser — fixture")
    }

    func testTerminalSessionsFallBackToTheTTYFingerprint() {
        let first = target(
            bundle: "com.apple.Terminal", title: "claude — repo", session: TTYSession(device: 3, processGroup: 300))
        let second = target(
            bundle: "com.apple.Terminal", title: "claude — repo", session: TTYSession(device: 4, processGroup: 400))
        XCTAssertNil(first.sessionTitle)
        XCTAssertEqual(first.sessionKey, "com.apple.Terminal|tty3/pg300")
        XCTAssertNotEqual(first.sessionKey, second.sessionKey)
        XCTAssertFalse(first.sameSwitch(as: second))
    }

    func testAWindowWithoutTitleOrSessionStillGetsAStableDistinctKey() {
        let window = AXUIElementCreateApplication(getpid())
        let first = target(bundle: codex, title: "", window: window)
        let second = target(bundle: codex, title: "", window: window)
        XCTAssertNil(first.sessionTitle)
        XCTAssertTrue(first.sessionKey.hasPrefix(codex + "|window-"))
        XCTAssertEqual(first.sessionKey, second.sessionKey)
        XCTAssertTrue(first.sameSwitch(as: second))
    }

    func testSessionSwitchDropsSuggestionsForEveryKindOfChange() {
        let first = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        let second = target(bundle: harness, title: "Review the export flow" + harnessSuffix)
        let sameAgain = target(bundle: harness, title: "Fix the parser" + harnessSuffix)
        let otherApp = target(bundle: codex, title: "Fix the parser")
        let otherRepo = target(bundle: harness, title: "Fix the parser" + harnessSuffix, repo: "/fixture/other")
        // A new session inside the same repository still clears the previous conversation.
        XCTAssertTrue(SessionSwitch.isSwitch(from: first, to: second))
        XCTAssertTrue(SessionSwitch.isSwitch(from: first, to: otherApp))
        XCTAssertTrue(SessionSwitch.isSwitch(from: first, to: otherRepo))
        XCTAssertFalse(SessionSwitch.isSwitch(from: first, to: sameAgain))
        // Entering or leaving an AI app at all is a switch.
        XCTAssertTrue(SessionSwitch.isSwitch(from: nil, to: first))
        XCTAssertTrue(SessionSwitch.isSwitch(from: first, to: nil))
        XCTAssertFalse(SessionSwitch.isSwitch(from: nil, to: nil))
    }

    func testSessionKeyAndTitleStayEngineSafe() {
        let noisy = "Fix the parser" + String(Character(UnicodeScalar(0x07)!))
        let title = "Fix the parser \u{07} now — Codex"
        let target = target(bundle: codex, title: title)
        XCTAssertEqual(target.sessionTitle, "Fix the parser  now")
        XCTAssertFalse(target.sessionKey.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) })
        let long = String(repeating: "长标题", count: 200)
        let truncated = DesktopWorkspaces.sessionTitle(windowTitle: long + " — Codex", bundle: codex)
        XCTAssertEqual(truncated?.count, DesktopWorkspaces.sessionTitleLimit)
        XCTAssertEqual(
            DesktopWorkspaces.sanitizedSessionTitle(noisy), "Fix the parser")
        XCTAssertNil(DesktopWorkspaces.sanitizedSessionTitle("\u{0}\u{1}"))
    }

    func testExplicitSessionKeyOverridesTheDerivedOne() {
        let app = AXUIElementCreateApplication(getpid())
        let explicit = ActiveTarget(
            pid: getpid(), window: app, focus: app, repo: "/fixture/repo", frame: .zero,
            acceptsPaste: true, secureInput: false, terminalSession: nil,
            appBundle: harness, windowTitle: "anything", sessionTitle: "anything",
            sessionKey: "com.deepseek.dsh|s-42")
        XCTAssertEqual(explicit.sessionKey, "com.deepseek.dsh|s-42")
    }

    func testLegacyInitializerKeepsDerivingTheSameKey() {
        let app = AXUIElementCreateApplication(getpid())
        let legacy = ActiveTarget(
            pid: getpid(), window: app, focus: app, repo: "/fixture/repo", frame: .zero,
            acceptsPaste: true, secureInput: false, terminalSession: nil)
        XCTAssertEqual(legacy.appBundle, "")
        XCTAssertEqual(legacy.windowTitle, "")
        XCTAssertNil(legacy.sessionTitle)
        XCTAssertEqual(legacy.sessionKey, ActiveTarget.makeSessionKey(
            appBundle: "", windowTitle: "", sessionTitle: nil, terminalSession: nil,
            windowIdentifier: ActiveTarget.windowIdentifier(app)))
    }
}
