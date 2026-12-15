import SwiftUI

struct AdvisorView: View {
    @ObservedObject var state: AdvisorModel
    @StateObject private var reader = ReplyReader()
    @FocusState private var typing: Bool
    @State private var modelOptions = false
    @Environment(\.colorScheme) private var scheme
    private var ink: Color { PromptTabColors.accent(for: scheme) }
    private var warning: Color { scheme == .dark ? .orange : Color(red: 0.70, green: 0.27, blue: 0.02) }
    private static let cloudJudgmentLabel = "请云端判断"
    private static let cloudJudgmentHelp = "发送脱敏后的项目资料和最近聊天，云端只给一条建议，也可能建议先停。"
    package static let threadNoteLineLimit = 2
    private func name(_ path: String) -> String {
        path.isEmpty ? "项目参谋" : state.names[path] ?? URL(fileURLWithPath: path).lastPathComponent
    }
    private func choose() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        if panel.runModal() == .OK, let url = panel.url { state.select(url.path) }
    }
    private func page(_ next: AdvisorModel.Page) {
        state.page = next
        state.onDiscuss?(next == .chat)
        if next == .chat { DispatchQueue.main.async { typing = true } }
    }
    private func copy(_ value: String) {
        let board = NSPasteboard.general
        board.clearContents()
        state.notice = board.setString(value, forType: .string) ? "已复制，还没发送" : "复制失败，请重试"
    }

    // Keep a punctuation-only continuation from looking like a usable answer.
    // The original text is never changed when a real fill is performed.
    private var visibleSuggestion: String? {
        guard !state.busy, !state.isAsking else { return nil }
        guard !state.replySuppressed || state.completing else { return nil }
        guard let value = state.suggestion, AdvisorModel.isDisplayableSuggestion(value) else { return nil }
        return value
    }

    private static func compact(_ value: String) -> String {
        value.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "[\\s，。、；：！？,.!?;:]+$", with: "", options: .regularExpression)
    }

    private static func repeats(_ first: String, _ second: String?) -> Bool {
        guard let second else { return false }
        return !compact(first).isEmpty && compact(first) == compact(second)
    }

    private static func overlaps(_ first: String?, _ second: String?) -> Bool {
        guard let first, let second else { return false }
        let left = compact(first), right = compact(second)
        guard left.count >= 6, right.count >= 6 else { return false }
        return left == right || left.contains(right) || right.contains(left)
    }

    // The card heading already tells the reader what the field means.  Strip
    // only these two source labels from the first visible line; keep the
    // original report intact for help text, sources, and later discussion.
    package static func summaryBody(_ value: String) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let body = trimmed.replacingOccurrences(
            of: #"^(?:想解决什么|上次聊到)\s*[：:]\s*"#,
            with: "", options: .regularExpression)
        guard !body.isEmpty else { return value }
        // Keep the source label, but avoid showing a parser heading twice:
        // “上次的看法：结论：新版…” becomes “上次的看法：新版…”.
        for label in ["上次的看法：", "上次的看法:"] where body.hasPrefix(label) {
            let tail = String(body.dropFirst(label.count))
                .replacingOccurrences(of: #"^\s*结论\s*[：:]\s*"#, with: "", options: .regularExpression)
            return label + tail
        }
        return body
    }

    package static func progressLineLimit(_ value: String) -> Int {
        let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasUserSource = ["你上次说：", "你上次说:", "上次聊到：", "上次聊到:"]
            .contains { text.contains($0) }
        let assistantLabels = ["上次回答：", "上次回答:", "上次的回答：", "上次的回答:"]
        let hasAssistantSource = assistantLabels
            .contains { text.contains($0) }
        // A short answer can be the only useful progress when the user source
        // is not available.  Treat it as a recall only when its Chinese quote
        // is actually closed at the end; an unfinished or followed-on label
        // stays at the ordinary three-line bound.
        let hasCompleteAssistantRecall = assistantLabels.contains { label in
            guard let range = text.range(of: label) else { return false }
            let quoted = String(text[range.upperBound...])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard quoted.first == "“", quoted.last == "”", quoted.count > 2 else { return false }
            let answer = quoted.dropFirst().dropLast()
            return !answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        // Two attributed recall paragraphs need their natural height. Five
        // lines is enough for the short form, while still bounding arbitrary
        // long text so it cannot take over the window.
        return (hasUserSource && hasAssistantSource) || hasCompleteAssistantRecall ? 5 : 3
    }

    // A project-level next step is useful context, but it must not look like a
    // reply that can be filled into an unresolved conversation.  Keep this
    // conservative: only trusted project/matched reports may show it, and
    // generic model placeholders never become first-screen advice.
    private static func isPlaceholder(_ value: String) -> Bool {
        let text = compact(value)
        guard !text.isEmpty else { return true }
        let phrases = [
            "现在还不好判断", "目前还不好判断", "暂时不好判断",
            "现在无法判断", "目前无法判断", "暂时无法判断",
            "暂时没有合适的建议", "没有合适的建议",
            "暂无明确下一步", "尚无明确下一步", "没有明确下一步",
            "还没有找到下一步", "补一条当前卡点，再判断下一步",
            "先补一条当前卡点，再判断下一步"
        ]
        return phrases.contains { text == $0 || text.hasPrefix($0) }
    }

    private static func isGenericReason(_ value: String) -> Bool {
        let text = compact(value)
        guard !text.isEmpty else { return true }
        let exact = [
            "有直接依据", "本地空说明", "还没有明确可执行动作", "没有明确可执行动作",
            "暂无依据", "没有依据"
        ]
        if exact.contains(text) { return true }
        let generic = [
            "上次有了结果，接下来做什么还没定", "上次有回复，但还看不出做成了什么",
            "上次回答没有可核实的进度，先不沿用旧记录",
            "上次只说了想做什么，还没看到结果", "你上次只问了这个问题，还没看到下一步",
            "上次聊到这一步", "你上次说到这一步",
            "这是上次讨论的看法，还没有可核实的结果", "上次有具体建议，先看依据，不替你决定",
            "这项上次已经查过了，先不用再查一遍",
            "我还没看到明确的待办或眼前的问题",
            "只作取舍背景，不新增任务"
        ]
        return generic.contains(text)
    }

    /// A portfolio basis already attributes the visible action to one
    /// historical item. Do not repeat that item's note above the action card.
    package static func shouldShowThreadNote(_ report: AdvisorReport, suggestion: String?) -> Bool {
        guard let note = report.threadNote?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty else {
            return false
        }
        return !(suggestion != nil && portfolioSourceLabel(report) != nil)
    }

    /// Keep genuine conflicts orange, while historical context and risks stay
    /// in the normal blue/body color and do not compete with current progress.
    package static func threadNoteIsConflict(_ report: AdvisorReport) -> Bool {
        if report.threadStatus == "unmatched" { return true }
        let text = compact([report.threadNote, report.reason, report.next]
            .compactMap { $0 }.joined(separator: " "))
        return text.range(of: "冲突|不一致|结论不同|互相矛盾|版本和条件不同", options: .regularExpression) != nil
    }

    /// Keep one short, attributable reason beside a fillable action. A reason
    /// that merely repeats the action or historical note is not useful.
    package static func briefActionReason(
        _ report: AdvisorReport, suggestion: String?, threadNote: String? = nil
    ) -> String? {
        guard suggestion != nil, portfolioSourceLabel(report) != nil else { return nil }
        let reason = report.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !reason.isEmpty, !isGenericReason(reason),
              !overlaps(reason, suggestion), !overlaps(reason, threadNote ?? report.threadNote) else { return nil }
        return reason
    }

    // With no fillable reply or read-only next step, a generic reason only
    // repeats the progress card.  Keep concrete holds, stops, and conflicts;
    // hide the empty explanation instead of spending another line on it.
    package static func visibleReason(
        _ report: AdvisorReport, suggestion: String?, readonlyNext: String?
    ) -> String? {
        guard suggestion == nil, readonlyNext == nil else { return nil }
        for raw in [report.reason, report.replyWhy] {
            let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty, !isPlaceholder(value), !isGenericReason(value),
                  !repeats(value, report.progress) else { continue }
            return value
        }
        return nil
    }

    package static func shouldShowWhy(
        _ report: AdvisorReport, suggestion: String?, readonlyNext: String?, showDecision: Bool = false
    ) -> Bool {
        // An attributed portfolio action keeps its source and one brief reason
        // in the footer/card. The expandable row would show the same content.
        if suggestion != nil, portfolioSourceLabel(report) != nil { return false }
        guard suggestion == nil, readonlyNext == nil else { return true }
        guard let reason = visibleReason(report, suggestion: suggestion, readonlyNext: readonlyNext) else {
            return false
        }
        return expandableWhyNext(report, readonlyNext: readonlyNext, showDecision: showDecision,
                                 visibleReason: reason) != nil
    }

    /// Returns only the extra next-step line that the expanded block can
    /// reveal. A reason-only row must not offer a button that repeats itself.
    package static func expandableWhyNext(
        _ report: AdvisorReport, readonlyNext: String?, showDecision: Bool,
        visibleReason: String? = nil
    ) -> String? {
        guard readonlyNext == nil, !report.next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !isPlaceholder(report.next), (!showDecision || report.nextSource != "cloud"),
              !repeats(report.next, report.progress), !repeats(report.next, visibleReason) else { return nil }
        return report.next
    }

    /// The footer describes the item the reader can actually see. A fillable
    /// reply uses `replySource`; a read-only next step uses `nextSource`. Do
    /// not label a reason-only row, or a missing source, as local/cloud.
    package static func sourceLabel(
        _ report: AdvisorReport, suggestion: String?, readonlyNext: String?, continuing: Bool
    ) -> String? {
        if continuing { return "续写" }
        if suggestion != nil {
            switch report.replySource {
            case "cloud": return "云端"
            case "local": return "本地"
            default: return nil
            }
        }
        if readonlyNext != nil {
            switch report.nextSource {
            case "cloud": return "云端"
            case "local": return "本地"
            default: return nil
            }
        }
        return nil
    }

    /// A portfolio judgment must show where its extra context came from on
    /// the first screen. Keep this to a short human-readable project/date
    /// label. The full excerpt remains behind the Sources page.
    package static func portfolioSourceLabel(_ report: AdvisorReport) -> String? {
        guard let basis = report.basis?.trimmingCharacters(in: .whitespacesAndNewlines),
              basis.hasPrefix("历史证据 ") else { return nil }
        let value = basis.replacingOccurrences(of: "^历史证据\\s+P\\d+\\s*·\\s*", with: "",
                                               options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return "跨对话依据" }
        return "跨对话依据 · " + String(value.prefix(42))
    }

    private func readOnlyNext(_ report: AdvisorReport, suggestion: String?) -> String? {
        guard !state.hasPrefix, suggestion == nil else { return nil }
        guard report.threadStatus == "project" || report.threadStatus == "matched" else { return nil }
        // A cloud judgment is only safe to surface when this conversation was
        // actually matched.  Project mode stays grounded in project records.
        guard report.nextSource != "cloud" || report.threadStatus == "matched" else { return nil }
        let next = report.next.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !next.isEmpty, !Self.isPlaceholder(next), !Self.repeats(next, report.progress) else { return nil }
        return next
    }

    @ViewBuilder private func sessionNote(_ report: AdvisorReport, suggestion: String?) -> some View {
        if Self.shouldShowThreadNote(report, suggestion: suggestion),
           let note = report.threadNote?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
            Label(note, systemImage: "bubble.left.and.bubble.right")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Self.threadNoteIsConflict(report) ? warning : ink)
                .lineLimit(Self.threadNoteLineLimit)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel(note)
        } else if report.threadStatus == "unmatched" {
            Label("我没认出这段对话，先给你看项目记录。", systemImage: "questionmark.circle")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(warning)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel("我没认出这段对话，先给你看项目记录")
        } else if report.threadStatus == "project" {
            Label("还没认出当前对话，先给你看项目记录。", systemImage: "info.circle")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel("还没认出当前对话，先给你看项目记录")
        }
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private let panelPadding: CGFloat = 16

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            if let card = state.sessionCard {
                VStack(alignment: .leading, spacing: 9) {
                    VStack(alignment: .leading, spacing: 7) {
                        ForEach(Array(card.lines.enumerated()), id: \.offset) { index, line in
                            Text(verbatim: line)
                                .font(.system(size: index == 0 ? 22 : 18, weight: index == 0 ? .bold : .medium))
                                .foregroundStyle(.primary).lineSpacing(3)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: card)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                    .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
                    header
                }.fixedSize(horizontal: false, vertical: true)
                // Use the scroll view's ideal height in the same layout pass as the card.
                // Only the details shrink to fit when the panel reaches the screen limit.
                ScrollView { details }
            } else {
                header
                details
            }
        }
        .frame(maxHeight: state.sessionCard == nil ? nil : state.panelHeightLimit - 2 * panelPadding)
        .font(.system(size: 14)).buttonStyle(.plain).tint(ink).padding(panelPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 17))
        .overlay(RoundedRectangle(cornerRadius: 17).strokeBorder(.primary.opacity(0.13)))
        .background(GeometryReader { geo in
            Color.clear.onAppear { state.onResize?(geo.size.height) }
                .onChange(of: geo.size.height) { state.onResize?($0) }
        })
        .frame(maxHeight: .infinity, alignment: .bottom)
        .sheet(item: $state.draft) { draft in
            AdvisorEditor(state: state, edit: draft).interactiveDismissDisabled()
        }
        .onChange(of: state.path) { _ in reader.stop() }
        .onChange(of: state.suggestion) { _ in reader.stop() }
        .onChange(of: state.attachedPath) { _ in reader.stop() }
        .onChange(of: state.report?.revision) { _ in reader.stop() }
        .onChange(of: state.report?.threadStatus) { _ in reader.stop() }
        .onChange(of: state.report?.threadNote) { _ in reader.stop() }
        .onChange(of: state.busy) { busy in if busy { reader.stop() } }
        .onChange(of: state.replySuppressed) { _ in reader.stop() }
        .onChange(of: state.contextInvalidated) { invalidated in if invalidated { reader.stop() } }
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 9) {
            if let r = state.report {
                if state.page == .brief {
                    summary(r)
                } else if state.page == .chat {
                    discussion(r)
                } else {
                    sources(r)
                }
            } else if state.busy {
                ProgressView("读取进度…").controlSize(.small)
            } else {
                Button("选择项目…") { choose() }
            }
            if !state.notice.isEmpty {
                HStack {
                    Text(state.notice)
                    if state.failed { Button("重试") { state.retry() } }
                    Spacer()
                    Button("知道了") { state.notice = "" }
                }.foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var header: some View {
        HStack(spacing: 10) {
            Image(systemName: "sparkles").foregroundStyle(ink)
            Menu {
                ForEach(state.paths, id: \.self) { path in
                    Button(name(path)) { page(.brief); state.select(path) }
                }
                Divider()
                Button("其他项目…") { choose() }
            } label: {
                Text(name(state.path)).font(.system(size: 17, weight: .semibold)).lineLimit(1)
            }.menuStyle(.borderlessButton).fixedSize().frame(maxWidth: 210, alignment: .leading).clipped()
            Spacer(minLength: 0)
            if state.busy {
                ProgressView().controlSize(.small)
                Button("停止") { state.stop() }
            } else if state.page != .brief {
                Button("返回") { page(.brief) }.foregroundStyle(ink)
            } else if let other = state.previousPath, other != state.path {
                Button { state.select(other) } label: {
                    Label(name(other), systemImage: "arrow.left.arrow.right").lineLimit(1)
                }.foregroundStyle(.secondary).keyboardShortcut("[", modifiers: .command)
            }
            Menu {
                if let r = state.report {
                    Button("依据和原图") { page(.sources) }
                    Button("修改项目资料和路线图") { state.edit(r) }
                    Button("刷新进度") { state.load() }.keyboardShortcut("r")
                    if r.available {
                        Button(Self.cloudJudgmentLabel) { state.load(AdvisorModel.judgment) }
                            .help(Self.cloudJudgmentHelp)
                    }
                    if let text = visibleSuggestion {
                        Button("复制建议") { copy(text) }
                        Button(reader.speaking ? "停止朗读" : "朗读建议") { reader.toggle(text) }
                    }
                    if state.last != nil { Button("清除本次讨论") { state.forget() } }
                }
                Button("模型设置") { state.onDiscuss?(true); modelOptions = true }
            } label: { Image(systemName: "ellipsis.circle") }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().accessibilityLabel("更多")
            .popover(isPresented: $modelOptions) {
                VStack(alignment: .leading) {
                    Text("参谋模型").bold()
                    TextField("留空跟随默认模型", text: $state.model)
                    Button("完成") { modelOptions = false }
                }.padding().frame(width: 300)
            }.onChange(of: modelOptions) { on in if !on { state.onDiscuss?(state.page == .chat) } }
            Button { state.onDismiss?() } label: {
                Image(systemName: "xmark").frame(width: 21,height: 21)
            }.accessibilityLabel("关闭").keyboardShortcut(.cancelAction)
        }
    }

    private var outdatedButton: some View {
        Button("资料已变 ›") { page(.chat) }.foregroundStyle(warning).fixedSize()
    }

    @ViewBuilder private func summary(_ r: AdvisorReport) -> some View {
        let suggestion = visibleSuggestion
        if state.showsReportRecap {
            VStack(alignment: .leading, spacing: 5) {
                Text("当初为什么做").font(.system(size: 13, weight: .semibold)).foregroundStyle(ink)
                if r.vision.isEmpty {
                    Text("我还没找到这个项目的初衷。").foregroundStyle(.secondary)
                } else {
                    Text(Self.summaryBody(r.vision)).font(.system(size: 17, weight: .medium)).lineLimit(3).help(r.vision)
                }
            }
        }
        sessionNote(r, suggestion: suggestion)
        if state.showsReportRecap {
            if let current = r.current, !current.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "circle.fill").font(.system(size: 7)).foregroundStyle(ink)
                    Text("当前阶段 · \(current)").font(.system(size: 13, weight: .medium)).foregroundStyle(.secondary)
                }
            }
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Image(systemName: "clock.arrow.circlepath").foregroundStyle(ink)
                VStack(alignment: .leading, spacing: 3) {
                    Text("做到哪了").font(.system(size: 13, weight: .semibold)).foregroundStyle(ink)
                    Text(Self.summaryBody(r.progress)).font(.system(size: 16))
                        .lineLimit(Self.progressLineLimit(r.progress)).help(r.progress)
                }
                Spacer(minLength: 0)
                if state.outdated { outdatedButton }
            }
        } else if state.outdated {
            outdatedButton
        }
        let readonlyNext = readOnlyNext(r, suggestion: suggestion)
        // With an empty composer the reply card is the next step.  A separate
        // next-step line is useful only when the user already has a draft and
        // the project recommendation differs from its continuation.
        if state.hasPrefix && !r.next.isEmpty && !Self.isPlaceholder(r.next)
            && !Self.repeats(r.next, suggestion) && !Self.repeats(r.next, r.progress) {
            VStack(alignment: .leading, spacing: 3) {
                Text("接下来").font(.system(size: 13, weight: .semibold)).foregroundStyle(ink)
                Text(r.next).font(.system(size: 15, weight: .medium)).lineLimit(3).help(r.next)
            }
        }
        if let suggestion {
            // Capture everything the user saw while building this row.  The
            // action can run after an async report or a window reopen; it must
            // never read a newer sentence/token and fill that instead.
            let fillSelection = state.canFill
                ? AdvisorModel.FillSelection(windowID: state.fillWindowID, suggestion: suggestion,
                                             appendingDecision: state.appendingDecision,
                                             contextKey: state.fillContextKey)
                : nil
            Text(state.hasPrefix ? "续写" : "接下来")
                .font(.system(size: 13, weight: .semibold)).foregroundStyle(ink)
                .padding(.top, 2)
            Button {
                if let fillSelection { state.onFill?(fillSelection) }
                else { copy(suggestion) }
            } label: {
                HStack(spacing: 12) {
                    Text(verbatim: suggestion).multilineTextAlignment(.leading)
                        .font(.system(size: 16, weight: .medium)).lineSpacing(2).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    VStack(spacing: 2) {
                        Text(fillTitle).bold()
                        if state.canFill { Text("⌥ Tab").font(.system(size: 12)) }
                    }.fixedSize().foregroundStyle(ink)
                }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .background(ink.opacity(0.12), in: RoundedRectangle(cornerRadius: 11))
                    .contentShape(Rectangle())
            }.disabled(state.inserting || state.busy || state.isAsking)
                .accessibilityLabel((state.canFill ? "填入 " : "复制 ") + suggestion)
            if !state.insertionIssue.isEmpty {
                HStack {
                    Text(state.insertionIssue)
                    Spacer()
                    Button("复制这句") { copy(suggestion) }.foregroundStyle(ink)
                }
            }
            if let briefReason = Self.briefActionReason(r, suggestion: suggestion, threadNote: r.threadNote) {
                Text("理由 · " + briefReason)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .help(briefReason)
            }
        } else if state.continuationTimedOut && state.completing {
            HStack {
                Text("还没凑成完整一句。").foregroundStyle(.secondary)
                Button("先看项目记录") { state.showDecision = true; state.option = 0 }.foregroundStyle(ink)
            }
        } else if state.completing {
            Text("正在把这句话续完整…").foregroundStyle(.secondary)
        } else if let readonlyNext {
            VStack(alignment: .leading, spacing: 3) {
                Text("接下来").font(.system(size: 13, weight: .semibold)).foregroundStyle(ink)
                Text(readonlyNext).font(.system(size: 16, weight: .medium)).lineSpacing(2)
                    .lineLimit(3).help(readonlyNext)
            }
        } else if let reason = Self.visibleReason(r, suggestion: suggestion, readonlyNext: readonlyNext) {
            Text(reason).foregroundStyle(.secondary).lineLimit(3)
        }
        let showWhy = Self.shouldShowWhy(r, suggestion: suggestion, readonlyNext: readonlyNext,
                                         showDecision: state.showDecision)
        let source = Self.sourceLabel(r, suggestion: suggestion, readonlyNext: readonlyNext,
                                      continuing: state.option > 0 || state.completing)
        HStack(spacing: 14) {
            if showWhy {
                Button(state.expanded ? "收起" : "为什么 ›") { state.expanded.toggle() }
            }
            if let source {
                Text(source).foregroundStyle(.secondary)
            }
            if let portfolioSource = Self.portfolioSourceLabel(r) {
                Text(portfolioSource).foregroundStyle(.secondary).lineLimit(1)
            }
            if state.restored, let last = state.last { Text(last.time, style: .time).foregroundStyle(.secondary) }
            Spacer()
            Button(state.shouldReviewCurrentDecisionAnswer ? "看这次回答" : "聊一聊") { page(.chat) }
                .foregroundStyle(ink)
            if state.appendingDecision {
                Button("回到续写") { state.showDecision = false; state.option = 0 }
            } else if r.available && !state.completing {
                Button(Self.cloudJudgmentLabel) { state.load(AdvisorModel.judgment) }
                    .help(Self.cloudJudgmentHelp)
                    .disabled(state.busy)
            }
        }.font(.system(size: 13))
        if state.expanded && showWhy {
            if let extraNext = Self.expandableWhyNext(
                r, readonlyNext: readonlyNext, showDecision: state.showDecision,
                visibleReason: Self.visibleReason(r, suggestion: suggestion, readonlyNext: readonlyNext)) {
                Text((r.nextSource == "cloud" ? "云端判断 · " : "本地进度 · ") + extraNext).fontWeight(.medium)
            }
            let expandedReason = readonlyNext != nil
                ? r.reason
                : (Self.visibleReason(r, suggestion: suggestion, readonlyNext: readonlyNext)
                    ?? (state.option == 0 && !state.completing ? r.replyWhy : r.reason))
            if !Self.overlaps(expandedReason, Self.visibleReason(r, suggestion: suggestion, readonlyNext: readonlyNext)) {
                Text(expandedReason).foregroundStyle(.secondary)
            }
        }
    }

    private var fillTitle: String {
        if state.inserting { return "填入中" }
        if !state.canFill { return "复制" }
        if state.appendingDecision { return "追加" }
        return state.completing ? "补全" : "填入"
    }

    @ViewBuilder private func discussion(_ r: AdvisorReport) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if state.outdated, let last = state.last {
                        Text("资料已变 · 旧判断仅供参考").foregroundStyle(warning)
                        Text(last.exchange.reply)
                        Text(last.report.reply).foregroundStyle(.secondary)
                    }
                    if state.exchanges.isEmpty && !state.outdated {
                        Text(r.next).fontWeight(.medium)
                        Text(r.reason).foregroundStyle(.secondary)
                    }
                    ForEach(state.exchanges) { item in
                        Text(item.question == AdvisorModel.judgment ? "接下来做什么？" : item.question == AdvisorModel.decide ? "给个决定" : item.question)
                            .foregroundStyle(ink).frame(maxWidth: .infinity, alignment: .trailing)
                        Text(item.reply).textSelection(.enabled)
                    }
                    Color.clear.frame(height: 1).id("end")
                }.frame(maxWidth: .infinity,alignment: .leading)
            }.frame(height: 165).onAppear { proxy.scrollTo("end") }
            .onChange(of: state.exchanges.count) { _ in proxy.scrollTo("end") }
        }
        HStack {
            TextField("说说你的想法…", text: $state.question).textFieldStyle(.roundedBorder).focused($typing)
                .onSubmit { ask() }
            Button("追问") { ask() }.disabled(state.busy || state.question.isEmpty || state.contextInvalidated)
            if r.available {
                Button("给个决定") { state.load(AdvisorModel.decide) }.buttonStyle(.borderedProminent)
                    .disabled(state.busy || !state.question.isEmpty || state.contextInvalidated)
            }
        }
        Text(r.available ? "提问会带上脱敏资料和最近的聊天" : "本地可改愿景、路线图和决定").font(.system(size: 12)).foregroundStyle(.secondary)
    }
    private func ask() {
        guard !state.busy, !state.contextInvalidated,
              !state.question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        guard state.question.utf16.count <= 4000 else { state.notice = "问题请控制在 4000 字内。"; return }
        state.load(state.question)
    }

    private func sources(_ r: AdvisorReport) -> some View {
        ScrollView {
            VStack(alignment: .leading,spacing: 10) {
                HStack {
                    Text("依据").font(.system(size: 15, weight: .semibold)).foregroundStyle(ink)
                    Spacer()
                    Button("纠正当前位置") { state.edit(r, stage: r.current) }.foregroundStyle(ink)
                }
                if let original = r.map?.original, !original.isEmpty {
                    ScrollView(.horizontal) { Text(verbatim: original).font(.system(size: 14,design:.monospaced)).fixedSize() }
                }
                ForEach(r.cards.indices,id: \.self) { index in
                    Text(r.cards[index].name).bold().foregroundStyle(ink)
                    Text(verbatim: r.cards[index].excerpt).textSelection(.enabled)
                }
            }.frame(maxWidth:.infinity,alignment:.leading)
        }.frame(height:260)
    }
}

