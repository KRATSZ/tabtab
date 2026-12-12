import Foundation

package struct HUDSuggestionContent: Equatable {
    let statusLine: String
    let nextPrompts: [String]
    let draftPreviews: [HUDSuggestionText.Continuation?]

    package init(_ brief: Brief, draftPreview: HUDSuggestionText.Continuation? = nil) {
        self.init(brief, draftPreviews: Array(repeating: draftPreview, count: brief.nextPrompts.count))
    }

    init(_ brief: Brief, draftPreviews: [HUDSuggestionText.Continuation?]) {
        statusLine = brief.statusLine
        nextPrompts = brief.nextPrompts
        self.draftPreviews = draftPreviews
    }
}

package struct HUDSuggestionSelection {
    private var index = 0

    package init() {}

    package func index(for count: Int) -> Int? {
        guard count > 0 else { return nil }
        return index < count ? index : 0
    }

    package mutating func move(by step: Int, count: Int) -> Bool {
        guard count > 1, let current = index(for: count) else { return false }
        index = (current + step + count) % count
        return true
    }
}

/// Splits one suggestion into the plain-language headline and the compact bracketed instruction.
///
/// A suggestion reads like `检查导出流程并列出边界情况（只列边界，不改代码）`: the text outside the
/// brackets is what the user reads first, the bracketed part is the precise instruction they confirm.
/// Unbalanced or nested brackets are returned verbatim so no text can ever be lost.
package enum HUDSuggestionText {
    package struct Continuation: Equatable {
        package let draftTail: String
        private let draftEnding: String

        package init?(draft: String) {
            let visibleDraft = draft.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            guard !visibleDraft.isEmpty else { return nil }
            let tail = visibleDraft.suffix(10)
            draftEnding = String(draft.suffix(1))
            let ellipsis = tail.startIndex == visibleDraft.startIndex ? "" : "…"
            draftTail = ellipsis + tail + (draft.last?.isWhitespace == true ? " " : "")
        }

        package func displayedSuffix(_ suggestion: String) -> String {
            DraftSeparator.beforeSuggestion(after: draftEnding, suggestion: suggestion, terminal: false).rawValue + suggestion
        }
    }

    package struct Parts: Equatable {
        package let headline: String
        package let detail: String?

        package init(headline: String, detail: String?) {
            self.headline = headline
            self.detail = detail
        }
    }

    package static func split(_ value: String) -> Parts {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return Parts(headline: "", detail: nil) }
        var headline = ""
        var details: [String] = []
        var open: Character?
        var buffer = ""
        var oweSpace = false
        for character in trimmed {
            if let closer = open {
                if character == closer {
                    let detail = buffer.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !detail.isEmpty { details.append(detail) }
                    buffer = ""
                    open = nil
                    oweSpace = true
                } else if opener(for: character) != nil || character == "）" || character == ")" {
                    // Nested or mismatched brackets carry no reliable split.
                    return Parts(headline: trimmed, detail: nil)
                } else {
                    buffer.append(character)
                }
                continue
            }
            if let opener = opener(for: character) {
                open = opener
                oweSpace = true
                continue
            }
            if character == "）" || character == ")" { return Parts(headline: trimmed, detail: nil) }
            if oweSpace {
                // Keep Latin words apart once the bracket in between disappears; CJK needs no space.
                if let last = headline.last, last.isASCIIWordCharacter, character.isASCIIWordCharacter {
                    headline.append(" ")
                }
                oweSpace = false
            }
            headline.append(character)
        }
        // An unterminated bracket keeps the original text.
        if open != nil { return Parts(headline: trimmed, detail: nil) }
        let detail = details.isEmpty ? nil : details.joined(separator: " ")
        let cleaned = headline.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !cleaned.isEmpty else { return Parts(headline: trimmed, detail: detail) }
        return Parts(headline: cleaned, detail: detail)
    }

    /// Fold only at the end of a clause. The row still owns the full text for paste and inspection.
    package static func folded(_ value: String, draftTail: String = "", fits: (String) -> Bool) -> String {
        if fits(draftTail + value) { return value }
        let breaks: Set<Character> = ["，", ",", "。", "；", ";", "！", "？", "!", "?"]
        for index in value.indices.reversed() where breaks.contains(value[index]) && index != value.startIndex {
            let prefix = String(value[..<index]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard prefix.count >= 4 else { break }
            let candidate = prefix + "…"
            if fits(draftTail + candidate) { return candidate }
        }
        return "…"
    }

    private static func opener(for character: Character) -> Character? {
        switch character {
        case "（": return "）"
        case "(": return ")"
        default: return nil
        }
    }
}

