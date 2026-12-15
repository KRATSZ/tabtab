import Foundation
import PromptTab
import XCTest

final class SummonPresentationTests: XCTestCase {
    func testSummonOnlyAppendsSuggestionRows() {
        var suggestions = SummonSuggestions()
        let first = ["First", "Second", "Third"]
        let incoming = [first, ["Streamed"], ["Streamed", "Another", "Final"], []]
        for frame in incoming {
            suggestions.append(frame)
            XCTAssertEqual(suggestions.prompts, first)
        }

        suggestions = SummonSuggestions()
        suggestions.append(["Early"])
        XCTAssertEqual(suggestions.prompts, ["Early"])
        suggestions.append(["Reworded"])
        XCTAssertEqual(suggestions.prompts, ["Early"])
        suggestions.append(["Early", "Second", "Third"])
        XCTAssertEqual(suggestions.prompts, ["Early", "Second", "Third"])
        suggestions.append(["续写"], application: .init(mode: .continue, generatedFrom: "帮我看一下表格导出"))
        XCTAssertEqual(suggestions.prompts, ["续写"])
        suggestions.append(["改写"], application: .init(mode: .continue, generatedFrom: "帮我看一下表格导出。"))
        XCTAssertEqual(suggestions.prompts, ["续写"])
        suggestions.append(["写通知"], application: .init(mode: .continue, generatedFrom: "准备开会"))
        XCTAssertEqual(suggestions.prompts, ["写通知"])
        suggestions.append(["空框"], application: .init(mode: .append, generatedFrom: ""))
        XCTAssertEqual(suggestions.prompts, ["空框"])
    }

    func testSummonShowsAuthorizationNoticeForSecurityAgentOrSecureInput() {
        let systemWindow = SummonFailure.authorization(frontmostBundle: "com.apple.SecurityAgent", secureInput: false)
        let secureInput = SummonFailure.authorization(frontmostBundle: TargetPolicy.deepSeekHarness, secureInput: true)
        XCTAssertEqual(systemWindow, .authorizationWindow)
        XCTAssertEqual(secureInput, .authorizationWindow)
        XCTAssertNil(SummonFailure.authorization(frontmostBundle: TargetPolicy.deepSeekHarness, secureInput: false))
        XCTAssertEqual(AppText(language: "zh-Hans")(SummonFailure.authorizationWindow.messageKey),
                    "系统授权窗口正在挡住按键，请先处理屏幕上的系统弹窗")
    }

    func testSummonShowsFocusNoticeWhenNoInputIsAvailable() {
        let presentation = SummonPresentation(
            explicit: true, acceptsPaste: false, wasRevealed: false, hasTarget: false,
            sessionChanged: false, destinationChanged: false, hadTarget: false)
        XCTAssertTrue(presentation.showFailure)
        let failure = SummonFailure.unavailableInput(paused: false, permissionsGranted: true, reloading: false)
        XCTAssertEqual(failure, .focusChat)
        XCTAssertEqual(AppText(language: "zh-Hans")(failure.messageKey), "先点一下聊天输入框，再按 Option + 空格")
    }

    func testSummonWatchdogReportsEveryInvisibleHUDAtOneAndAHalfSeconds() {
        let screens = [CGRect(x: 0, y: 0, width: 1200, height: 800), CGRect(x: -800, y: 0, width: 800, height: 600)]
        let secondaryFrame = CGRect(x: -700, y: 120, width: 600, height: 300)
        XCTAssertEqual(SummonWatchdog.delay, 1.5)
        let cases: [(Bool, Bool, CGRect, SummonWatchdog.Reason)] = [
            (false, true, secondaryFrame, .hudHidden),
            (true, false, secondaryFrame, .panelHidden),
            (true, true, secondaryFrame.offsetBy(dx: -1000, dy: 0), .frameOffscreen),
            (true, true, .zero, .frameOffscreen),
        ]
        for (hudVisible, panelVisible, frame, expected) in cases {
            let reason = SummonWatchdog.reason(
                hudVisible: hudVisible, panelVisible: panelVisible, hudFrame: frame, screens: screens)
            XCTAssertEqual(reason, expected)
            XCTAssertEqual(SummonWatchdog.notice(for: reason), .notReady)
        }
        let visible = SummonWatchdog.reason(hudVisible: true, panelVisible: true, hudFrame: secondaryFrame, screens: screens)
        XCTAssertNil(SummonWatchdog.notice(for: visible))
        XCTAssertEqual(AppText(language: "zh-Hans")(SummonFailure.notReady.messageKey), "建议还没准备好，请再按一次")
    }

