import Foundation
import XCTest

@testable import PromptTab

final class HUDSuggestionContentTests: XCTestCase {
    func testOnlyStatusAndPromptsAffectSuggestionEquality() {
        let initial = Brief(statusLine: "Ready", nextPrompts: ["Run tests"], compactBrief: "Original recap",
                            updatedAt: 1, sessionKey: "fixture", recapNote: "Original note")
        let newMetadata = Brief(statusLine: "Ready", nextPrompts: ["Run tests"], compactBrief: "Latest recap",
                                updatedAt: 2, sessionKey: "fixture", recapNote: "Latest note")
        XCTAssertEqual(HUDSuggestionContent(initial), HUDSuggestionContent(newMetadata))
        XCTAssertNotEqual(HUDSuggestionContent(initial), HUDSuggestionContent(
            Brief(statusLine: "Done", nextPrompts: ["Run tests"], compactBrief: "Original recap")))
        XCTAssertNotEqual(HUDSuggestionContent(initial), HUDSuggestionContent(
            Brief(statusLine: "Ready", nextPrompts: ["Check results"], compactBrief: "Original recap")))
    }
}

final class HUDSuggestionTextTests: XCTestCase {
    func testLongSuggestionFoldsOnlyAtAClauseBoundary() {
        let prompt = "排查导出时中文表头出错的环节，保留原来的字段顺序与空值表示，交付复现步骤和回归结果"
        XCTAssertEqual(HUDSuggestionText.folded(prompt) { $0.count <= 80 }, prompt)
        XCTAssertEqual(HUDSuggestionText.folded(prompt, draftTail: "…导出") { $0.count <= 32 },
                       "排查导出时中文表头出错的环节…")
        XCTAssertEqual(HUDSuggestionText.folded(prompt) { $0.count <= 5 }, "…")
        XCTAssertEqual(HUDLayout.suggestionLineLimit, 3)
    }

    func testContinuationShowsDraftTailAndKeepsInsertionSeparate() throws {
        let draft = "请先说明背景\n重点核对表格导出流程"
        let suffix = "补一条覆盖中文与空值的测试"
        let preview = try XCTUnwrap(HUDSuggestionText.Continuation(draft: draft))
        XCTAssertEqual(preview.draftTail, "…重点核对表格导出流程")
        XCTAssertEqual(preview.displayedSuffix(suffix), "，" + suffix)
        XCTAssertEqual(preview.displayedSuffix("，" + suffix), "，" + suffix)
        XCTAssertEqual(HUDSuggestionText.Continuation(draft: "先验证。")?.displayedSuffix(suffix), suffix)
        XCTAssertEqual(HUDSuggestionText.Continuation(draft: "先验证\n")?.draftTail, "先验证 ")
        XCTAssertNil(HUDSuggestionText.Continuation(draft: "\n "))
    }

    func testFullWidthBracketsBecomeTheDetail() {
        XCTAssertEqual(
            HUDSuggestionText.split("检查导出流程并列出边界情况（只列边界，不改代码）"),
            HUDSuggestionText.Parts(headline: "检查导出流程并列出边界情况", detail: "只列边界，不改代码"))
        XCTAssertEqual(
            HUDSuggestionText.split("运行导出测试并总结结果(失败信息原样贴出)"),
            HUDSuggestionText.Parts(headline: "运行导出测试并总结结果", detail: "失败信息原样贴出"))
    }

    func testHalfWidthBracketsKeepWordBoundaries() {
        XCTAssertEqual(
            HUDSuggestionText.split("Fix the parser and run the tests (paste failures verbatim)"),
            HUDSuggestionText.Parts(headline: "Fix the parser and run the tests", detail: "paste failures verbatim"))
        XCTAssertEqual(
            HUDSuggestionText.split("Keep mid (a) sentence readable"),
            HUDSuggestionText.Parts(headline: "Keep mid sentence readable", detail: "a"))
        XCTAssertEqual(
            HUDSuggestionText.split("Run the export tests(no code changes)"),
            HUDSuggestionText.Parts(headline: "Run the export tests", detail: "no code changes"))
        // Punctuation right after the bracket must not gain a space.
        XCTAssertEqual(
            HUDSuggestionText.split("Run the tests(quick),then commit"),
            HUDSuggestionText.Parts(headline: "Run the tests,then commit", detail: "quick"))
    }

