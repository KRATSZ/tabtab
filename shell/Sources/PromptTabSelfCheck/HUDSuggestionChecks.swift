import Foundation
import PromptTab

struct HUDSuggestionContentChecks {
    func testOnlyStatusAndPromptsAffectSuggestionEquality() {
        let initial = Brief(statusLine: "Ready", nextPrompts: ["Run tests"], compactBrief: "Original recap",
                            updatedAt: 1, sessionKey: "fixture", recapNote: "Original note")
        let newMetadata = Brief(statusLine: "Ready", nextPrompts: ["Run tests"], compactBrief: "Latest recap",
                                updatedAt: 2, sessionKey: "fixture", recapNote: "Latest note")
        let newStatus = Brief(statusLine: "Done", nextPrompts: ["Run tests"], compactBrief: "Original recap")
        let newPrompts = Brief(statusLine: "Ready", nextPrompts: ["Check results"], compactBrief: "Original recap")
        checkEqual(HUDSuggestionContent(initial), HUDSuggestionContent(newMetadata))
        checkFalse(HUDSuggestionContent(initial) == HUDSuggestionContent(newStatus))
        checkFalse(HUDSuggestionContent(initial) == HUDSuggestionContent(newPrompts))
    }
}

/// Mirrors `HUDSuggestionTextTests`: the row renders a headline plus a bracketed detail,
/// while the inserted draft keeps the complete original sentence.
struct HUDSuggestionTextChecks {
    func testContinuationShowsDraftTailAndKeepsInsertionSeparate() {
        checkEqual(HUDSuggestionText.Continuation(draft: "帮我检查是否")?.displayedSuffix("有遗漏"), "有遗漏")
        checkEqual(HUDSuggestionText.Continuation(draft: "你能不能")?.displayedSuffix("讲清楚"), "讲清楚")
        let draft = "请先说明背景\n重点核对表格导出流程"
        let suffix = "补一条覆盖中文与空值的测试"
        let preview = HUDSuggestionText.Continuation(draft: draft)
        checkEqual(preview?.draftTail, "…重点核对表格导出流程")
        checkEqual(preview?.displayedSuffix(suffix), "，" + suffix)
        checkEqual(preview?.displayedSuffix("，" + suffix), "，" + suffix)
        checkEqual(HUDSuggestionText.Continuation(draft: "先验证。")?.displayedSuffix(suffix), suffix)
        checkEqual(HUDSuggestionText.Continuation(draft: "先验证\n")?.draftTail, "先验证 ")
        checkNil(HUDSuggestionText.Continuation(draft: "\n "))
    }

    func testFullWidthBracketsBecomeTheDetail() {
        checkEqual(
            HUDSuggestionText.split("检查导出流程并列出边界情况（只列边界，不改代码）"),
            HUDSuggestionText.Parts(headline: "检查导出流程并列出边界情况", detail: "只列边界，不改代码"))
        checkEqual(
            HUDSuggestionText.split("运行导出测试并总结结果(失败信息原样贴出)"),
            HUDSuggestionText.Parts(headline: "运行导出测试并总结结果", detail: "失败信息原样贴出"))
    }

    func testHalfWidthBracketsKeepWordBoundaries() {
        checkEqual(
            HUDSuggestionText.split("Fix the parser and run the tests (paste failures verbatim)"),
            HUDSuggestionText.Parts(headline: "Fix the parser and run the tests", detail: "paste failures verbatim"))
        checkEqual(
            HUDSuggestionText.split("Keep mid (a) sentence readable"),
            HUDSuggestionText.Parts(headline: "Keep mid sentence readable", detail: "a"))
        checkEqual(
            HUDSuggestionText.split("Run the export tests(no code changes)"),
            HUDSuggestionText.Parts(headline: "Run the export tests", detail: "no code changes"))
        checkEqual(
            HUDSuggestionText.split("Run the tests(quick),then commit"),
            HUDSuggestionText.Parts(headline: "Run the tests,then commit", detail: "quick"))
    }

    func testTextWithoutBracketsIsAllHeadline() {
        checkEqual(
            HUDSuggestionText.split("Review the export flow"),
            HUDSuggestionText.Parts(headline: "Review the export flow", detail: nil))
        checkEqual(
            HUDSuggestionText.split("  padded text  "), HUDSuggestionText.Parts(headline: "padded text", detail: nil))
    }

    func testMultipleBracketsAreJoinedIntoOneDetail() {
        checkEqual(
            HUDSuggestionText.split("先跑测试（不要改接口）（保持提交信息简短）"),
            HUDSuggestionText.Parts(headline: "先跑测试", detail: "不要改接口 保持提交信息简短"))
        checkEqual(
            HUDSuggestionText.split("Read the log (tail only) then summarize (three lines)"),
            HUDSuggestionText.Parts(headline: "Read the log then summarize", detail: "tail only three lines"))
    }

    func testEmptyInputAndEmptyBrackets() {
        checkEqual(HUDSuggestionText.split(""), HUDSuggestionText.Parts(headline: "", detail: nil))
        checkEqual(HUDSuggestionText.split("   "), HUDSuggestionText.Parts(headline: "", detail: nil))
        checkEqual(HUDSuggestionText.split("整理提交信息（）"), HUDSuggestionText.Parts(headline: "整理提交信息", detail: nil))
        checkEqual(
            HUDSuggestionText.split("整理提交信息(   )"), HUDSuggestionText.Parts(headline: "整理提交信息", detail: nil))
    }

