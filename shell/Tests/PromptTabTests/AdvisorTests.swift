import ApplicationServices
import Darwin
import XCTest

@testable import PromptTab

@MainActor
final class AdvisorTests: XCTestCase {
    private func report(status: String, thread: String?, answer: String? = nil, reply: String = "先核对结果。",
                        basis: String? = nil, fingerprint: String? = nil) -> AdvisorReport {
        AdvisorReport(
            projectTitle: "项目", reply: reply, replyWhy: "有直接依据", cards: [], revision: "r1",
            vision: "减少漏读", progress: "原型已交付", model: "本地", next: "试读", reason: "先验证风险",
            available: false, steps: [], suggestedSteps: [], map: nil,
            notes: .init(vision: "减少漏读", decisions: ""), evidence: [], answer: answer,
            basis: basis, source: nil, currentStage: nil, asOf: nil, analyzed: answer != nil,
            failed: false, nextSource: "local", replySource: "local", proposal: nil,
            threadStatus: status, threadNote: nil, threadId: thread, threadFingerprint: fingerprint)
    }

    private func session(_ path: String, _ key: String?) -> AdvisorSession {
        AdvisorSession(path: path, key: key, title: key == nil ? "同名窗口" : nil, app: "com.openai.codex")
    }

    func testSessionCardDisplay() { XCTAssertTrue(AdvisorRegression.sessionCardDisplay()) }
    func testSessionCardIsolation() { XCTAssertTrue(AdvisorRegression.sessionCardIsolation()) }

    func testMatchedThreadAtoBtoARestoresOnlyA() {
        let model = AdvisorModel()
        model.path = "/A"; model.session = session("/A", "codex|A")
        model.displayForTesting(report(status: "matched", thread: "A", answer: "A答"), prompt: "判断A")
        model.question = "A待发"; model.suspend()
        model.prepare(path: "/B", session: session("/B", "codex|B")); model.path = "/B"
        model.displayForTesting(report(status: "matched", thread: "B", answer: "B答"), prompt: "判断B")
        model.question = "B待发"; model.suspend()
        model.prepare(path: "/A", session: session("/A", "codex|A")); model.path = "/A"
        model.displayForTesting(report(status: "matched", thread: "A"))
        XCTAssertEqual(model.question, "A待发")
        XCTAssertEqual(model.exchanges.count, 1)
        XCTAssertEqual(model.exchanges.first?.reply, "A答")
    }

    func testSameNameDifferentThreadDoesNotRestore() {
        let model = AdvisorModel()
        let sameName = session("/A", "codex|same-title")
        model.path = "/A"; model.session = sameName
        model.displayForTesting(report(status: "matched", thread: "thread-a", answer: "旧答"), prompt: "旧问题")
        model.question = "旧待发"; model.suspend()
        model.prepare(path: "/A", session: sameName); model.path = "/A"
        model.displayForTesting(report(status: "matched", thread: "thread-b"))
        XCTAssertTrue(model.exchanges.isEmpty)
        XCTAssertEqual(model.question, "")
        XCTAssertNil(model.last)
    }

    func testChangedCodexFingerprintDoesNotRestoreOldExchange() {
        let model = AdvisorModel()
        let a = session("/A", "codex|same-thread")
        model.path = "/A"; model.session = a
        model.displayForTesting(report(status: "matched", thread: "same-thread", answer: "旧答",
                                       fingerprint: "old"), prompt: AdvisorModel.judgment)
        model.suspend()
        model.prepare(path: "/A", session: a); model.path = "/A"
        model.displayForTesting(report(status: "matched", thread: "same-thread",
                                       fingerprint: "new"))
        XCTAssertTrue(model.outdated)
        XCTAssertEqual(model.exchanges.first?.reply, "旧答")
        XCTAssertTrue(model.requestHistoryForTesting("新问题").isEmpty)
        XCTAssertFalse(model.showDecision)
    }

    func testPortfolioBasisShowsAttributableSource() {
        let value = report(status: "matched", thread: "A", basis: "历史证据 P1 · agentdecision · 2026-11-16")
        XCTAssertEqual(AdvisorView.portfolioSourceLabel(value), "跨对话依据 · agentdecision · 2026-11-16")
        XCTAssertNil(AdvisorView.portfolioSourceLabel(report(status: "matched", thread: "A")))
    }

    func testUnmatchedThreadCanContinueInWindowButNeverAcrossReopen() {
        let model = AdvisorModel()
        let unknown = session("/A", nil)
        model.prepare(path: "/A", session: unknown); model.path = "/A"
        model.displayForTesting(report(status: "unmatched", thread: nil, answer: "答一"), prompt: "问题一")
        model.displayForTesting(report(status: "unmatched", thread: nil, answer: "答二"), prompt: "问题二")
        XCTAssertEqual(model.exchanges.count, 2)
        model.prepare(path: "/A", session: unknown); model.path = "/A"
        model.displayForTesting(report(status: "unmatched", thread: nil))
        XCTAssertTrue(model.exchanges.isEmpty)
        XCTAssertEqual(model.question, "")
    }