    func testVerificationChoicesDisappearDuringRefreshAndAfterAnswer() throws {
        let wire = """
            {"statusLine":"Ready","nextPrompts":[],"compactBrief":"","verificationMode":"unsure",
             "verification":{"type":"verification","question":"Which output?","options":["One","Two"]}}
            """
        let brief = try JSONDecoder().decode(Brief.self, from: Data(wire.utf8))
        var context = ContextPolling()
        context.receive(brief)
        XCTAssertEqual(context.verificationForPresentation(typing: false)?.options, ["One", "Two"])
        XCTAssertNil(context.verificationForPresentation(typing: true))
        context.requestFreshDraft("Reworded draft")
        XCTAssertNil(context.verificationForPresentation(typing: false))
        context.requestFreshDraft("Reworded draft", answer: "One")
        XCTAssertNil(context.brief?.verification)
    }

    func testTransientPanelFocusKeepsTheOriginalSummon() {
        let retry = SummonRetry(pid: 42, startedAt: 10)
        let preserved = SummonForeground.pid(frontmost: 99, own: 99, previous: 42, overlayFocused: true)
        XCTAssertEqual(preserved, 42)
        XCTAssertEqual(retry.decision(frontmostPID: preserved, hasFocus: false, now: 10.3, overlayFocused: true), .retry)
        XCTAssertEqual(retry.decision(frontmostPID: preserved, hasFocus: true, now: 10.6, overlayFocused: true), .reveal)
        XCTAssertEqual(retry.decision(frontmostPID: preserved, hasFocus: false, now: 11, overlayFocused: true), .cancel)
        XCTAssertEqual(SummonForeground.pid(frontmost: 99, own: 99, previous: 42, overlayFocused: false), 99)
        XCTAssertEqual(SummonForeground.pid(frontmost: 77, own: 99, previous: 42, overlayFocused: true), 77)
    }

