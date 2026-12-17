import Darwin
import Foundation

@main
enum PromptTabSelfCheck {
    @MainActor
    static func main() {
        // AppLifecycleTests
        run("testPermissionPollingNeverRequestsAccess", AppLifecycleTests().testPermissionPollingNeverRequestsAccess)
        run("testOpeningSettingsRequestsOnlyTheSelectedMissingPermissionFirst", AppLifecycleTests().testOpeningSettingsRequestsOnlyTheSelectedMissingPermissionFirst)
        run("testOpeningSettingsWithGrantedPermissionSkipsRequestAndStillOpensPane", AppLifecycleTests().testOpeningSettingsWithGrantedPermissionSkipsRequestAndStillOpensPane)
        runAsync("testMainMenuHasAppOnlySettingsAndWindowCloseShortcuts", AppLifecycleTests().testMainMenuHasAppOnlySettingsAndWindowCloseShortcuts)
        runAsync("testMainMenuHandlesCommandQ", AppLifecycleTests().testMainMenuHandlesCommandQ)
        runAsync("testConfigurationSyntaxErrorAppearsInMenuWithRepairAction", AppLifecycleTests().testConfigurationSyntaxErrorAppearsInMenuWithRepairAction)
        runAsync("testChineseMenuOnlyOffersTheCardPermissionsSettingsAndQuit", AppLifecycleTests().testChineseMenuOnlyOffersTheCardPermissionsSettingsAndQuit)
        // CardTests
        run("testSummonDefaultsToOptionTab", CardTests().testSummonDefaultsToOptionTab)
        run("testCardsAndNotesStayInTheirOwnAppWithoutInputFocus", CardTests().testCardsAndNotesStayInTheirOwnAppWithoutInputFocus)
        run("testCodexWorkspaceIndex", CardTests().testCodexWorkspaceIndex)
        run("testSessionCardDisplay", CardTests().testSessionCardDisplay)
        run("testRequestContract", CardTests().testRequestContract)
        run("testSessionCardIsolation", CardTests().testSessionCardIsolation)
        run("testUnavailableKeepsMatchedNote", CardTests().testUnavailableKeepsMatchedNote)
        run("testWrongSessionCannotReplaceLockedNote", CardTests().testWrongSessionCannotReplaceLockedNote)
        run("testSwitchFlushesOldNote", CardTests().testSwitchFlushesOldNote)
        run("testLateReadIsIgnored", CardTests().testLateReadIsIgnored)
        run("testRefreshWaitsForLatestSave", CardTests().testRefreshWaitsForLatestSave)
        run("testEditWinsAfterSaveDuringRefresh", CardTests().testEditWinsAfterSaveDuringRefresh)
        run("testRapidReopenKeepsNewerWrite", CardTests().testRapidReopenKeepsNewerWrite)
        run("testFailedSavePreventsRefreshAndCanRetry", CardTests().testFailedSavePreventsRefreshAndCanRetry)
        run("testQuitDrainsHiddenAndVisibleWrites", CardTests().testQuitDrainsHiddenAndVisibleWrites)
        run("testNoteByteLimit", CardTests().testNoteByteLimit)
        run("testDebouncedNoteSave", CardTests().testDebouncedNoteSave)
        run("testNoteRoundTripWithLocalEngine", CardTests().testNoteRoundTripWithLocalEngine)
        run("testPlacementUsesInputOrLowerRight", CardTests().testPlacementUsesInputOrLowerRight)
        run("testEscapeProtectsComposition", CardTests().testEscapeProtectsComposition)
        // DesktopWorkspacesTests
        runWorkspace("testDirectRepoAcceptsAnExplicitPlainDirectoryWithoutGit") { try $0.testDirectRepoAcceptsAnExplicitPlainDirectoryWithoutGit() }
        runWorkspace("testCodexUsesNamesInsideOneWorkspaceButNeverGuessesBetweenProjects") { try $0.testCodexUsesNamesInsideOneWorkspaceButNeverGuessesBetweenProjects() }
        runWorkspace("testCodexIgnoresArchivedSubagentExecAndAttachedThreads") { try $0.testCodexIgnoresArchivedSubagentExecAndAttachedThreads() }
        runWorkspace("testHarnessResolvesTheWholeSessionTitleThroughWorkspaceMembership") { try $0.testHarnessResolvesTheWholeSessionTitleThroughWorkspaceMembership() }
        runWorkspace("testHarnessSessionTitleIsSilentForConflictingWorkingDirectories") { try $0.testHarnessSessionTitleIsSilentForConflictingWorkingDirectories() }
        runWorkspace("testHarnessSkipsArchivedSessionsAndDamagedSidecars") { try $0.testHarnessSkipsArchivedSessionsAndDamagedSidecars() }
        runWorkspace("testHarnessMapsSessionTitlesToDirectoriesWithoutGit") { try $0.testHarnessMapsSessionTitlesToDirectoriesWithoutGit() }
        runWorkspace("testHarnessKeepsTwoTitlesInOneWorkspaceOnTheSameRepository") { try $0.testHarnessKeepsTwoTitlesInOneWorkspaceOnTheSameRepository() }
        runWorkspace("testHarnessMatchesSessionsMissingFromSessionIdsThroughNestedDirectories") { try $0.testHarnessMatchesSessionsMissingFromSessionIdsThroughNestedDirectories() }
        runWorkspace("testHarnessDoesNotGuessTitlesWithoutSidecars") { try $0.testHarnessDoesNotGuessTitlesWithoutSidecars() }
        runWorkspace("testHarnessRejectsBroadWorkingDirectories") { try $0.testHarnessRejectsBroadWorkingDirectories() }
        runWorkspace("testHarnessTreatsOneTitleInTwoWorkspacesAsAmbiguous") { try $0.testHarnessTreatsOneTitleInTwoWorkspacesAsAmbiguous() }
        // ElectronAccessibilityTests
        run("testEnhancedAccessibilityTracksLaunchResetExitAndRestore", ElectronAccessibilityTests().testEnhancedAccessibilityTracksLaunchResetExitAndRestore)
        // EngineIntegrationTests
        runAsync("testSettingsConnectionWithLocalHTTPMock", EngineIntegrationTests().testSettingsConnectionWithLocalHTTPMock)
        runAsync("testHealthDistinguishesEngineStartupFromFailure", EngineIntegrationTests().testHealthDistinguishesEngineStartupFromFailure)
        runAsync("testStopCancelsPendingRestart", EngineIntegrationTests().testStopCancelsPendingRestart)
        runAsync("testMenuQuitKeepsMainRunLoopResponsiveAndForcesStalledEngineToExit", EngineIntegrationTests().testMenuQuitKeepsMainRunLoopResponsiveAndForcesStalledEngineToExit)
        runAsync("testEngineAutomaticallyRestartsAfterSIGKILLWithoutAnRPCRequest", EngineIntegrationTests().testEngineAutomaticallyRestartsAfterSIGKILLWithoutAnRPCRequest)
        runAsync("testIncompleteSwiftResponseHasATotalDeadline", EngineIntegrationTests().testIncompleteSwiftResponseHasATotalDeadline)
        // RPCTests
        run("testRequestIsAJSONRPCLine", RPCTests().testRequestIsAJSONRPCLine)
        run("testDecodesHealthAndRejectsWrongID", RPCTests().testDecodesHealthAndRejectsWrongID)
        run("testDecodesErrorEnvelope", RPCTests().testDecodesErrorEnvelope)
        run("testFramerHandlesFragmentedAndBatchedResponses", RPCTests().testFramerHandlesFragmentedAndBatchedResponses)
        // SettingsKeychainTests
        run("testBlockedStartupReturnsOfflineAndOnlyChangedKeyRequestsRestart", SettingsKeychainTests().testBlockedStartupReturnsOfflineAndOnlyChangedKeyRequestsRestart)
        run("testReadFailureShowsOfflineStatusAndSettingsIssue", SettingsKeychainTests().testReadFailureShowsOfflineStatusAndSettingsIssue)
        run("testAddressChangeDropsBlockedResultAndKeepsReadsSerial", SettingsKeychainTests().testAddressChangeDropsBlockedResultAndKeepsReadsSerial)
        run("testEnvironmentKeySkipsReadingAndMigration", SettingsKeychainTests().testEnvironmentKeySkipsReadingAndMigration)
        run("testInvalidAddressSkipsReadingAndMigration", SettingsKeychainTests().testInvalidAddressSkipsReadingAndMigration)
        run("testLegacyMigrationRunsInBackgroundAndUsesTheSameRead", SettingsKeychainTests().testLegacyMigrationRunsInBackgroundAndUsesTheSameRead)
        run("testKeySaveReturnsWhileBlockedAndCanReplacePendingRead", SettingsKeychainTests().testKeySaveReturnsWhileBlockedAndCanReplacePendingRead)
        run("testStoppingDropsPendingCredentialWorkWithoutWaiting", SettingsKeychainTests().testStoppingDropsPendingCredentialWorkWithoutWaiting)
        run("testKeychainStatusCopyExistsInAllThreeLanguages", SettingsKeychainTests().testKeychainStatusCopyExistsInAllThreeLanguages)
        // SettingsTests
        run("testSettingsPersistAndKeepExistingConfigFields", SettingsTests().testSettingsPersistAndKeepExistingConfigFields)
        run("testKeyMigrationCreatesRedactedBackupBeforeWritingAndIsIdempotent", SettingsTests().testKeyMigrationCreatesRedactedBackupBeforeWritingAndIsIdempotent)
        run("testMigrationFailurePreservesTheOriginalAndRetries", SettingsTests().testMigrationFailurePreservesTheOriginalAndRetries)
        run("testProviderPresetsSelectOneModelAndSeparateKeys", SettingsTests().testProviderPresetsSelectOneModelAndSeparateKeys)
        run("testGuideIsClaimedOnceAcrossStoreInstances", SettingsTests().testGuideIsClaimedOnceAcrossStoreInstances)
        run("testEveryLocalizedKeyAndFormatExistsInAllThreeLanguages", SettingsTests().testEveryLocalizedKeyAndFormatExistsInAllThreeLanguages)
        run("testPermissionInstructionsAndActionsAreLocalized", SettingsTests().testPermissionInstructionsAndActionsAreLocalized)
        print("\(passedCases) passed, \(failedCases) failed")
        if failedCases != 0 { exit(EXIT_FAILURE) }
    }

    private static func runWorkspace(_ name: String, _ body: (DesktopWorkspacesTests) throws -> Void) {
        run(name) {
            let fixture = DesktopWorkspacesTests()
            try fixture.setUpWithError()
            defer { try? fixture.tearDownWithError() }
            try body(fixture)
        }
    }
}