/// Freshness of a brief, shown next to the project name so a stale suggestion is obvious.
package enum HUDFreshness {
    package enum Value: Equatable {
        case justNow
        case minutes(Int)
        case hours(Int)
    }

    package static func value(updatedAt milliseconds: Double?, now: Date = Date()) -> Value? {
        guard let milliseconds, milliseconds.isFinite, milliseconds > 0 else { return nil }
        let seconds = now.timeIntervalSince1970 - milliseconds / 1000
        guard seconds.isFinite else { return nil }
        if seconds < 60 { return .justNow }
        let minutes = Int(seconds / 60)
        if minutes < 60 { return .minutes(max(1, minutes)) }
        return .hours(max(1, Int(seconds / 3600)))
    }

    /// Localization key for a bucket. The `.strings` tables turn it into 「刚刚」/「N 分钟前」/「N 小时前」.
    package static func key(_ value: Value) -> String {
        switch value {
        case .justNow: return "Just now"
        case .minutes: return "%@ min ago"
        case .hours: return "%@ h ago"
        }
    }

    package static func count(_ value: Value) -> Int? {
        switch value {
        case .justNow: return nil
        case .minutes(let count), .hours(let count): return count
        }
    }

    package static func label(_ value: Value, text: AppText) -> String {
        guard let count = count(value) else { return text(key(value)) }
        return text.format(key(value), String(count))
    }

    package static func label(updatedAt milliseconds: Double?, now: Date = Date(), text: AppText) -> String? {
        value(updatedAt: milliseconds, now: now).map { label($0, text: text) }
    }
}

extension Character {
    fileprivate var isASCIIWordCharacter: Bool { isASCII && (isLetter || isNumber) }
}

package enum HUDMainline {
    package enum Mode: Equatable { case three, two, hidden }

    package static let loadingKey = "Preparing the mainline…"
    package static let emptyRecapKey = "No more clues yet"

    package enum Content: Equatable {
        case steps([ChainStep]), loading(String), hidden
    }

    package static func content(_ chain: [ChainStep]?, mode: Mode, expanded: Bool = false) -> Content {
        guard expanded || mode != .hidden else { return .hidden }
        guard let chain, let current = chain.firstIndex(where: { $0.state == .current }) else {
            return .loading(loadingKey)
        }
        if expanded { return .steps(chain) }
        let start = max(0, current - 1)
        let end = mode == .three ? min(chain.count - 1, current + 1) : current
        return .steps(Array(chain[start...end]))
    }

    package static func truncated(_ label: String, maximum: Int = ChainStep.maximumLabelLength) -> String {
        guard maximum > 0 else { return "" }
        guard label.count > maximum else { return label }
        return String(label.prefix(maximum - 1)) + "…"
    }

    package static func fittedLabel(_ label: String, width: CGFloat, measure: (String) -> CGFloat) -> String {
        for length in stride(from: min(label.count, ChainStep.maximumLabelLength), through: 1, by: -1) {
            let candidate = truncated(label, maximum: length)
            if measure(candidate) <= width { return candidate }
        }
        return ""
    }
}

