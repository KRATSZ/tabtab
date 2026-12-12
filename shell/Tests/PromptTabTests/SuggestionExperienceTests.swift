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
            SummonFailure.focusChat.messageKey, SummonFailure.permissions.messageKey,
            SummonFailure.authorizationWindow.messageKey, SummonFailure.notReady.messageKey,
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

    func testSummonFailureGuidesPausedMissingPermissionsAndReloading() {
        XCTAssertEqual(SummonFailure.unavailableInput(paused: true, permissionsGranted: true, reloading: false), .paused)
        XCTAssertEqual(SummonFailure.unavailableInput(paused: false, permissionsGranted: false, reloading: false), .permissions)
        XCTAssertEqual(SummonFailure.unavailableInput(paused: false, permissionsGranted: true, reloading: true), .notReady)
    }
}