    func testPurePunctuationCannotBeSuggested() {
        let model = AdvisorModel()
        model.path = "/A"; model.attachedPath = "/A"
        model.report = report(status: "project", thread: nil, reply: "，。")
        XCTAssertNil(model.suggestion)
        model.hasPrefix = true; model.alternatives = ["……"]
        XCTAssertNil(model.suggestion)
    }

    func testPreparingAnotherThreadInvalidatesOldTurn() {
        let model = AdvisorModel()
        model.path = "/A"; model.session = session("/A", "codex|A")
        model.displayForTesting(report(status: "matched", thread: "A", answer: "旧答"), prompt: "旧问题")
        model.prepare(path: "/B", session: session("/B", "codex|B")); model.path = "/B"
        model.displayForTesting(report(status: "matched", thread: "A", answer: "迟到结果"), requestPath: "/A")
        XCTAssertTrue(model.exchanges.isEmpty)
        XCTAssertEqual(model.question, "")
    }

    func testSameNameMenuRoundTripRequiresReattachment() {
        let model = AdvisorModel()
        let sameName = session("/A", "codex|same-title")
        model.path = "/A"; model.session = sameName
        model.displayForTesting(report(status: "matched", thread: "thread-a", answer: "A答"), prompt: "A问题")
        model.question = "A待发"
        model.select("/B")
        model.displayForTesting(report(status: "matched", thread: "thread-b", answer: "B答"), prompt: "B问题")
        model.question = "B待发"
        model.select("/A")
        model.displayForTesting(report(status: "matched", thread: "thread-a"))
        XCTAssertNil(model.session)
        XCTAssertTrue(model.question.isEmpty && model.exchanges.isEmpty)
        XCTAssertNil(model.sessionCard)
        // Only a freshly attached, verified window may restore the suspended discussion.
        model.prepare(path: "/A", session: sameName)
        model.displayForTesting(report(status: "matched", thread: "thread-a"))
        XCTAssertEqual(model.question, "A待发")
        XCTAssertEqual(model.exchanges.first?.reply, "A答")
    }

    func testSuspendedJudgmentRestoresReplyWithoutOldSummary() {
        XCTAssertTrue(AdvisorRegression.suspendedJudgmentRestoresReplyWithoutOldSummary())
    }

    func testCloudJudgmentRestoresOneDecision() {
        XCTAssertTrue(AdvisorRegression.cloudJudgmentRestoresOneDecision())
    }

    func testDecisionAnswerReviewRequiresFreshCurrentExchange() {
        XCTAssertTrue(AdvisorRegression.decisionAnswerReviewRequiresFreshCurrentExchange())
    }

    func testChangedEvidenceDoesNotRestoreStaleReply() {
        XCTAssertTrue(AdvisorRegression.changedEvidenceDoesNotRestoreStaleReply())
    }

    func testStaleExchangesStayOutOfNewHistory() {
        XCTAssertTrue(AdvisorRegression.staleExchangesStayOutOfNewHistory())
    }

    func testCurrentQuestionWinsOverCachedJudgment() {
        XCTAssertTrue(AdvisorRegression.currentQuestionWinsOverCachedJudgment())
    }

    func testAdvisorRequestCarriesDraftFlagOnly() {
        XCTAssertTrue(AdvisorRegression.advisorRequestCarriesDraftFlagOnly())
    }

    func testAdvisorRequestPortfolioIsExplicit() {
        XCTAssertTrue(AdvisorRegression.advisorRequestPortfolioIsExplicit())
    }

    func testAdvisorReportDecodesPortfolioFingerprint() {
        XCTAssertTrue(AdvisorRegression.advisorReportDecodesPortfolioFingerprint())
    }

    func testProjectBriefRequiresReattachmentBeforeRestoring() {
        let model = AdvisorModel()
        let a = session("/A", "codex|A")
        model.path = "/A"; model.session = a
        model.displayForTesting(report(status: "matched", thread: "A", answer: "A答"), prompt: "A问题")
        model.question = "A待发"
        model.select("/B")
        model.displayForTesting(report(status: "project", thread: nil))
        model.select("/A")
        model.displayForTesting(report(status: "matched", thread: "A"))
        XCTAssertNil(model.session)
        XCTAssertTrue(model.question.isEmpty && model.exchanges.isEmpty)
        XCTAssertNil(model.sessionCard)
        // Only a freshly attached, verified window may restore the suspended discussion.
        model.prepare(path: "/A", session: a)
        model.displayForTesting(report(status: "matched", thread: "A"))
        XCTAssertEqual(model.question, "A待发")
        XCTAssertEqual(model.exchanges.first?.reply, "A答")
    }

