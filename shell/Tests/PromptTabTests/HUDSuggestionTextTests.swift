import AppKit
import SwiftUI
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
    @MainActor
    func testLongSuggestionRemainsReadableAtBothSizes() throws {
        _ = NSApplication.shared
        func reader(_ view: NSView) -> SuggestionReader.Reader? {
            if let row = view as? SuggestionReader.Reader { return row }
            return view.subviews.compactMap(reader).first
        }
        let text = String(repeating: "核对这次导出的中文、空值和标点，", count: 6) + "需要保留最后一列。"
        for width: CGFloat in [210, 620] {
            for size: CGFloat in [14, 18] {
                let height = size == 14 ? HUDLayout.suggestionRowHeight : HUDLayout.largeRowHeight
                let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: width, height: height),
                                      styleMask: .borderless, backing: .buffered, defer: false)
                let view = NSHostingView(rootView: SuggestionReader(index: 0, prompt: text, preview: nil, size: size)
                    .frame(width: width, height: height))
                window.contentView = view
                view.layoutSubtreeIfNeeded()
                let row = try XCTUnwrap(reader(view))
                row.layoutSubtreeIfNeeded()
                XCTAssertEqual(row.body.string, text)
                let font = row.body.textStorage?.attribute(.font, at: 0, effectiveRange: nil) as? NSFont
                XCTAssertEqual(font?.pointSize, size)
                if width == 210 { XCTAssertGreaterThan(row.body.frame.height, height) }
                for _ in 0..<24 { _ = SuggestionReader.page(in: view, index: 0, direction: 1) }
                XCTAssertGreaterThanOrEqual(row.contentView.bounds.maxY + 2, row.body.frame.height)
                for _ in 0..<24 { _ = SuggestionReader.page(in: view, index: 0, direction: -1) }
                XCTAssertEqual(row.contentView.bounds.minY, 0)
            }
        }
    }

    func testContinuationShowsDraftTailAndKeepsInsertionSeparate() throws {
        XCTAssertEqual(HUDSuggestionText.Continuation(draft: "帮我检查是否")?.displayedSuffix("有遗漏"), "有遗漏")
        XCTAssertEqual(HUDSuggestionText.Continuation(draft: "你能不能")?.displayedSuffix("讲清楚"), "讲清楚")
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
