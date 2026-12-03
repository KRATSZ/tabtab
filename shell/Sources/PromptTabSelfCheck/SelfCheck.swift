import Darwin

@main
enum PromptTabSelfCheck {
    static func main() {
        run(
            "ClipboardTests.testRestoresAllItemsAndTypesAfterPaste",
            ClipboardChecks().testRestoresAllItemsAndTypesAfterPaste)
        run(
            "ClipboardTests.testRevalidatesDestinationAfterWritingClipboardForPlainPaste",
            ClipboardChecks().testRevalidatesDestinationAfterWritingClipboardForPlainPaste)
        run(
            "ClipboardTests.testDoesNotOverwriteClipboardChangedByAnotherApp",
            ClipboardChecks().testDoesNotOverwriteClipboardChangedByAnotherApp)
        run(
            "ClipboardTests.testRejectsControlCharactersOrUnreadableClipboardAndRestoresWhenPasteFails",
            ClipboardChecks().testRejectsControlCharactersOrUnreadableClipboardAndRestoresWhenPasteFails)
        run(
            "InputRingBufferTests.testJoinedGraphemesAreTrackedAndDeletedAsOneCharacter",
            InputRingBufferChecks().testJoinedGraphemesAreTrackedAndDeletedAsOneCharacter)
        run("RPCTests.testRequestIsAJSONRPCLine", RPCChecks().testRequestIsAJSONRPCLine)
        run("RPCTests.testDecodesEngineBriefAndRejectsWrongID", RPCChecks().testDecodesEngineBriefAndRejectsWrongID)
        run("RPCTests.testDecodesErrorEnvelope", RPCChecks().testDecodesErrorEnvelope)
        run("RPCTests.testLibrarySearchAndFeedbackWireFields", RPCChecks().testLibrarySearchAndFeedbackWireFields)
        run(
            "RPCTests.testFramerHandlesFragmentedAndBatchedResponses",
            RPCChecks().testFramerHandlesFragmentedAndBatchedResponses)
        run("TargetPolicyTests.testDesktopWhitelistAndOverride", TargetPolicyChecks().testDesktopWhitelistAndOverride)
        run(
            "TargetPolicyTests.testTerminalsOnlyAcceptExactForegroundAgents",
            TargetPolicyChecks().testTerminalsOnlyAcceptExactForegroundAgents)
        run(
            "TargetPolicyTests.testTTYSelectionFailsClosedForAmbiguousWindowsTabsAndGroups",
            TargetPolicyChecks().testTTYSelectionFailsClosedForAmbiguousWindowsTabsAndGroups)
        run(
            "TargetPolicyTests.testTerminalGroupWithVimOrShellIsSilentEvenWithAnAgent",
            TargetPolicyChecks().testTerminalGroupWithVimOrShellIsSilentEvenWithAnAgent)
        run(
            "ContinuationTests.testRingBufferWrapsDeletesAndClearsSingleLine",
            ContinuationChecks().testRingBufferWrapsDeletesAndClearsSingleLine)
        run(
            "ContinuationTests.testSilentShellsAndSecureFocusNeverRecordOrInterceptTab",
            ContinuationChecks().testSilentShellsAndSecureFocusNeverRecordOrInterceptTab)
        run(
            "ContinuationTests.testReturnEscapeBackspaceAndDestinationChanges",
            ContinuationChecks().testReturnEscapeBackspaceAndDestinationChanges)
        run(
            "ContinuationTests.testDebouncesCancelsAndIgnoresStaleReplies",
            ContinuationChecks().testDebouncesCancelsAndIgnoresStaleReplies)
        run(
            "ContinuationTests.testInputMethodAndDisabledTapsPassThroughAndDiscardTrackedInput",
            ContinuationChecks().testInputMethodAndDisabledTapsPassThroughAndDiscardTrackedInput)
        run("HUDShortcutChecks.testOptionArrowsCycleVisibleSuggestions",
            HUDShortcutChecks().testOptionArrowsCycleVisibleSuggestions)
        run("HUDShortcutChecks.testOptionTabPrefersHighlightedSuggestion",
            HUDShortcutChecks().testOptionTabPrefersHighlightedSuggestion)
        run("HUDShortcutChecks.testInputMethodShortcutsAndSecureTarget",
            HUDShortcutChecks().testInputMethodShortcutsAndSecureTarget)
        run("HUDPlacementTests.testHUDAnchorsAboveFocusedInput",
            HUDAnchorChecks().testHUDAnchorsAboveFocusedInput)
        run("HUDPlacementTests.testHUDFlipsBelowInputWhenThereIsNoRoomAbove",
            HUDAnchorChecks().testHUDFlipsBelowInputWhenThereIsNoRoomAbove)
        run("HUDPlacementTests.testMissingAnchorKeepsWindowBottomPlacement",
            HUDAnchorChecks().testMissingAnchorKeepsWindowBottomPlacement)
        run("LibraryTests.testTriggersOnlyAtStartOrAfterSpace", LibraryChecks().testTriggersOnlyAtStartOrAfterSpace)
        run(
            "LibraryTests.testListSwallowsNavigationOnlyWhenDisplayedAndRecordsDismissal",
            LibraryChecks().testListSwallowsNavigationOnlyWhenDisplayedAndRecordsDismissal)
        run(
            "LibraryTests.testReplacementCountsRingCharactersAndRecordsAdoptionAndEdit",
            LibraryChecks().testReplacementCountsRingCharactersAndRecordsAdoptionAndEdit)
        run(
            "LibraryTests.testInactiveTerminalsAndSecureFieldsStaySilentEvenWithAStaleReply",
            LibraryChecks().testInactiveTerminalsAndSecureFieldsStaySilentEvenWithAStaleReply)
        run(
            "LibraryTests.testReplacementWritesClipboardBeforeDeletingAndRejectsStaleDestination",
            LibraryChecks().testReplacementWritesClipboardBeforeDeletingAndRejectsStaleDestination)
        print("\(passedCases) passed, \(failedCases) failed")
        if failedCases != 0 { exit(EXIT_FAILURE) }
    }
}