    func testStaleFillOffersAreRejected() {
        let element = AXUIElementCreateApplication(getpid())
        let target = ActiveTarget(
            pid: getpid(), window: element, focus: nil, repo: "/A", frame: .zero,
            acceptsPaste: true, secureInput: false, terminalSession: nil,
            repositorySource: .session, appBundle: TargetPolicy.codex,
            windowTitle: "同一窗口", sessionTitle: "同一窗口", sessionKey: "codex|thread-a")
        let before = DraftSnapshot(text: "原文", selection: NSRange(location: 2, length: 0))
        let first = UUID()
        let offer = AdvisorWindow.FillOffer(windowID: first, target: target, baseline: before,
                                            suggestion: "建议", appendingDecision: false)
        XCTAssertTrue(offer.matches(windowID: first, target: target, baseline: before, suggestion: "建议",
                                    appendingDecision: false, identityKnown: true))
        XCTAssertFalse(offer.matches(windowID: UUID(), target: target, baseline: before, suggestion: "建议",
                                     appendingDecision: false, identityKnown: true))
        XCTAssertFalse(offer.matches(windowID: first, target: target, baseline: before, suggestion: "建议",
                                     appendingDecision: false, identityKnown: false))
        XCTAssertFalse(offer.matches(windowID: first, target: target,
                                     baseline: DraftSnapshot(text: "已改", selection: before.selection), suggestion: "建议",
                                     appendingDecision: false, identityKnown: true))
        XCTAssertFalse(offer.matches(windowID: first, target: target, baseline: before, suggestion: "建议",
                                     appendingDecision: false, contextKey: "new-turn", identityKnown: true))
    }

    func testCodexUnmatchedIsCopyOnly() {
        let model = AdvisorModel()
        model.path = "/A"
        model.attachedPath = "/A"
        model.attachedIdentityKnown = true
        model.session = session("/A", "codex|same-title")
        model.report = report(status: "unmatched", thread: nil)
        XCTAssertFalse(model.canFill)
        model.report = report(status: "matched", thread: "thread-a")
        XCTAssertTrue(model.canFill)
    }

    func testSameThreadIdAcrossHostsDoesNotRestore() {
        XCTAssertTrue(AdvisorRegression.sameThreadIdAcrossHostsDoesNotRestore())
    }

    func testDeepSeekFingerprintGuardsRestoration() {
        XCTAssertTrue(AdvisorRegression.deepSeekFingerprintGuardsRestoration())
    }

    func testChangedPortfolioFingerprintDropsOldJudgmentAndHistory() {
        XCTAssertTrue(AdvisorRegression.changedPortfolioFingerprintDropsOldJudgmentAndHistory())
    }

    func testSamePortfolioFingerprintReusesJudgment() {
        XCTAssertTrue(AdvisorRegression.samePortfolioFingerprintReusesJudgment())
    }

    func testPortfolioHistoryStaysLocalWhenDisabled() {
        XCTAssertTrue(AdvisorRegression.portfolioHistoryStaysLocalWhenDisabled())
    }

    func testPortfolioAnswerWithoutBasisDoesNotRestoreWhenDisabled() {
        XCTAssertTrue(AdvisorRegression.portfolioAnswerWithoutBasisDoesNotRestoreWhenDisabled())
    }

    func testSuggestionSafetySeparatesCopyFromFill() {
        XCTAssertFalse(AdvisorModel.isDisplayableSuggestion("\u{0301}"))
        XCTAssertFalse(AdvisorModel.isDisplayableSuggestion("\n\t"))
        XCTAssertTrue(AdvisorModel.isDisplayableSuggestion("核对结果"))
        XCTAssertTrue(AdvisorModel.isFillableSuggestion("核对结果"))
        XCTAssertTrue(AdvisorModel.isFillableSuggestion("Check the CSV export"))
        XCTAssertTrue(AdvisorModel.isFillableSuggestion("先检查 CSV 导出 3 次"))
        XCTAssertTrue(AdvisorModel.isFillableSuggestion("e\u{0301}"))
        XCTAssertTrue(AdvisorModel.isDisplayableSuggestion("核对\n结果"))
        XCTAssertFalse(AdvisorModel.isFillableSuggestion("核对\n结果"))
        let model = AdvisorModel()
        model.path = "/A"; model.attachedPath = "/A"; model.attachedIdentityKnown = true
        model.session = session("/A", "codex|A")
        model.report = report(status: "matched", thread: "A", reply: "核对\n结果")
        XCTAssertEqual(model.suggestion, "核对\n结果")
        XCTAssertFalse(model.canFill)
    }
}
