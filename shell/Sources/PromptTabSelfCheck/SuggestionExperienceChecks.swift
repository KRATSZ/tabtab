import PromptTab

struct SuggestionExperienceChecks {
    func testGuideMenuAndSummonCopyExistsInThreeLanguages() throws {
        let manual = GuideCopy.steps(for: .manual, numberShortcuts: true)
        let automatic = GuideCopy.steps(for: .automatic, numberShortcuts: true)
        let clickOnly = GuideCopy.steps(for: .manual, numberShortcuts: false)
        checkEqual(manual.count, 4)
        checkEqual(automatic.count, 3)
        checkEqual(manual[1], "Press Option + Space to open suggestions.")
        checkEqual(automatic.first, "Click the AI chat input to see suggestions automatically.")
        checkEqual(clickOnly[2], "Click a suggestion to add it to your draft.")
        let keys = Set(manual + automatic + clickOnly + SuggestionStatus.allCases.map(\.rawValue) + [
            GuideCopy.title, ShortcutMode.coexist.labelKey, ShortcutMode.exclusive.labelKey,
            "Retry Suggestions", "Getting suggestions ready…",
            "With suggestions open, these keys are reserved. This switch controls whether they add a suggestion.",
            try unwrap(SummonFailure.focusChat.messageKey), try unwrap(SummonFailure.permissions.messageKey),
        ])
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            for key in keys {
                guard let translation = strings[key] else {
                    recordFailure("Missing \(language): \(key)")
                    continue
                }
                checkFalse(translation.isEmpty)
                checkEqual(AppText(language: language)(key), translation)
            }
        }
    }

    func testSummonFailureGuidesSupportedChatAndMissingPermissions() {
        let policy = TargetPolicy(desktopBundles: TargetPolicy.desktopDefaults.union(["fixture.chat"]))
        for bundle in [TargetPolicy.codex, TargetPolicy.deepSeekHarness, TargetPolicy.devin, "fixture.chat"] {
            checkEqual(policy.summonFailure(bundle: bundle, permissionsGranted: true, canGuide: true), .focusChat)
        }
        for bundle in [nil, "com.apple.TextEdit", "com.apple.Terminal"] {
            checkEqual(policy.summonFailure(bundle: bundle, permissionsGranted: true, canGuide: true), .icon)
        }
        checkEqual(policy.summonFailure(bundle: TargetPolicy.codex, permissionsGranted: true, canGuide: false), .icon)
        checkEqual(policy.summonFailure(bundle: TargetPolicy.codex, permissionsGranted: false, canGuide: false), .permissions)
        checkEqual(policy.summonFailure(bundle: "com.apple.TextEdit", permissionsGranted: false, canGuide: false), .permissions)
    }
}
