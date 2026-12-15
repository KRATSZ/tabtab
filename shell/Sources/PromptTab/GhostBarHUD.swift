import AppKit
import SwiftUI

private final class GhostPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    var hit: ((CGPoint) -> HUDLayout.Hit?)?
    var activateHit: ((HUDLayout.Hit) -> Void)?
    private var pressed: HUDLayout.Hit?

    init(interactive: Bool = true) {
        super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        hidesOnDeactivate = false
        ignoresMouseEvents = !interactive
        level = .floating
        collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .transient, .ignoresCycle]
    }

    func makeSurface() -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .popover
        view.blendingMode = .behindWindow
        view.state = .active
        view.wantsLayer = true
        view.layer?.cornerRadius = 12
        contentView = view
        return view
    }

    func cancelPress() { pressed = nil }

    override func sendEvent(_ event: NSEvent) {
        // Handle clicks in the nonactivating panel without SwiftUI's key-window button tracking.
        switch event.type {
        case .leftMouseDown:
            pressed = hit?(event.locationInWindow)
            if pressed != nil { return }
        case .leftMouseUp:
            if let pressed {
                self.pressed = nil
                if hit?(event.locationInWindow) == pressed { activateHit?(pressed) }
                return
            }
        default: break
        }
        super.sendEvent(event)
    }
}

private final class HUDHostingView: NSHostingView<HUDContent> {
    var pointerMoved: ((CGPoint?) -> Void)?
    private var hoverTrackingArea: NSTrackingArea?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        guard hoverTrackingArea == nil else { return }
        let area = NSTrackingArea(rect: .zero, options: [.activeAlways, .inVisibleRect, .mouseEnteredAndExited, .mouseMoved],
                                  owner: self, userInfo: nil)
        addTrackingArea(area)
        hoverTrackingArea = area
    }

    override func mouseEntered(with event: NSEvent) { pointerMoved?(event.locationInWindow) }
    override func mouseMoved(with event: NSEvent) { pointerMoved?(event.locationInWindow) }
    override func mouseExited(with event: NSEvent) { pointerMoved?(nil) }
}

struct HUDChoices: Equatable {
    let title: String
    let options: [String]
    var accessibilityTitle: String? = nil
}

struct HUDContent: View {
    struct Recap {
        let expanded: Bool
        let hovering: Bool
        let toggle: () -> Void
    }

    let brief: Brief?
    let continuation: String?
    let library: LibraryList?
    let project: String
    let loading: Bool
    let pasteEnabled: Bool
    let mode: ShortcutMode
    let numberShortcuts: Bool
    let selectedIndex: Int?
    let rowHeight: CGFloat
    let hoveringClose: Bool
    let text: AppText
    let select: ((Int) -> Void)?
    let dismiss: (() -> Void)?
    var recap: Recap? = nil
    var mainline: HUDMainlineView? = nil
    var hoveredSuggestion: Int? = nil
    var hoveringUndo = false
    var usesViewHover = false
    var undo: (() -> Void)? = nil
    var appending = false
    var suggestionContent: HUDSuggestionContent? = nil
    var updating = false
    var choices: HUDChoices? = nil
    @Environment(\.colorScheme) private var colorScheme
    private var accent: Color { PromptTabColors.accent(for: colorScheme) }

    private var shortcut: String { mode == .coexist ? "⌥Tab" : "Tab" }
    private var prompts: ArraySlice<String> { brief?.nextPrompts.prefix(3) ?? [] }