    func testUnbalancedOrMismatchedBracketsKeepTheOriginalText() {
        checkEqual(
            HUDSuggestionText.split("未闭合的括号（补上"),
            HUDSuggestionText.Parts(headline: "未闭合的括号（补上", detail: nil))
        checkEqual(
            HUDSuggestionText.split("多余的右括号）"), HUDSuggestionText.Parts(headline: "多余的右括号）", detail: nil))
        checkEqual(
            HUDSuggestionText.split("混合（全角)括号"), HUDSuggestionText.Parts(headline: "混合（全角)括号", detail: nil))
        checkEqual(
            HUDSuggestionText.split("嵌套（外层（内层））"),
            HUDSuggestionText.Parts(headline: "嵌套（外层（内层））", detail: nil))
    }

    func testTextThatIsOnlyBracketsStaysReadable() {
        checkEqual(
            HUDSuggestionText.split("（只列边界）"), HUDSuggestionText.Parts(headline: "（只列边界）", detail: "只列边界"))
    }

    func testGuideExampleCopyUsesTheHeadlineAndDetailShape() {
        checkEqual(HUDExample.promptKeys.count, 3)
        for key in HUDExample.promptKeys {
            let parts = HUDSuggestionText.split(key)
            checkFalse(parts.headline.isEmpty)
            checkNotNil(parts.detail as String?)
            checkFalse(parts.detail?.isEmpty ?? true)
            checkTrue(parts.headline.count < key.count)
        }
    }

    func testEveryRenderedSuggestionStillPastesTheCompleteSentence() {
        let prompt = "运行导出测试并总结结果（失败信息原样贴出）"
        let parts = HUDSuggestionText.split(prompt)
        checkEqual(parts.headline, "运行导出测试并总结结果")
        checkEqual(parts.detail, "失败信息原样贴出")
        checkEqual(prompt, parts.headline + "（" + (parts.detail ?? "") + "）")
    }
}

/// Mirrors `HUDFreshnessTests`.
struct HUDFreshnessChecks {
    private let now = Date(timeIntervalSince1970: 1_700_000_000)

    private func value(secondsAgo: Double) -> HUDFreshness.Value? {
        HUDFreshness.value(updatedAt: (now.timeIntervalSince1970 - secondsAgo) * 1000, now: now)
    }

    func testFreshnessBuckets() {
        checkEqual(value(secondsAgo: 0), .justNow)
        checkEqual(value(secondsAgo: 59), .justNow)
        checkEqual(value(secondsAgo: 60), .minutes(1))
        checkEqual(value(secondsAgo: 3 * 60 + 20), .minutes(3))
        checkEqual(value(secondsAgo: 59 * 60 + 30), .minutes(59))
        checkEqual(value(secondsAgo: 60 * 60), .hours(1))
        checkEqual(value(secondsAgo: 2 * 3600 + 59 * 60), .hours(2))
        checkEqual(value(secondsAgo: 30 * 3600), .hours(30))
        checkEqual(value(secondsAgo: -120), .justNow)
    }

    func testMissingOrInvalidFreshnessShowsNothing() {
        checkNil(HUDFreshness.value(updatedAt: nil, now: now))
        checkNil(HUDFreshness.value(updatedAt: 0, now: now))
        checkNil(HUDFreshness.value(updatedAt: -1, now: now))
        checkNil(HUDFreshness.value(updatedAt: .nan, now: now))
    }

    func testFreshnessLabelsAreLocalized() {
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let text = AppText(language: language)
            checkFalse(HUDFreshness.label(.justNow, text: text).isEmpty)
            checkTrue(HUDFreshness.label(.minutes(3), text: text).contains("3"))
            checkTrue(HUDFreshness.label(.hours(2), text: text).contains("2"))
        }
        let zh = AppText(language: "zh-Hans")
        checkEqual(HUDFreshness.label(.justNow, text: zh), "刚刚")
        checkEqual(HUDFreshness.label(.minutes(3), text: zh), "3 分钟前")
        checkEqual(HUDFreshness.label(.hours(2), text: zh), "2 小时前")
        let en = AppText(language: "en")
        checkEqual(HUDFreshness.label(.justNow, text: en), "Just now")
        checkEqual(HUDFreshness.label(.minutes(3), text: en), "3 min ago")
        checkEqual(HUDFreshness.label(.hours(2), text: en), "2 h ago")
        checkEqual(
            HUDFreshness.label(updatedAt: now.timeIntervalSince1970 * 1000, now: now, text: zh), "刚刚")
        checkEqual(
            HUDFreshness.label(updatedAt: (now.timeIntervalSince1970 - 180) * 1000, now: now, text: zh), "3 分钟前")
        checkNil(HUDFreshness.label(updatedAt: nil, now: now, text: en))
    }

    func testFreshnessKeysStayStableForTheHUD() {
        checkEqual(HUDFreshness.key(.justNow), "Just now")
        checkEqual(HUDFreshness.key(.minutes(4)), "%@ min ago")
        checkEqual(HUDFreshness.key(.hours(4)), "%@ h ago")
        checkNil(HUDFreshness.count(.justNow))
        checkEqual(HUDFreshness.count(.minutes(4)), 4)
        checkEqual(HUDFreshness.count(.hours(4)), 4)
    }
}

/// Mirrors `HUDHeaderCopyTests`: the HUD header strings exist in all three languages.
struct HUDHeaderCopyChecks {
    func testHeaderCopyExistsInEveryLanguage() throws {
        let keys = ["Reading this session…", "No clear next step yet", "Just now", "%@ min ago", "%@ h ago"]
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            for key in keys {
                let value = try unwrap(strings[key])
                checkFalse(value.isEmpty)
                if language != "en" { checkTrue(value != key) }
            }
        }
        let zh = try AppText.strings(language: "zh-Hans")
        checkEqual(zh["Reading this session…"], "正在读取当前会话…")
        checkEqual(zh["No clear next step yet"], "当前暂无明确下一步建议")
    }
}
