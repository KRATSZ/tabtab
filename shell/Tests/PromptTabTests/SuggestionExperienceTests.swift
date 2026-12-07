import XCTest

@testable import PromptTab

final class SuggestionExperienceTests: XCTestCase {
    func testGuideMenuAndSummonCopyExistsInThreeLanguages() throws {
        let manual = GuideCopy.steps(for: .manual, numberShortcuts: true)
        let automatic = GuideCopy.steps(for: .automatic, numberShortcuts: true)
        let clickOnly = GuideCopy.steps(for: .manual, numberShortcuts: false)
        XCTAssertEqual(manual.count, 4)
        XCTAssertEqual(automatic.count, 3)
        XCTAssertEqual(manual[1], "Press Option + Space to open suggestions.")
        XCTAssertEqual(automatic.first, "Click the AI chat input to see suggestions automatically.")
        XCTAssertEqual(clickOnly[2], "Click a suggestion to add it to your draft.")
        let keys = Set(manual + automatic + clickOnly + SuggestionStatus.allCases.map(\.rawValue) + [
            GuideCopy.title, ShortcutMode.coexist.labelKey, ShortcutMode.exclusive.labelKey,
            "Retry Suggestions", "Getting suggestions ready…",
            "With suggestions open, these keys are reserved. This switch controls whether they add a suggestion.",
            try XCTUnwrap(SummonFailure.focusChat.messageKey), try XCTUnwrap(SummonFailure.permissions.messageKey),
        ])
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            for key in keys {
                let translation = try XCTUnwrap(strings[key], "Missing \(language): \(key)")
                XCTAssertFalse(translation.isEmpty)
                XCTAssertEqual(AppText(language: language)(key), translation)
            }
        }
    }

    func testSummonFailureGuidesSupportedChatAndMissingPermissions() {
        let policy = TargetPolicy(desktopBundles: TargetPolicy.desktopDefaults.union(["fixture.chat"]))
        for bundle in [TargetPolicy.codex, TargetPolicy.deepSeekHarness, TargetPolicy.devin, "fixture.chat"] {
            XCTAssertEqual(policy.summonFailure(bundle: bundle, permissionsGranted: true, canGuide: true), .focusChat)
        }
        for bundle in [nil, "com.apple.TextEdit", "com.apple.Terminal"] {
            XCTAssertEqual(policy.summonFailure(bundle: bundle, permissionsGranted: true, canGuide: true), .icon)
        }
        XCTAssertEqual(policy.summonFailure(bundle: TargetPolicy.codex, permissionsGranted: true, canGuide: false), .icon)
        XCTAssertEqual(policy.summonFailure(bundle: TargetPolicy.codex, permissionsGranted: false, canGuide: false), .permissions)
        XCTAssertEqual(policy.summonFailure(bundle: "com.apple.TextEdit", permissionsGranted: false, canGuide: false), .permissions)
    }
}