    var body: some View {
        VStack(alignment: .leading, spacing: HUDLayout.spacing) {
            header
            if let mainline { mainline }
            if let undo { undoButton(undo) }
            if let library {
                libraryResults(library)
            } else if let continuation {
                line(continuation).font(.system(size: 14))
            } else if let choices {
                choiceButtons(choices)
            } else {
                if pasteEnabled || updating {
                    HStack(spacing: 7) {
                        if appending {
                            Text(text(SuggestionCopy.append))
                                .padding(.horizontal, 5)
                                .background(.primary.opacity(0.08), in: Capsule())
                        }
                        if updating {
                            Text(text(SuggestionCopy.updating))
                        } else if !prompts.isEmpty {
                            Text(text.format("Fill with %@ · Review before sending · Scroll long text", shortcut))
                        }
                    }
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .frame(height: HUDLayout.suggestionStatusHeight)
                }
                if let brief {
                    HUDSuggestionRows(
                        content: suggestionContent ?? HUDSuggestionContent(brief),
                        selectedIndex: selectedIndex, rowHeight: rowHeight,
                        pasteEnabled: pasteEnabled, numberShortcuts: numberShortcuts,
                        hoveredIndex: hoveredSuggestion, usesViewHover: usesViewHover, select: select
                    ).equatable()
                }
                if prompts.isEmpty {
                    line(text(loading ? "Getting suggestions ready…" : "No clear next step yet"))
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                }
                if !pasteEnabled, !prompts.isEmpty {
                    line(text("Focus the AI input to paste a draft")).font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
        }
        .padding(.horizontal, HUDLayout.horizontalInset)
        .padding(.vertical, HUDLayout.verticalInset)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private func choiceButtons(_ choices: HUDChoices) -> some View {
        VStack(alignment: .leading, spacing: HUDLayout.spacing) {
            Text(choices.title)
                .font(.system(size: 13, weight: .semibold))
                .lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(height: HUDLayout.choiceTitleHeight, alignment: .topLeading)
                .help(choices.title)
                .accessibilityLabel(choices.accessibilityTitle ?? choices.title)
            ForEach(choices.options.indices, id: \.self) { index in
                Button { select?(index) } label: {
                    HStack(spacing: 7) {
                        Text(choices.options[index]).lineLimit(2)
                        Spacer(minLength: 0)
                        Image(systemName: "arrow.right").accessibilityHidden(true)
                    }
                    .padding(.horizontal, 10)
                    .frame(height: rowHeight)
                    .background(accent.opacity(hoveredSuggestion == index ? 0.24 : 0.11),
                                in: RoundedRectangle(cornerRadius: 6))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(choices.options[index])
            }
        }
    }

    private func undoButton(_ action: @escaping () -> Void) -> some View {
        let title = text("Undo added text")
        return Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: "arrow.uturn.backward").accessibilityHidden(true)
                line(title).frame(maxWidth: .infinity, alignment: .leading)
                Text("⌥Z").monospaced().fixedSize()
            }
            .font(.system(size: 12, weight: .medium))
            .padding(.horizontal, 5)
            .frame(height: HUDLayout.undoHeight)
            .background(accent.opacity(hoveringUndo ? 0.20 : 0.10), in: RoundedRectangle(cornerRadius: 5))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .help(title + " (⌥Z)")
    }

    private var header: some View {
        HStack(spacing: HUDLayout.headerSpacing) {
            headerSummary
                .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                .clipped()
            headerControls.fixedSize()
        }
        .font(.system(size: 12))
        .frame(height: HUDLayout.headerHeight)
    }

    private var headerSummary: some View {
        HStack(spacing: HUDLayout.headerSpacing) {
            line(project).font(.system(size: 12, weight: .semibold))
                .frame(maxWidth: 150, alignment: .leading).layoutPriority(1)
            if let age = HUDFreshness.label(updatedAt: brief?.updatedAt, text: text) {
                Text(age)
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 4).padding(.vertical, 1)
                    .background(.primary.opacity(0.06), in: Capsule())
                    .fixedSize()
                    .accessibilityLabel(text.format("Updated %@", age))
            }
            if library == nil, continuation == nil {
                if loading, brief == nil, choices == nil {
                    ProgressView().controlSize(.mini)
                } else if let brief {
                    line(brief.statusLine).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 2)
        }
    }

    private var headerControls: some View {
        HStack(spacing: HUDLayout.headerSpacing) {
            if let recap { recapButton(recap) }
            if pasteEnabled, !prompts.isEmpty || continuation != nil || library?.entries?.isEmpty == false {
                Text(shortcut)
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .padding(.horizontal, 5).padding(.vertical, 2)
                    .background(.primary.opacity(0.08), in: RoundedRectangle(cornerRadius: 4))
                    .fixedSize()
                    .frame(width: recap == nil ? nil : HUDLayout.shortcutWidth(for: mode))
            }
            if let dismiss {
                Button(action: dismiss) {
                    Image(systemName: "xmark").font(.system(size: 12, weight: .semibold))
                        .frame(width: HUDLayout.closeSize, height: HUDLayout.closeSize).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .background(.primary.opacity(hoveringClose ? 0.10 : 0), in: RoundedRectangle(cornerRadius: 5))
                .accessibilityLabel(text("Close suggestions"))
                .help(text("Close suggestions (Esc)"))
            }
        }
    }

    private func recapButton(_ recap: Recap) -> some View {
        let tint: Color = recap.expanded ? accent : .primary
        let opacity = recap.expanded ? (recap.hovering ? 0.19 : 0.13) : (recap.hovering ? 0.11 : 0.06)
        let help = text(recap.expanded ? "Hide recap and current progress" : "Show recap and current progress")
        return Button(action: recap.toggle) {
            HStack(spacing: 4) {
                Text(text("Recap")).font(.system(size: 10, weight: .medium))
                Image(systemName: recap.expanded ? "chevron.up" : "chevron.down")
                    .font(.system(size: 7, weight: .semibold))
                    .accessibilityHidden(true)
            }
            .frame(width: HUDLayout.recapWidth, height: 18)
            .background(tint.opacity(opacity), in: Capsule())
            .frame(height: HUDLayout.headerHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(recap.expanded ? accent : Color.secondary)
        .accessibilityLabel(text("Recap"))
        .accessibilityHint(help)
        .help(help)
    }

    private func line(_ value: String) -> some View {
        Text(value).lineLimit(1).truncationMode(.tail).help(value)
    }

    @ViewBuilder
    private func libraryResults(_ list: LibraryList) -> some View {
        if let entries = list.entries {
            if entries.isEmpty {
                line(text("No matches")).font(.system(size: 13))
            }
            ForEach(entries.indices, id: \.self) { index in
                let prompt = entries[index]
                HStack(spacing: 7) {
                    Image(systemName: index == list.selection ? "largecircle.fill.circle" : "circle")
                        .font(.system(size: 10)).accessibilityHidden(true)
                    line(prompt.name).fontWeight(.semibold)
                    line(prompt.description).foregroundStyle(.secondary)
                }
                .font(.system(size: 12))
                .frame(maxWidth: .infinity, minHeight: HUDLayout.compactRowHeight, alignment: .leading)
                .accessibilityAddTraits(index == list.selection ? .isSelected : [])
            }
            if !entries.isEmpty {
                line(text("↑/↓ to select · Esc to close")).font(.system(size: 11)).foregroundStyle(.secondary)
            }
        } else {
            line(text("Searching prompts…")).font(.system(size: 13))
        }
    }
}

struct HUDMainlineView: View {
    let chain: [ChainStep]?
    let note: String?
    let mode: HUDMainline.Mode
    let expanded: Bool
    let height: CGFloat
    let metrics: HUDLayout.MainlineMetrics
    let text: AppText
    @Environment(\.colorScheme) private var colorScheme
    private var accent: Color { PromptTabColors.accent(for: colorScheme) }

    var route: FixedRoute? = nil
    @State private var diagram = false

    static func metrics(text: AppText, largeText: Bool) -> HUDLayout.MainlineMetrics {
        let size = max(largeText ? 19 : 13, NSFont.preferredFont(forTextStyle: .body, options: [:]).pointSize)
        let markerFont = NSFont.systemFont(ofSize: size - 2, weight: .medium)
        let markerWidth = (text("You are here") as NSString).size(withAttributes: [.font: markerFont]).width
        return .init(fontSize: size, currentWidth: max(58, ceil(markerWidth) + 14))
    }

    var body: some View {
        GeometryReader { geometry in
            let fixed = route?.steps.map { ChainStep(label: $0, state: $0 == route?.current ? .current : .next) }
            let content = HUDMainline.content(fixed ?? chain, mode: mode, expanded: expanded)
            if expanded {
                recap(content, width: geometry.size.width)
            } else {
                compact(content, width: geometry.size.width)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            }
        }
        .frame(height: height)
        .clipped()
    }

    @ViewBuilder
    private func compact(_ content: HUDMainline.Content, width: CGFloat) -> some View {
        switch content {
        case .steps(let steps):
            let arrows = CGFloat(steps.count - 1) * HUDLayout.MainlineMetrics.arrowWidth
            let available = max(0, width - arrows)
            let current = min(available, max(metrics.currentWidth, floor(available / CGFloat(steps.count))))
            let other = steps.count > 1 ? floor((available - current) / CGFloat(steps.count - 1)) : 0
            HStack(spacing: 0) {
                ForEach(steps.indices, id: \.self) { index in
                    let step = steps[index]
                    if index > 0 {
                        Text("→")
                            .font(.system(size: metrics.fontSize - 1))
                            .foregroundStyle(.secondary)
                            .frame(width: HUDLayout.MainlineMetrics.arrowWidth)
                            .accessibilityHidden(true)
                    }
                    chip(step, width: step.state == .current ? current : other)
                }
            }
        case .loading(let key):
            Text(text(route == nil ? key : "Stage unclear · Open recap")).font(.system(size: metrics.fontSize)).foregroundStyle(.secondary)
                .lineLimit(1).padding(.horizontal, 6)
        case .hidden:
            EmptyView()
        }
    }

    private func recap(_ content: HUDMainline.Content, width: CGFloat) -> some View {
        let inset = HUDLayout.MainlineMetrics.recapInset
        let spacing = HUDLayout.MainlineMetrics.gridSpacing
        let columns = metrics.recapColumns(contentWidth: width)
        let chipWidth = max(0, floor((width - 2 * inset - CGFloat(columns - 1) * spacing) / CGFloat(columns)))
        return ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: spacing) {
                if let route {
                    if !route.map.original.isEmpty {
                        HStack {
                            Button(text("Stages")) { diagram = false }.disabled(!diagram)
                            Button(text("Original roadmap")) { diagram = true }.disabled(diagram)
                        }
                        .buttonStyle(.bordered)
                    }
                    Text((route.map.pinned == nil ? text("Automatic from conversation") : text("Pinned stage"))
                         + " · " + (route.current ?? text("Not located")))
                        .font(.system(size: metrics.fontSize, weight: .semibold))
                    if diagram && !route.map.original.isEmpty {
                        ScrollView(.horizontal) {
                            Text(verbatim: route.map.original)
                                .font(.system(size: metrics.fontSize, design: .monospaced))
                                .fixedSize()
                        }
                    } else {
                        LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: columns), spacing: spacing) {
                            ForEach(route.steps.indices, id: \.self) { index in
                                let stage = route.steps[index]
                                Text(verbatim: stage)
                                    .font(.system(size: metrics.fontSize, weight: stage == route.current ? .bold : .regular))
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, minHeight: metrics.nodeHeight)
                                    .background(stage == route.current ? accent.opacity(0.22) : Color.primary.opacity(0.05),
                                                in: RoundedRectangle(cornerRadius: 6))
                            }
                        }
                    }
                } else if case .steps(let steps) = content {
                    LazyVGrid(columns: Array(repeating: GridItem(.fixed(chipWidth), spacing: spacing), count: columns),
                              alignment: .leading, spacing: spacing) {
                        ForEach(steps.indices, id: \.self) { index in chip(steps[index], width: chipWidth) }
                    }
                } else {
                    compact(content, width: width - 2 * inset)
                }
                Text(note ?? text(HUDMainline.emptyRecapKey))
                    .font(.system(size: metrics.fontSize))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(inset)
        }
        .background(.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 7))
    }