    func testRepeatedNoticeKeepsItsLifetimeAndFollowsTheWindowBottom() throws {
        var lifetime = SummonNoticeLifetime()
        XCTAssertTrue(lifetime.begin("focus"))
        XCTAssertFalse(lifetime.begin("focus"))
        XCTAssertTrue(lifetime.begin("paused"))
        lifetime.end()
        XCTAssertTrue(lifetime.begin("paused"))
        let visible = CGRect(x: 0, y: 0, width: 1200, height: 800)
        let window = CGRect(x: 100, y: 100, width: 900, height: 500)
        let size = CGSize(width: 320, height: 60)
        XCTAssertEqual(SummonNoticePlacement.origin(size: size, window: window, visible: visible), CGPoint(x: 390, y: 112))
        XCTAssertEqual(SummonNoticePlacement.origin(size: size, window: window.offsetBy(dx: 50, dy: 50),
                                                   visible: visible), CGPoint(x: 440, y: 162))
        XCTAssertEqual(SummonNoticePlacement.origin(size: size, window: window.offsetBy(dx: -500, dy: -500),
                                                   visible: visible), CGPoint(x: 12, y: 12))
        let paused = "Prompt Tab is paused. Resume it from the menu bar."
        XCTAssertEqual(SummonFailure.paused.messageKey, paused)
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            XCTAssertTrue(strings[paused]?.isEmpty == false)
        }
    }

    func testFirstPressWaitsForFocusThatArrivesAfter300Milliseconds() {
        let retry = SummonRetry(pid: 42, startedAt: 10)
        for poll in 0...2 {
            let elapsed = Double(poll) * SummonRetry.interval
            XCTAssertEqual(retry.decision(frontmostPID: 42, hasFocus: elapsed >= 0.3, now: 10 + elapsed),
                       poll < 2 ? .retry : .reveal)
        }
        let presentation = SummonPresentation(
            explicit: true, acceptsPaste: true, wasRevealed: false, hasTarget: true,
            sessionChanged: false, destinationChanged: false, hadTarget: true)
        XCTAssertTrue(presentation.revealed)
        XCTAssertFalse(presentation.showFailure)
    }

    func testPendingSummonTimesOutAndCancelsOnFrontmostChange() {
        let retry = SummonRetry(pid: 42, startedAt: 10)
        XCTAssertEqual(retry.decision(frontmostPID: 42, hasFocus: false, now: 10.89), .retry)
        XCTAssertEqual(retry.decision(frontmostPID: 42, hasFocus: false, now: 10.90), .timeout)
        XCTAssertEqual(retry.decision(frontmostPID: 43, hasFocus: true, now: 10.3), .cancel)
        XCTAssertEqual(retry.decision(frontmostPID: nil, hasFocus: false, now: 10.3), .cancel)
        let timeout = SummonPresentation(
            explicit: true, acceptsPaste: false, wasRevealed: false, hasTarget: false,
            sessionChanged: false, destinationChanged: false, hadTarget: false)
        XCTAssertTrue(timeout.showFailure)
        XCTAssertFalse(timeout.revealed)
    }

    func testFirstPressOnNewInputRevealsWithoutHidingForTheSwitch() {
        for sessionChanged in [false, true] {
            let presentation = SummonPresentation(
                explicit: true, acceptsPaste: true, wasRevealed: true, hasTarget: true,
                sessionChanged: sessionChanged, destinationChanged: true, hadTarget: true)
            XCTAssertTrue(presentation.revealed)
            XCTAssertFalse(presentation.hideForSwitch)
        }
        let automatic = SummonPresentation(
            explicit: false, acceptsPaste: true, wasRevealed: true, hasTarget: true,
            sessionChanged: false, destinationChanged: true, hadTarget: true)
        XCTAssertFalse(automatic.revealed)
        XCTAssertTrue(automatic.hideForSwitch)
    }

    func testExplicitSummonClearsDismissalAndKeepsVisibleHUDOpen() {
        for wasRevealed in [false, true] {
            let presentation = SummonPresentation(
                explicit: true, acceptsPaste: true, wasRevealed: wasRevealed, hasTarget: true,
                sessionChanged: false, destinationChanged: false, hadTarget: true)
            XCTAssertTrue(presentation.revealed)
            XCTAssertTrue(presentation.clearDismissal)
            XCTAssertFalse(presentation.hideForSwitch)
        }
    }
    func testAccessibilityGrantRetriesOnceInTheOriginalApplication() {
        var retry = AccessibilityRetry()
        XCTAssertEqual(AccessibilityRetry.interval, 2)
        XCTAssertEqual(AccessibilityRetry.settingsPane.lastPathComponent, "Security.prefPane")
        XCTAssertFalse(retry.isChecking)
        retry.opened(for: 42)
        XCTAssertTrue(retry.isChecking)
        XCTAssertFalse(retry.observed(granted: false))
        XCTAssertFalse(retry.takeRetry(for: 42))
        XCTAssertTrue(retry.observed(granted: true))
        XCTAssertFalse(retry.isChecking)
        XCTAssertFalse(retry.takeRetry(for: 43))
        XCTAssertTrue(retry.takeRetry(for: 42))
        XCTAssertFalse(retry.takeRetry(for: 42))
    }

    func testStarterCardsAppearOnlyOnTheFirstEmptyHUD() throws {
        var guide = WarmupGuide(seen: false)
        XCTAssertFalse(guide.offersCards(draft: nil))
        XCTAssertFalse(guide.offersCards(draft: "已有草稿"))
        XCTAssertTrue(guide.offersCards(draft: ""))
        XCTAssertTrue(guide.presented(cards: true))
        XCTAssertTrue(guide.isShowing)
        XCTAssertFalse(guide.presented(cards: true))
        guide.finish()
        XCTAssertFalse(guide.offersCards(draft: ""))
        XCTAssertFalse(WarmupGuide(seen: true).offersCards(draft: ""))

        let keys = IntentCopy.starters + [IntentCopy.starterTitle, IntentCopy.verify, IntentCopy.accessibility,
            IntentCopy.openAccessibility, IntentCopy.waitingForAccessibility, IntentCopy.settingsFailed,
            IntentCopy.phraseTitle, IntentCopy.phraseQuestion, IntentCopy.phraseSimilarity, IntentCopy.phraseCount]
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            for key in keys { XCTAssertTrue(strings[key]?.isEmpty == false) }
        }
    }

}
