import PromptTab

@MainActor
struct AdvisorChecks {
    func testMatchedThreadAtoBtoARestoresOnlyA() { checkTrue(AdvisorRegression.matchedThreadAtoBtoARestoresOnlyA()) }
    func testSameNameDifferentThreadDoesNotRestore() { checkTrue(AdvisorRegression.sameNameDoesNotRestore()) }
    func testUnmatchedThreadCanContinueInWindowButNeverAcrossReopen() {
        checkTrue(AdvisorRegression.unmatchedStaysInWindowOnly())
    }
    func testPurePunctuationCannotBeSuggested() { checkTrue(AdvisorRegression.punctuationIsNotSuggestion()) }
    func testSuggestionSafetySeparatesCopyFromFill() {
        checkTrue(AdvisorRegression.suggestionSafetySeparatesCopyFromFill())
    }
    func testPreparingAnotherThreadInvalidatesOldTurn() { checkTrue(AdvisorRegression.lateResultIsIgnored()) }
    func testSameNameRoundTripRestoresByThreadId() {
        checkTrue(AdvisorRegression.sameNameRoundTripRestoresByThreadId())
    }
    func testSuspendedJudgmentRestoresReplyWithoutOldSummary() {
        checkTrue(AdvisorRegression.suspendedJudgmentRestoresReplyWithoutOldSummary())
    }
    func testCloudJudgmentRestoresOneDecision() {
        checkTrue(AdvisorRegression.cloudJudgmentRestoresOneDecision())
    }
    func testChangedEvidenceDoesNotRestoreStaleReply() {
        checkTrue(AdvisorRegression.changedEvidenceDoesNotRestoreStaleReply())
    }
    func testStaleExchangesStayOutOfNewHistory() {
        checkTrue(AdvisorRegression.staleExchangesStayOutOfNewHistory())
    }
    func testCurrentQuestionWinsOverCachedJudgment() {
        checkTrue(AdvisorRegression.currentQuestionWinsOverCachedJudgment())
    }
    func testAdvisorRequestCarriesDraftFlagOnly() {
        checkTrue(AdvisorRegression.advisorRequestCarriesDraftFlagOnly())
    }
    func testAdvisorRequestPortfolioIsExplicit() {
        checkTrue(AdvisorRegression.advisorRequestPortfolioIsExplicit())
    }
    func testManualSwitchRestoresAfterProjectBrief() {
        checkTrue(AdvisorRegression.manualSwitchRestoresAfterProjectBrief())
    }
    func testStaleFillOffersAreRejected() { checkTrue(AdvisorRegression.staleFillOffersAreRejected()) }
    func testFillCoordinatorGuardsStartAndText() {
        checkTrue(AdvisorRegression.fillCoordinatorGuardsStartAndText())
    }
    func testFillCoordinatorGuardsReadback() {
        checkTrue(AdvisorRegression.fillCoordinatorGuardsReadback())
    }
    func testCodexUnmatchedIsCopyOnly() { checkTrue(AdvisorRegression.codexUnmatchedIsCopyOnly()) }
    func testSummaryHidesGenericReasonButKeepsConcreteHold() {
        checkTrue(AdvisorRegression.summaryHidesGenericReasonButKeepsConcreteHold())
    }
    func testThreadFingerprintGuardsRestoration() {
        checkTrue(AdvisorRegression.threadFingerprintGuardsRestoration())
    }
    func testAdvisorReportDecodesThreadFingerprint() {
        checkTrue(AdvisorRegression.advisorReportDecodesThreadFingerprint())
    }
    func testAdvisorReportDecodesPortfolioFingerprint() {
        checkTrue(AdvisorRegression.advisorReportDecodesPortfolioFingerprint())
    }
    func testSameThreadIdAcrossHostsDoesNotRestore() {
        checkTrue(AdvisorRegression.sameThreadIdAcrossHostsDoesNotRestore())
    }
    func testDeepSeekFingerprintGuardsRestoration() {
        checkTrue(AdvisorRegression.deepSeekFingerprintGuardsRestoration())
    }
    func testChangedPortfolioFingerprintDropsOldJudgmentAndHistory() {
        checkTrue(AdvisorRegression.changedPortfolioFingerprintDropsOldJudgmentAndHistory())
    }
    func testSamePortfolioFingerprintReusesJudgment() {
        checkTrue(AdvisorRegression.samePortfolioFingerprintReusesJudgment())
    }
    func testPortfolioHistoryStaysLocalWhenDisabled() {
        checkTrue(AdvisorRegression.portfolioHistoryStaysLocalWhenDisabled())
    }
    func testPortfolioAnswerWithoutBasisDoesNotRestoreWhenDisabled() {
        checkTrue(AdvisorRegression.portfolioAnswerWithoutBasisDoesNotRestoreWhenDisabled())
    }
    func testQuickAcceptPastesSuggestionOnce() throws {
        try AdvisorFillChecks().testQuickAcceptPastesSuggestionOnce()
    }

}