    private func chip(_ step: ChainStep, width: CGFloat) -> some View {
        let current = step.state == .current
        let done = step.state == .done
        let font = NSFont.systemFont(ofSize: metrics.fontSize, weight: current ? .bold : .medium)
        let checkWidth = done ? ceil(metrics.fontSize * 0.7) + 4 : 0
        let label = HUDMainline.fittedLabel(step.label, width: width - 12 - checkWidth) {
            ($0 as NSString).size(withAttributes: [.font: font]).width
        }
        let shape = RoundedRectangle(cornerRadius: 6)
        return VStack(spacing: 1) {
            HStack(spacing: 4) {
                if done { Image(systemName: "checkmark").font(.system(size: metrics.fontSize * 0.7, weight: .semibold)) }
                Text(label).font(.system(size: metrics.fontSize, weight: current ? .bold : .medium))
            }
            .foregroundStyle(done ? Color.secondary : Color.primary)
            if current {
                Text(text(step.state.accessibilityKey))
                    .font(.system(size: metrics.markerSize, weight: .medium))
                    .foregroundStyle(.secondary)
            }
        }
        .lineLimit(1)
        .padding(.horizontal, 6)
        .frame(width: width, height: metrics.nodeHeight)
        .background(current ? accent.opacity(0.18) : Color.primary.opacity(done ? 0.05 : 0.03), in: shape)
        .overlay {
            if step.state == .next { shape.strokeBorder(.secondary.opacity(0.6), style: StrokeStyle(lineWidth: 1, dash: [3, 2])) }
        }
        .clipped()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("\(step.label), \(text(step.state.accessibilityKey))"))
        .help(step.label)
    }
}