package enum HUDLayout {
    static let horizontalInset: CGFloat = 13
    static let verticalInset: CGFloat = 9
    static let spacing: CGFloat = 5
    static let headerSpacing: CGFloat = 7
    static let closeSize: CGFloat = 24
    static let headerHeight = closeSize
    static let recapWidth: CGFloat = 51
    static let recapHeight: CGFloat = 58
    static let suggestionFontSize: CGFloat = 14
    package static let compactRowHeight: CGFloat = 21
    // Two lines of 14-point suggestion text, including the font's line spacing.
    package static let expandedRowHeight: CGFloat = 38
    package static let suggestionLineLimit = 3
    static let suggestionRowHeight: CGFloat = 56
    static let suggestionRowChrome: CGFloat = 72

    static let undoHeight: CGFloat = 24
    package enum Hit: Equatable { case suggestion(Int), dismiss, toggleRecap, undo }

    package struct MainlineMetrics: Equatable {
        static let arrowWidth: CGFloat = 16
        static let gridSpacing: CGFloat = 6
        static let recapInset: CGFloat = 8
        let fontSize: CGFloat
        let currentWidth: CGFloat

        package init(fontSize: CGFloat = 13, currentWidth: CGFloat = 72) {
            self.fontSize = fontSize
            self.currentWidth = currentWidth
        }

        var markerSize: CGFloat { fontSize - 2 }
        var nodeHeight: CGFloat { 36 + ceil(2.5 * (fontSize - 13)) }
        var recapMinimum: CGFloat { max(HUDLayout.recapHeight, nodeHeight + 16) }
        var otherWidth: CGFloat { max(40, ceil(3 * fontSize)) }

        func height(for mode: HUDMainline.Mode) -> CGFloat {
            switch mode {
            case .three: return nodeHeight + 8
            case .two: return nodeHeight
            case .hidden: return 0
            }
        }

        func fits(_ mode: HUDMainline.Mode, width: CGFloat) -> Bool {
            let contentWidth = width - 2 * HUDLayout.horizontalInset
            switch mode {
            case .three: return contentWidth >= currentWidth + 2 * (otherWidth + Self.arrowWidth)
            case .two: return contentWidth >= currentWidth + otherWidth + Self.arrowWidth
            case .hidden: return true
            }
        }

        func recapColumns(contentWidth: CGFloat) -> Int {
            let usable = contentWidth - 2 * Self.recapInset
            return min(3, max(1, Int((usable + Self.gridSpacing) / (currentWidth + Self.gridSpacing))))
        }

        func recapHeight(width: CGFloat, chainCount: Int) -> CGFloat {
            let columns = recapColumns(contentWidth: width - 2 * HUDLayout.horizontalInset)
            let rows = max(1, (chainCount + columns - 1) / columns)
            let reason = 3 * ceil(fontSize * 1.25)
            return 2 * Self.recapInset + CGFloat(rows) * (nodeHeight + Self.gridSpacing) + reason
        }
    }

    static let suggestionStatusHeight: CGFloat = 15
    static let choiceTitleHeight: CGFloat = 44

    static func suggestionStatusSpace(shown: Bool) -> CGFloat { shown ? suggestionStatusHeight + spacing : 0 }

    static func undoSpace(shown: Bool) -> CGFloat { shown ? undoHeight + spacing : 0 }

    static func shortcutWidth(for mode: ShortcutMode) -> CGFloat { mode == .coexist ? 37 : 30 }

    static func recapSpace(expanded: Bool) -> CGFloat { expanded ? recapHeight + spacing : 0 }
    static func progressSpace(_ height: CGFloat) -> CGFloat { height > 0 ? height + spacing : 0 }

    package static func hit(
        at point: CGPoint, size: CGSize, suggestions: Int, rowHeight: CGFloat,
        showsRecap: Bool = false, recapExpanded: Bool = false, shortcutWidth: CGFloat? = nil, showsUndo: Bool = false,
        progressHeight: CGFloat? = nil, showsSuggestionStatus: Bool = false, choiceTitle: Bool = false
    ) -> Hit? {
        let y = size.height - point.y
        let right = size.width - horizontalInset
        guard point.x >= horizontalInset, point.x <= right else { return nil }
        if (verticalInset..<(verticalInset + headerHeight)).contains(y) {
            if point.x >= right - closeSize { return .dismiss }
            if showsRecap {
                let recapRight = right - closeSize - headerSpacing - (shortcutWidth.map { $0 + headerSpacing } ?? 0)
                if (recapRight - recapWidth..<recapRight).contains(point.x) { return .toggleRecap }
            }
        }
        let afterProgress = verticalInset + headerHeight + spacing
            + (progressHeight.map(progressSpace) ?? recapSpace(expanded: recapExpanded))
        if showsUndo, (afterProgress..<(afterProgress + undoHeight)).contains(y) { return .undo }
        let firstRow = afterProgress + undoSpace(shown: showsUndo)
            + suggestionStatusSpace(shown: showsSuggestionStatus)
            + (choiceTitle ? choiceTitleHeight + spacing : 0)
        for index in 0..<min(3, max(0, suggestions)) {
            let top = firstRow + CGFloat(index) * (rowHeight + spacing)
            if (top..<(top + rowHeight)).contains(y) { return .suggestion(index) }
        }
        return nil
    }
}