private struct AdvisorEditor: View {
    @ObservedObject var state: AdvisorModel
    @State var edit: AdvisorDraft
    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            Text("确认项目资料").font(.title.bold())
            Text("保存后用于下次简报，原图保持不变。").foregroundStyle(.secondary)
            Text("当初为什么做").bold()
            TextField("想解决什么问题？", text: $edit.notes.vision, axis: .vertical).lineLimit(1...4)
            Text("路线图 · 用 → 或换行分隔").bold()
            TextField("调研 → 验证 → 试用", text: $edit.outline, axis: .vertical).lineLimit(1...5)
            if let oldPin = state.report?.map?.pinned, !edit.steps.contains(oldPin) {
                Text("原先固定的「" + oldPin + "」不在新路线里，请重新选择位置。").foregroundStyle(.secondary)
            }
            Picker("当前位置", selection: $edit.pin) {
                Text("自动判断").tag("")
                ForEach(NSOrderedSet(array: edit.steps).array as? [String] ?? [], id: \.self) { Text($0).tag($0) }
            }.onChange(of: edit.outline) { _ in
                if !edit.steps.contains(edit.pin) { edit.pin = "" }
            }
            Text("重要决定和原因").bold()
            TextEditor(text: $edit.notes.decisions).frame(height: 90).border(Color.secondary.opacity(0.3))
            if !state.issue.isEmpty { Text(state.issue).foregroundStyle(.red) }
            HStack {
                Spacer()
                Button("取消") { state.discard() }.keyboardShortcut(.cancelAction)
                Button("确认保存") { state.confirm(edit) }.buttonStyle(.borderedProminent)
            }
        }.disabled(state.saving).font(.system(size: 17)).controlSize(.large).textFieldStyle(.roundedBorder).padding(24).frame(width: 540)
    }
}