private struct HUDSuggestionRows: View, Equatable {
    let content: HUDSuggestionContent
    let selectedIndex: Int?
    let rowHeight: CGFloat
    let pasteEnabled: Bool
    let numberShortcuts: Bool
    let hoveredIndex: Int?
    let usesViewHover: Bool
    let select: ((Int) -> Void)?

    private var prompts: ArraySlice<String> { content.nextPrompts.prefix(3) }
    @State private var viewHover: Int?
    @Environment(\.colorScheme) private var colorScheme
    private var accent: Color { PromptTabColors.accent(for: colorScheme) }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.content == rhs.content && lhs.selectedIndex == rhs.selectedIndex && lhs.rowHeight == rhs.rowHeight
            && lhs.hoveredIndex == rhs.hoveredIndex && lhs.usesViewHover == rhs.usesViewHover
            && lhs.pasteEnabled == rhs.pasteEnabled && lhs.numberShortcuts == rhs.numberShortcuts
            && (lhs.select == nil) == (rhs.select == nil)
    }

    var body: some View {
        ForEach(prompts.indices, id: \.self, content: row)
    }

    private func row(_ index: Int) -> some View {
        let selected = index == selectedIndex
        let highlight = index == (usesViewHover ? viewHover : hoveredIndex) ? 0.20 : (selected ? 0.09 : 0)
        let label = HStack(spacing: 8) {
            Text(String(index + 1))
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(selected ? accent : Color.secondary)
                .frame(width: 17, height: 17)
                .background(.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 4))
                .accessibilityHidden(true)
            SuggestionReader(index: index, prompt: prompts[index], preview: content.draftPreviews[index],
                             size: rowHeight >= HUDLayout.largeRowHeight ? 18 : HUDLayout.suggestionFontSize)
                .frame(maxWidth: .infinity, maxHeight: rowHeight)
                .help(prompts[index])
                .accessibilityLabel(prompts[index])
            if numberShortcuts, pasteEnabled {
                Text("⌥" + String(index + 1)).font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary).fixedSize()
            }
        }
        .padding(.horizontal, 4)
        .frame(maxWidth: .infinity, minHeight: rowHeight, maxHeight: rowHeight)
        .background(accent.opacity(highlight), in: RoundedRectangle(cornerRadius: 5))
        .contentShape(Rectangle())

        return Group {
            if let select, pasteEnabled {
                Button { select(index) } label: { label }.buttonStyle(.plain)
            } else {
                label
            }
        }
        .onHover { hovering in
            guard usesViewHover else { return }
            if hovering { viewHover = index }
            else if viewHover == index { viewHover = nil }
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
        .help(prompts[index])
    }
}