package struct HUDPlacement {
    package let frame: CGRect
    package let rowHeight: CGFloat
    package let mainlineMode: HUDMainline.Mode
    package let progressHeight: CGFloat

    package struct Display {
        package let frame: CGRect
        package let visibleFrame: CGRect

        package init(frame: CGRect, visibleFrame: CGRect) {
            self.frame = frame
            self.visibleFrame = visibleFrame
        }
    }

    static func rows(brief: Brief?, continuation: String?, library: LibraryList?) -> Int {
        if let library { return library.entries?.count ?? 0 }
        return continuation == nil ? min(3, brief?.nextPrompts.count ?? 0) : 0
    }

    package static func fit(
        for target: CGRect, primary: CGRect, displays: [Display], rows: Int,
        showsFooter: Bool, wrapsSuggestions: Bool, anchor: CGRect? = nil, recapExpanded: Bool = false,
        showsUndo: Bool = false, mainline: HUDLayout.MainlineMetrics? = nil, chainCount: Int = 0,
        minimumSuggestionWidth: CGFloat = 0, showsSuggestionStatus: Bool = false, choiceTitle: Bool = false,
        stableSuggestions: Bool = false
    ) -> Self? {
        // AX and AppKit both use points. Only the origin and vertical direction differ.
        let window = CGRect(x: target.minX, y: primary.maxY - target.maxY, width: target.width, height: target.height)
        guard rows >= 0, let screen = displays.max(by: {
            area($0.frame.intersection(window)) < area($1.frame.intersection(window))
        }) else { return nil }
        let usable = screen.visibleFrame.intersection(window)
        guard !usable.isNull else { return nil }
        // Prefer the input width and make room for long suggestions when the window allows it.
        let anchorRect = anchor.map {
            CGRect(x: $0.minX, y: primary.maxY - $0.maxY, width: $0.width, height: $0.height)
        }
        let available = usable.width - 20
        let preferred = if stableSuggestions {
            min(max(620, anchorRect?.width ?? 760), 820)
        } else {
            anchorRect.map { min(max(320, $0.width, minimumSuggestionWidth), 640) } ?? 640
        }
        let width = min(preferred, available)
        guard width >= 160 else { return nil }
        let fixedHeight = 2 * HUDLayout.verticalInset + HUDLayout.headerHeight + (showsFooter ? 20 : 1)
            + HUDLayout.undoSpace(shown: showsUndo)
            + HUDLayout.suggestionStatusSpace(shown: showsSuggestionStatus)
            + (choiceTitle ? HUDLayout.choiceTitleHeight + HUDLayout.spacing : 0)
        let rowHeight = stableSuggestions ? HUDLayout.suggestionRowHeight
            : (wrapsSuggestions ? HUDLayout.expandedRowHeight : HUDLayout.compactRowHeight)
        func availableHeight(in bounds: CGRect) -> CGFloat {
            let height = bounds.height - 20
            guard let anchorRect else { return height }
            let above = anchorRect.maxY + 8 >= screen.visibleFrame.minY ? bounds.maxY - anchorRect.maxY - 16 : 0
            let below = anchorRect.minY - 8 <= screen.visibleFrame.maxY ? anchorRect.minY - bounds.minY - 16 : 0
            return min(height, max(above, below))
        }
        func place(rowHeight: CGFloat, mode: HUDMainline.Mode, progressHeight: CGFloat,
                   in verticalBounds: CGRect, height: CGFloat) -> Self? {
            guard let anchorRect else {
                let bottom = min(usable.minY + 12, verticalBounds.maxY - height - 8)
                return Self(frame: CGRect(x: usable.midX - width / 2, y: bottom, width: width, height: height),
                            rowHeight: rowHeight, mainlineMode: mode, progressHeight: progressHeight)
            }
            let x = min(max(anchorRect.midX - width / 2, usable.minX + 10), usable.maxX - width - 10)
            let above = anchorRect.maxY + 8
            let below = anchorRect.minY - height - 8
            let y: CGFloat
            if above >= screen.visibleFrame.minY, above + height <= verticalBounds.maxY - 8 {
                y = above
            } else if below >= verticalBounds.minY + 8, below + height <= screen.visibleFrame.maxY {
                y = below
            } else {
                return nil
            }
            return Self(frame: CGRect(x: x, y: y, width: width, height: height), rowHeight: rowHeight,
                        mainlineMode: mode, progressHeight: progressHeight)
        }
        func tryFit(mode: HUDMainline.Mode, ideal: CGFloat, minimum: CGFloat, in bounds: CGRect, rowCount: Int) -> Self? {
            let base = fixedHeight + CGFloat(rowCount) * (rowHeight + HUDLayout.spacing)
            let maxHeight = availableHeight(in: bounds)
            let progress = min(ideal, maxHeight - base - HUDLayout.spacing)
            guard base <= maxHeight, ideal == 0 || progress >= minimum else { return nil }
            let height = ideal == 0 ? 0 : progress
            return place(rowHeight: rowHeight, mode: mode, progressHeight: height, in: bounds,
                         height: base + HUDLayout.progressSpace(height))
        }
        let reservedRows = stableSuggestions ? 3 : rows
        if recapExpanded {
            let ideal = mainline?.recapHeight(width: width, chainCount: chainCount) ?? HUDLayout.recapHeight
            let minimum = mainline?.recapMinimum ?? ideal
            // Scroll the recap before expanding outside the target window. Keep suggestions visible.
            return tryFit(mode: .hidden, ideal: ideal, minimum: minimum, in: usable, rowCount: reservedRows)
                ?? tryFit(mode: .hidden, ideal: ideal, minimum: minimum, in: screen.visibleFrame, rowCount: rows)
        }
        let modes: [HUDMainline.Mode] = mainline == nil ? [.hidden] : [.three, .two, .hidden]
        for mode in modes where mainline?.fits(mode, width: width) != false {
            let height = mainline?.height(for: mode) ?? 0
            if let placement = tryFit(mode: mode, ideal: height, minimum: height, in: usable, rowCount: reservedRows) {
                return placement
            }
        }
        guard wrapsSuggestions else { return nil }
        return tryFit(mode: .hidden, ideal: 0, minimum: 0, in: screen.visibleFrame, rowCount: reservedRows)
            ?? tryFit(mode: .hidden, ideal: 0, minimum: 0, in: screen.visibleFrame, rowCount: rows)
    }

    private static func area(_ rect: CGRect) -> CGFloat { rect.isNull ? 0 : rect.width * rect.height }
}
