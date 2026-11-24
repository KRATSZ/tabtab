import Darwin

@main
enum PromptTabSelfCheck {
    static func main() {
        run("ClipboardTests.testRestoresAllItemsAndTypesAfterPaste", ClipboardChecks().testRestoresAllItemsAndTypesAfterPaste)
        run("ClipboardTests.testDoesNotOverwriteClipboardChangedByAnotherApp", ClipboardChecks().testDoesNotOverwriteClipboardChangedByAnotherApp)
        run("ClipboardTests.testRejectsControlCharactersOrUnreadableClipboardAndRestoresWhenPasteFails", ClipboardChecks().testRejectsControlCharactersOrUnreadableClipboardAndRestoresWhenPasteFails)
        run("InputRingBufferTests.testAppendReadAndResetInterface", InputRingBufferChecks().testAppendReadAndResetInterface)
        run("RPCTests.testRequestIsAJSONRPCLine", RPCChecks().testRequestIsAJSONRPCLine)
        run("RPCTests.testDecodesEngineBriefAndRejectsWrongID", RPCChecks().testDecodesEngineBriefAndRejectsWrongID)
        run("RPCTests.testDecodesErrorEnvelope", RPCChecks().testDecodesErrorEnvelope)
        run("RPCTests.testFramerHandlesFragmentedAndBatchedResponses", RPCChecks().testFramerHandlesFragmentedAndBatchedResponses)
        run("TargetPolicyTests.testDesktopWhitelistAndOverride", TargetPolicyChecks().testDesktopWhitelistAndOverride)
        run("TargetPolicyTests.testTerminalsOnlyAcceptExactForegroundAgents", TargetPolicyChecks().testTerminalsOnlyAcceptExactForegroundAgents)
        run("TargetPolicyTests.testTTYSelectionFailsClosedForAmbiguousWindowsTabsAndGroups", TargetPolicyChecks().testTTYSelectionFailsClosedForAmbiguousWindowsTabsAndGroups)
        run("TargetPolicyTests.testTerminalGroupWithVimOrShellIsSilentEvenWithAnAgent", TargetPolicyChecks().testTerminalGroupWithVimOrShellIsSilentEvenWithAnAgent)
        print("\(passedCases) passed, \(failedCases) failed")
        if failedCases != 0 { exit(EXIT_FAILURE) }
    }
}