@MainActor
final class GhostBarHUD {
    var isVisible: Bool { visible && panel.isVisible }
    var windowDiagnostics: String {
        let screen = panel.screen.map { "\($0.localizedName) \(NSStringFromRect($0.frame))" } ?? "-"
        return "panelVisible=\(panel.isVisible) hudFrame=\(NSStringFromRect(panel.frame)) screen=\(screen)"
    }
    var summonVisibilityIssue: SummonWatchdog.Reason? {
        SummonWatchdog.reason(hudVisible: visible, panelVisible: panel.isVisible, hudFrame: panel.frame,
                              screens: NSScreen.screens.map(\.frame))
    }
    var isLibraryVisible: Bool { isVisible && library != nil }
    var hasChoices: Bool { choices != nil }
    var visibleContinuation: String? { isVisible ? continuation : nil }
    var suggestionCount: Int {
        visiblePrompts.count
    }
    var visiblePrompts: ArraySlice<String> {
        isVisible && showsRecap && choices == nil ? brief?.nextPrompts.prefix(3) ?? [] : []
    }
    var selectedSuggestionIndex: Int? { selection.index(for: suggestionCount) }

    private let panel = GhostPanel()
    private lazy var surface = panel.makeSurface()
    private var hosting: HUDHostingView?
    private var brief: Brief?
    private var freshness: HUDFreshness.Value?
    private var continuation: String?
    private var library: LibraryList?
    private var choices: HUDChoices?
    private var project = ""
    private var loading = false
    private var pasteEnabled = false
    private var mode: ShortcutMode = .coexist
    private var numberShortcuts = true
    private var selection = HUDSuggestionSelection()
    private var rowHeight = HUDLayout.compactRowHeight
    private var recapExpanded = false
    private var progressHeight: CGFloat = 0
    private var mainlineMode = HUDMainline.Mode.hidden
    private var route: FixedRoute?
    private var mainlineMetrics = HUDLayout.MainlineMetrics()
    private var hoveredControl: HUDLayout.Hit?
    private var targetGeometry: (frame: CGRect, anchor: CGRect?)?
    private var placedFrame: CGRect?
    private var summonPlacement: (layout: HUDPlacement, recapExpanded: Bool)?
    private var summonSuggestions: SummonSuggestions?
    private var visible = false
    var text = AppText()
    var select: ((Int) -> Void)?
    var selectChoice: ((Int) -> Void)?
    var dismiss: (() -> Void)?
    var undo: (() -> Void)?
    private var showsUndo = false
    var isUndoVisible: Bool { isVisible && showsUndo }

    private var appending = false
    private var suggestionContent: HUDSuggestionContent?
    private var updating = false
    private var showsSuggestionStatus: Bool {
        showsRecap && choices == nil && (pasteEnabled || updating)
    }

    private var showsRecap: Bool { library == nil && continuation == nil }

    init() {
        #if DEBUG
        panel.title = "PromptTab HUD"
        #endif
        panel.isMovable = false
        panel.isReleasedWhenClosed = false
        panel.acceptsMouseMovedEvents = true
        panel.allowsToolTipsWhenApplicationIsInactive = true
        surface.layer?.masksToBounds = true
        panel.hit = { [weak self] point in
            guard let self, self.isVisible else { return nil }
            let suggestions = self.choices?.options.count ?? (self.pasteEnabled ? self.suggestionCount : 0)
            return HUDLayout.hit(
                at: point, size: self.surface.bounds.size, suggestions: suggestions, rowHeight: self.rowHeight,
                showsRecap: self.showsRecap,
                shortcutWidth: self.suggestionCount > 0 ? HUDLayout.shortcutWidth(for: self.mode) : nil,
                showsUndo: self.showsUndo, progressHeight: self.progressHeight,
                showsSuggestionStatus: self.showsSuggestionStatus, choiceTitle: self.choices != nil)
        }
        panel.activateHit = { [weak self] hit in
            switch hit {
            case .suggestion(let index): self?.activateRow(index)
            case .dismiss: self?.dismiss?()
            case .toggleRecap: self?.toggleRecap()
            case .undo: self?.undo?()
            }
        }
    }

    private func activateRow(_ index: Int) {
        if choices != nil { selectChoice?(index) }
        else { select?(index) }
    }

    func prompt(at index: Int) -> String? {
        guard (0..<suggestionCount).contains(index) else { return nil }
        return brief?.nextPrompts[index]
    }

    func application(at index: Int) -> SuggestionApplication? {
        guard let rows = summonSuggestions?.rows, rows.indices.contains(index) else { return nil }
        return rows[index].application
    }

    func resetSummon(active: Bool = false) {
        summonSuggestions = active ? SummonSuggestions() : nil
        summonPlacement = nil
    }

    func moveSelection(by step: Int) -> Bool {
        guard pasteEnabled, selection.move(by: step, count: suggestionCount) else { return false }
        refreshContent()
        return true
    }

    func pageSuggestion(by direction: Int) -> Bool {
        guard let index = selectedSuggestionIndex, let hosting else { return false }
        return SuggestionReader.page(in: hosting, index: index, direction: direction)
    }