    func testTextWithoutBracketsIsAllHeadline() {
        XCTAssertEqual(
            HUDSuggestionText.split("Review the export flow"), HUDSuggestionText.Parts(headline: "Review the export flow", detail: nil))
        XCTAssertEqual(
            HUDSuggestionText.split("  padded text  "), HUDSuggestionText.Parts(headline: "padded text", detail: nil))
    }

    func testMultipleBracketsAreJoinedIntoOneDetail() {
        XCTAssertEqual(
            HUDSuggestionText.split("先跑测试（不要改接口）（保持提交信息简短）"),
            HUDSuggestionText.Parts(headline: "先跑测试", detail: "不要改接口 保持提交信息简短"))
        XCTAssertEqual(
            HUDSuggestionText.split("Read the log (tail only) then summarize (three lines)"),
            HUDSuggestionText.Parts(headline: "Read the log then summarize", detail: "tail only three lines"))
    }

    func testEmptyInputAndEmptyBrackets() {
        XCTAssertEqual(HUDSuggestionText.split(""), HUDSuggestionText.Parts(headline: "", detail: nil))
        XCTAssertEqual(HUDSuggestionText.split("   "), HUDSuggestionText.Parts(headline: "", detail: nil))
        XCTAssertEqual(HUDSuggestionText.split("整理提交信息（）"), HUDSuggestionText.Parts(headline: "整理提交信息", detail: nil))
        XCTAssertEqual(HUDSuggestionText.split("整理提交信息(   )"), HUDSuggestionText.Parts(headline: "整理提交信息", detail: nil))
    }

    func testUnbalancedOrMismatchedBracketsKeepTheOriginalText() {
        XCTAssertEqual(
            HUDSuggestionText.split("未闭合的括号（补上"), HUDSuggestionText.Parts(headline: "未闭合的括号（补上", detail: nil))
        XCTAssertEqual(
            HUDSuggestionText.split("多余的右括号）"), HUDSuggestionText.Parts(headline: "多余的右括号）", detail: nil))
        XCTAssertEqual(
            HUDSuggestionText.split("混合（全角)括号"), HUDSuggestionText.Parts(headline: "混合（全角)括号", detail: nil))
        XCTAssertEqual(
            HUDSuggestionText.split("嵌套（外层（内层））"), HUDSuggestionText.Parts(headline: "嵌套（外层（内层））", detail: nil))
    }

    func testTextThatIsOnlyBracketsStaysReadable() {
        XCTAssertEqual(
            HUDSuggestionText.split("（只列边界）"), HUDSuggestionText.Parts(headline: "（只列边界）", detail: "只列边界"))
    }

    func testGuideExampleCopyUsesTheHeadlineAndDetailShape() {
        XCTAssertEqual(HUDExample.promptKeys.count, 3)
        for key in HUDExample.promptKeys {
            let parts = HUDSuggestionText.split(key)
            XCTAssertFalse(parts.headline.isEmpty, key)
            XCTAssertNotNil(parts.detail, "The demo suggestion should carry a bracketed instruction: \(key)")
            XCTAssertFalse(parts.detail?.isEmpty ?? true, key)
            XCTAssertLessThan(parts.headline.count, key.count, key)
        }
    }

    func testEveryRenderedSuggestionStillPastesTheCompleteSentence() {
        // The row only layers the rendering; the inserted draft comes from the untouched prompt.
        let prompt = "运行导出测试并总结结果（失败信息原样贴出）"
        let parts = HUDSuggestionText.split(prompt)
        XCTAssertEqual(parts.headline, "运行导出测试并总结结果")
        XCTAssertEqual(parts.detail, "失败信息原样贴出")
        XCTAssertEqual(prompt, parts.headline + "（" + (parts.detail ?? "") + "）")
    }
}