    func containsPointer(_ point: CGPoint) -> Bool {
        guard isVisible, let primary = NSScreen.screens.first else { return false }
        return panel.frame.contains(CGPoint(x: point.x, y: primary.frame.maxY - point.y))
    }

    func hide(immediately: Bool = false) {
        recapExpanded = false
        guard visible || immediately else { return }
        visible = false
        hoveredControl = nil
        targetGeometry = nil
        placedFrame = nil
        panel.cancelPress()
        panel.ignoresMouseEvents = true
        panel.orderOut(nil)
    }

    func show(
        _ incoming: Brief?, continuation: String?, library: LibraryList?, on frame: CGRect, anchor: CGRect? = nil,
        pasteEnabled: Bool, mode: ShortcutMode, project: String = "", loading: Bool = false,
        numberShortcuts: Bool = true, showWhenEmpty: Bool = false, showsUndo: Bool = false, largeMainlineText: Bool = false,
        appending: Bool = false, draftPreview: HUDSuggestionText.Continuation? = nil,
        updating: Bool = false, choices: HUDChoices? = nil, application: SuggestionApplication = SuggestionApplication(), route: FixedRoute? = nil
    ) {
        let inSuggestions = library == nil && continuation == nil
        let fixedSummon = summonSuggestions != nil && inSuggestions
        var choices = inSuggestions ? choices : nil
        var value = incoming
        var suggestions = fixedSummon ? summonSuggestions : nil
        if var current = suggestions, choices == nil || !current.rows.isEmpty {
            current.append(incoming?.nextPrompts ?? [], application: application, preview: draftPreview)
            if !current.rows.isEmpty {
                choices = nil
                let metadata = incoming ?? brief ?? Brief(statusLine: "", nextPrompts: [], compactBrief: "")
                value = metadata.withPrompts(current.prompts)
                suggestions = current
            }
        }
        // An engine that stays silent still gets a calm header instead of an empty, broken-looking bar.
        guard showsUndo || showWhenEmpty || loading || library != nil || continuation != nil || value != nil || choices != nil else {
            hide()
            return
        }
        let geometry = (frame: frame, anchor: anchor)
        let keepRecapOpen = recapExpanded && inSuggestions
            && (fixedSummon || (project == self.project && value?.sessionKey == brief?.sessionKey))
        let routeChanged = self.route != route
        self.route = route
        let metrics = HUDMainlineView.metrics(text: text, largeText: largeMainlineText)
        let showsSuggestionStatus = library == nil && continuation == nil && choices == nil
            && (pasteEnabled || updating)
        let fixedPlacement = fixedSummon && mainlineMetrics == metrics && summonPlacement?.recapExpanded == keepRecapOpen ? summonPlacement?.layout : nil
        let fitWithRecap = keepRecapOpen ? fixedPlacement ?? placement(
            for: value, continuation: continuation, library: library, pasteEnabled: pasteEnabled,
            on: geometry, metrics: metrics, recapExpanded: true, showsUndo: showsUndo,
            showsSuggestionStatus: showsSuggestionStatus, choices: choices, fixedSummon: fixedSummon) : nil
        guard let placement = fitWithRecap ?? fixedPlacement ?? self.placement(
            for: value, continuation: continuation, library: library, pasteEnabled: pasteEnabled,
            on: geometry, metrics: metrics, showsUndo: showsUndo, showsSuggestionStatus: showsSuggestionStatus,
            choices: choices, fixedSummon: fixedSummon
        ) else {
            hide()
            return
        }
        targetGeometry = geometry
        let expanded = fitWithRecap != nil

        let oldPrompts = brief?.nextPrompts ?? []
        let newPrompts = value?.nextPrompts ?? []
        let keepsRows = newPrompts.starts(with: oldPrompts)
        let widthChanged = placedFrame?.width != placement.frame.width
        if !visible || !keepsRows || (library == nil) != (self.library == nil)
            || (continuation == nil) != (self.continuation == nil) || pasteEnabled != self.pasteEnabled
        {
            selection = HUDSuggestionSelection()
        }
        let newContent = value.map { brief in
            if let rows = suggestions?.rows, !rows.isEmpty {
                return HUDSuggestionContent(brief, draftPreviews: rows.map(\.preview))
            }
            return HUDSuggestionContent(brief, draftPreview: draftPreview)
        }
        let suggestionsChanged = newContent != suggestionContent
        let newFreshness = HUDFreshness.value(updatedAt: value?.updatedAt)
        let progressChanged = routeChanged || value?.chain != brief?.chain || (expanded && value?.recapNote != brief?.recapNote)
            || metrics != mainlineMetrics
        let interactionChanged = suggestionsChanged || continuation != self.continuation || library != self.library
            || choices != self.choices
            || pasteEnabled != self.pasteEnabled || mode != self.mode || numberShortcuts != self.numberShortcuts
            || showsUndo != self.showsUndo || appending != self.appending || updating != self.updating
            || rowHeight != placement.rowHeight || recapExpanded != expanded
            || progressHeight != placement.progressHeight || mainlineMode != placement.mainlineMode
        brief = value
        if hosting == nil || !visible || interactionChanged || newFreshness != freshness || progressChanged
            || project != self.project || loading != self.loading || widthChanged
        {
            freshness = newFreshness
            self.continuation = continuation
            self.library = library
            self.choices = choices
            self.pasteEnabled = pasteEnabled
            self.mode = mode
            self.project = project
            self.loading = loading
            self.numberShortcuts = numberShortcuts
            self.showsUndo = showsUndo
            self.appending = appending
            suggestionContent = newContent
            self.updating = updating
            mainlineMetrics = metrics
            mainlineMode = placement.mainlineMode
            progressHeight = placement.progressHeight
            recapExpanded = expanded
            rowHeight = placement.rowHeight
            if interactionChanged && !keepsRows {
                panel.cancelPress()
                hoveredControl = nil
            }
            refreshContent()
        }
        if placedFrame != placement.frame {
            placedFrame = placement.frame
            panel.cancelPress()
            panel.setFrame(placement.frame, display: true)
        }
        reveal()
        if fixedSummon, summonVisibilityIssue == nil {
            summonPlacement = (placement, expanded)
            summonSuggestions = suggestions
        }
        updateHover(at: panel.mouseLocationOutsideOfEventStream)
    }

    private func reveal() {
        guard !isVisible else { return }
        visible = true
        panel.ignoresMouseEvents = false
        panel.orderFrontRegardless()
    }

    private func placement(
        for brief: Brief?, continuation: String?, library: LibraryList?, pasteEnabled: Bool,
        on geometry: (frame: CGRect, anchor: CGRect?), metrics: HUDLayout.MainlineMetrics,
        recapExpanded: Bool = false, showsUndo: Bool = false, showsSuggestionStatus: Bool = false,
        choices: HUDChoices? = nil, fixedSummon: Bool = false
    ) -> HUDPlacement? {
        let screens = NSScreen.screens
        guard let primary = screens.first else { return nil }
        let contentRows = choices?.options.count ?? HUDPlacement.rows(brief: brief, continuation: continuation, library: library)
        let rows = fixedSummon ? 3 : contentRows
        let stableSuggestions = fixedSummon || (pasteEnabled && library == nil && continuation == nil && choices == nil)
        let wrapsSuggestions = stableSuggestions || (library == nil && continuation == nil && rows > 0)
        let showsFooter = choices == nil && (!pasteEnabled || continuation != nil || library != nil || brief?.nextPrompts.isEmpty != false)
        // Reserve space for the placeholder, choices and undo before showing any streamed rows.
        return HUDPlacement.fit(
            for: geometry.frame, primary: primary.frame,
            displays: screens.map { HUDPlacement.Display(frame: $0.frame, visibleFrame: $0.visibleFrame) },
            rows: rows,
            showsFooter: fixedSummon || showsFooter,
            wrapsSuggestions: wrapsSuggestions, anchor: geometry.anchor, recapExpanded: recapExpanded,
            showsUndo: fixedSummon || showsUndo, mainline: library == nil && continuation == nil ? metrics : nil,
            chainCount: route.map { max(10, $0.steps.count + 4) } ?? brief?.chain?.count ?? 0,
            showsSuggestionStatus: fixedSummon || showsSuggestionStatus,
            choiceTitle: fixedSummon || choices != nil, stableSuggestions: stableSuggestions)
    }

    private func toggleRecap() {
        guard isVisible, showsRecap, let targetGeometry,
            let placement = self.placement(
                for: brief, continuation: continuation, library: library, pasteEnabled: pasteEnabled,
                on: targetGeometry, metrics: mainlineMetrics, recapExpanded: !recapExpanded, showsUndo: showsUndo,
                showsSuggestionStatus: showsSuggestionStatus, choices: choices, fixedSummon: summonSuggestions != nil)
        else { return }

        recapExpanded.toggle()
        rowHeight = placement.rowHeight
        mainlineMode = placement.mainlineMode
        progressHeight = placement.progressHeight
        placedFrame = placement.frame
        if summonSuggestions != nil { summonPlacement = (placement, recapExpanded) }
        panel.cancelPress()
        hoveredControl = nil
        panel.setFrame(placement.frame, display: false)
        refreshContent()
    }

    private func updateHover(at point: CGPoint?) {
        let hit = point.flatMap { panel.hit?($0) }
        guard hit != hoveredControl else { return }
        hoveredControl = hit
        refreshContent()
    }