final class HUDFreshnessTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_700_000_000)

    private func value(secondsAgo: Double) -> HUDFreshness.Value? {
        HUDFreshness.value(updatedAt: (now.timeIntervalSince1970 - secondsAgo) * 1000, now: now)
    }

    func testFreshnessBuckets() {
        XCTAssertEqual(value(secondsAgo: 0), .justNow)
        XCTAssertEqual(value(secondsAgo: 59), .justNow)
        XCTAssertEqual(value(secondsAgo: 60), .minutes(1))
        XCTAssertEqual(value(secondsAgo: 3 * 60 + 20), .minutes(3))
        XCTAssertEqual(value(secondsAgo: 59 * 60 + 30), .minutes(59))
        XCTAssertEqual(value(secondsAgo: 60 * 60), .hours(1))
        XCTAssertEqual(value(secondsAgo: 2 * 3600 + 59 * 60), .hours(2))
        XCTAssertEqual(value(secondsAgo: 30 * 3600), .hours(30))
        // A clock skew into the future must not produce a negative label.
        XCTAssertEqual(value(secondsAgo: -120), .justNow)
    }

    func testMissingOrInvalidFreshnessShowsNothing() {
        XCTAssertNil(HUDFreshness.value(updatedAt: nil, now: now))
        XCTAssertNil(HUDFreshness.value(updatedAt: 0, now: now))
        XCTAssertNil(HUDFreshness.value(updatedAt: -1, now: now))
        XCTAssertNil(HUDFreshness.value(updatedAt: .nan, now: now))
        XCTAssertNil(HUDFreshness.label(updatedAt: nil, now: now, text: AppText(language: "en")))
    }

    func testFreshnessLabelsAreLocalized() {
        let zh = AppText(language: "zh-Hans")
        let en = AppText(language: "en")
        XCTAssertEqual(HUDFreshness.label(.justNow, text: zh), "刚刚")
        XCTAssertEqual(HUDFreshness.label(.minutes(3), text: zh), "3 分钟前")
        XCTAssertEqual(HUDFreshness.label(.hours(2), text: zh), "2 小时前")
        XCTAssertEqual(HUDFreshness.label(.justNow, text: en), "Just now")
        XCTAssertEqual(HUDFreshness.label(.minutes(3), text: en), "3 min ago")
        XCTAssertEqual(HUDFreshness.label(.hours(2), text: en), "2 h ago")
        XCTAssertEqual(HUDFreshness.label(updatedAt: now.timeIntervalSince1970 * 1000, now: now, text: zh), "刚刚")
        XCTAssertEqual(
            HUDFreshness.label(updatedAt: (now.timeIntervalSince1970 - 180) * 1000, now: now, text: zh), "3 分钟前")
    }

    func testFreshnessKeysStayStableForTheSelfCheck() {
        XCTAssertEqual(HUDFreshness.key(.justNow), "Just now")
        XCTAssertEqual(HUDFreshness.key(.minutes(4)), "%@ min ago")
        XCTAssertEqual(HUDFreshness.key(.hours(4)), "%@ h ago")
        XCTAssertNil(HUDFreshness.count(.justNow))
        XCTAssertEqual(HUDFreshness.count(.minutes(4)), 4)
        XCTAssertEqual(HUDFreshness.count(.hours(4)), 4)
    }
}

final class HUDHeaderCopyTests: XCTestCase {
    func testHeaderCopyExistsInEveryLanguage() throws {
        let keys = ["Reading this session…", "No clear next step yet", "Just now", "%@ min ago", "%@ h ago"]
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            for key in keys {
                let value = try XCTUnwrap(strings[key], "Missing HUD copy in \(language): \(key)")
                XCTAssertFalse(value.isEmpty)
                if language != "en" { XCTAssertNotEqual(value, key) }
            }
        }
        let zh = try AppText.strings(language: "zh-Hans")
        XCTAssertEqual(zh["Reading this session…"], "正在读取当前会话…")
        XCTAssertEqual(zh["No clear next step yet"], "当前暂无明确下一步建议")
    }
}