    private func refreshContent() {
        let hoveredSuggestion = if case .suggestion(let index) = hoveredControl { index } else { nil as Int? }
        let content = HUDContent(
            brief: brief, continuation: continuation, library: library, project: project, loading: loading,
            pasteEnabled: pasteEnabled, mode: mode, numberShortcuts: numberShortcuts,
            selectedIndex: selection.index(for: min(3, brief?.nextPrompts.count ?? 0)), rowHeight: rowHeight,
            hoveringClose: hoveredControl == .dismiss, text: text,
            select: { [weak self] index in self?.activateRow(index) }, dismiss: { [weak self] in self?.dismiss?() },
            recap: showsRecap ? HUDContent.Recap(expanded: recapExpanded, hovering: hoveredControl == .toggleRecap,
                                                 toggle: { [weak self] in self?.toggleRecap() }) : nil,
            mainline: progressHeight > 0 ? HUDMainlineView(chain: brief?.chain, note: brief?.recapNote,
                mode: mainlineMode, expanded: recapExpanded, height: progressHeight, metrics: mainlineMetrics, text: text, route: route) : nil,
            hoveredSuggestion: hoveredSuggestion, hoveringUndo: hoveredControl == .undo,
            undo: showsUndo ? { [weak self] in self?.undo?() } : nil,
            appending: appending, suggestionContent: suggestionContent, updating: updating, choices: choices)
        if let hosting {
            hosting.rootView = content
            return
        }
        let view = HUDHostingView(rootView: content)
        view.pointerMoved = { [weak self] point in self?.updateHover(at: point) }
        view.sizingOptions = []
        view.translatesAutoresizingMaskIntoConstraints = false
        surface.addSubview(view)
        NSLayoutConstraint.activate([
            view.leadingAnchor.constraint(equalTo: surface.leadingAnchor),
            view.trailingAnchor.constraint(equalTo: surface.trailingAnchor),
            view.topAnchor.constraint(equalTo: surface.topAnchor),
            view.bottomAnchor.constraint(equalTo: surface.bottomAnchor),
        ])
        hosting = view
    }
}

@MainActor
final class SummonNotice: NSObject {
    private let panel = GhostPanel(interactive: false)
    private lazy var surface = panel.makeSurface()
    private let label = NSTextField(wrappingLabelWithString: "")
    private let button = NSButton(title: "", target: nil, action: nil)
    private let dismissal = DeferredAction()
    private var lifetime = SummonNoticeLifetime()
    private var windowFrame: CGRect?
    private var action: (() -> Void)?
    var isVisible: Bool { panel.isVisible }

    override init() {
        super.init()
        #if DEBUG
        panel.title = "PromptTab Summon Notice"
        #endif
        label.font = .systemFont(ofSize: 14, weight: .medium)
        panel.level = .statusBar
        label.alignment = .center
        surface.addSubview(label)
        button.target = self
        button.action = #selector(activate)
        button.bezelStyle = .rounded
        surface.addSubview(button)
        panel.hit = { [weak self] point in
            self?.action != nil && self?.surface.bounds.contains(point) == true ? .suggestion(0) : nil
        }
        panel.activateHit = { [weak self] _ in self?.activate() }
    }

    func show(_ message: String, near window: CGRect?, buttonTitle: String? = nil, retain: Bool = false,
              action: (() -> Void)? = nil) {
        self.action = action
        panel.ignoresMouseEvents = action == nil
        guard lifetime.begin(message) else {
            move(near: window)
            return
        }
        panel.cancelPress()
        label.stringValue = message
        button.title = buttonTitle ?? ""
        button.isHidden = buttonTitle == nil
        layout(near: window)
        panel.orderFrontRegardless()
        dismissal.cancel()
        if !retain { dismissal.schedule(after: 2) { [weak self] in self?.hide() } }
    }

    func move(near window: CGRect?) {
        guard isVisible, window != windowFrame else { return }
        layout(near: window)
    }

    private func layout(near window: CGRect?) {
        let screens = NSScreen.screens
        guard let primary = screens.first else { return }
        windowFrame = window
        let appWindow = window.map {
            CGRect(x: $0.minX, y: primary.frame.maxY - $0.maxY, width: $0.width, height: $0.height)
        }
        let screen = appWindow.flatMap { frame in screens.first { $0.frame.contains(CGPoint(x: frame.midX, y: frame.midY)) } }
            ?? NSScreen.main ?? primary
        let visible = screen.visibleFrame
        let inset: CGFloat = 12
        let maxWidth = min(420, visible.width - 4 * inset)
        let size = label.attributedStringValue.boundingRect(
            with: CGSize(width: maxWidth, height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading])
        let buttonHeight: CGFloat = button.isHidden ? 0 : 30
        let width = max(ceil(size.width), button.isHidden ? 0 : min(maxWidth, button.intrinsicContentSize.width)) + 2 * inset
        let height = ceil(size.height) + buttonHeight + 2 * inset
        let panelSize = CGSize(width: width, height: height)
        let origin = SummonNoticePlacement.origin(size: panelSize, window: appWindow, visible: visible, inset: inset)
        panel.setFrame(CGRect(origin: origin, size: panelSize), display: false)
        label.frame = CGRect(x: inset, y: inset + buttonHeight, width: width - 2 * inset, height: ceil(size.height))
        button.frame = CGRect(x: inset, y: inset - 2, width: width - 2 * inset, height: buttonHeight)
    }

    @objc private func activate() { action?() }

    func hide() {
        dismissal.cancel()
        lifetime.end()
        windowFrame = nil
        action = nil
        panel.cancelPress()
        panel.orderOut(nil)
    }
}
