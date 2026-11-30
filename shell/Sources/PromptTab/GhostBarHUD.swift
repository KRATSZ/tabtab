import AppKit
import SwiftUI

private final class GhostPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    var hit: ((CGPoint) -> HUDLayout.Hit?)?
    var activateHit: ((HUDLayout.Hit) -> Void)?
    private var pressed: HUDLayout.Hit?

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
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

struct HUDContent: View {
    let brief: Brief?
    let continuation: String?
    let library: LibraryList?
    let project: String
    let loading: Bool
    let pasteEnabled: Bool
    let mode: ShortcutMode
    let numberShortcuts: Bool
    let text: AppText
    let select: ((Int) -> Void)?
    let dismiss: (() -> Void)?

    private var shortcut: String { mode == .coexist ? "⌥Tab" : "Tab" }
    private var prompts: ArraySlice<String> { brief?.nextPrompts.prefix(3) ?? [] }

    var body: some View {
        VStack(alignment: .leading, spacing: HUDLayout.spacing) {
            header
            if let library {
                libraryResults(library)
            } else if let continuation {
                line(continuation).font(.system(size: 13))
            } else {
                ForEach(prompts.indices, id: \.self, content: row)
                if !pasteEnabled, !prompts.isEmpty {
                    line(text("Focus the AI input to paste a draft")).font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
        }
        .padding(.horizontal, HUDLayout.horizontalInset)
        .padding(.vertical, HUDLayout.verticalInset)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var header: some View {
        HStack(spacing: 7) {
            line(project).font(.system(size: 12, weight: .semibold))
                .frame(maxWidth: 150, alignment: .leading).layoutPriority(1)
            if library == nil, continuation == nil {
                if loading {
                    ProgressView().controlSize(.mini)
                    line(text("Updating…")).foregroundStyle(.secondary)
                } else if let brief {
                    line(brief.statusLine).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 2)
            if pasteEnabled, !prompts.isEmpty || continuation != nil || library?.entries?.isEmpty == false {
                Text(shortcut)
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                    .padding(.horizontal, 5).padding(.vertical, 2)
                    .background(.primary.opacity(0.08), in: RoundedRectangle(cornerRadius: 4))
                    .fixedSize()
            }
            if let dismiss {
                Button(action: dismiss) {
                    Image(systemName: "xmark").font(.system(size: 9, weight: .semibold))
                        .frame(width: HUDLayout.closeSize, height: HUDLayout.closeSize).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .accessibilityLabel(text("Close suggestions"))
                .help(text("Close suggestions (Esc)"))
            }
        }
        .font(.system(size: 12))
        .frame(height: HUDLayout.headerHeight)
    }

    private func line(_ value: String) -> some View {
        Text(value).lineLimit(1).truncationMode(.tail).help(value)
    }

    private func row(_ index: Int) -> some View {
        let label = HStack(spacing: 8) {
            Text(String(index + 1))
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(index == 0 ? Color.accentColor : Color.secondary)
                .frame(width: 17, height: 17)
                .background(.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 4))
                .accessibilityHidden(true)
            line(prompts[index]).font(.system(size: 12))
            Spacer(minLength: 0)
            if numberShortcuts, pasteEnabled {
                Text("⌥" + String(index + 1)).font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(.secondary).fixedSize()
            }
        }
        .padding(.horizontal, 4)
        .frame(height: HUDLayout.rowHeight)
        .background(index == 0 ? Color.accentColor.opacity(0.09) : .clear, in: RoundedRectangle(cornerRadius: 5))
        .contentShape(Rectangle())

        return Group {
            if let select, pasteEnabled {
                Button { select(index) } label: { label }.buttonStyle(.plain)
            } else {
                label
            }
        }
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
                .frame(maxWidth: .infinity, minHeight: 21, alignment: .leading)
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

enum HUDLayout {
    static let horizontalInset: CGFloat = 13
    static let verticalInset: CGFloat = 9
    static let spacing: CGFloat = 5
    static let headerHeight: CGFloat = 19
    static let rowHeight: CGFloat = 21
    static let closeSize: CGFloat = 16

    enum Hit: Equatable { case suggestion(Int), dismiss }

    static func hit(at point: CGPoint, size: CGSize, suggestions: Int) -> Hit? {
        let y = size.height - point.y
        let right = size.width - horizontalInset
        guard point.x >= horizontalInset, point.x <= right else { return nil }
        if (verticalInset..<(verticalInset + headerHeight)).contains(y), point.x >= right - closeSize {
            return .dismiss
        }
        let firstRow = verticalInset + headerHeight + spacing
        for index in 0..<min(3, max(0, suggestions)) {
            let top = firstRow + CGFloat(index) * (rowHeight + spacing)
            if (top..<(top + rowHeight)).contains(y) { return .suggestion(index) }
        }
        return nil
    }
}

struct HUDPlacement {
    struct Display {
        let frame: CGRect
        let visibleFrame: CGRect
    }

    static func rows(brief: Brief?, continuation: String?, library: LibraryList?) -> Int {
        if let library { return library.entries?.count ?? 0 }
        return continuation == nil ? min(3, brief?.nextPrompts.count ?? 0) : 0
    }

    static func frame(
        for target: CGRect, primary: CGRect, displays: [Display], rows: Int, showsFooter: Bool = true
    ) -> CGRect? {
        // AX and AppKit both use points. Only the origin and vertical direction differ.
        let window = CGRect(x: target.minX, y: primary.maxY - target.maxY, width: target.width, height: target.height)
        guard rows >= 0, let screen = displays.max(by: {
            area($0.frame.intersection(window)) < area($1.frame.intersection(window))
        }) else { return nil }
        let usable = screen.visibleFrame.intersection(window)
        guard !usable.isNull else { return nil }
        let width = min(560, usable.width - 20)
        let height = CGFloat((showsFooter ? 57 : 38) + 26 * rows)
        guard width >= 160, usable.height >= height + 20 else { return nil }
        return CGRect(x: usable.midX - width / 2, y: usable.minY + 12, width: width, height: height)
    }

    private static func area(_ rect: CGRect) -> CGFloat { rect.isNull ? 0 : rect.width * rect.height }
}

@MainActor
final class GhostBarHUD {
    var isVisible: Bool { visible && panel.isVisible }
    var isLibraryVisible: Bool { isVisible && library != nil }
    var visibleContinuation: String? { isVisible ? continuation : nil }
    var suggestionCount: Int {
        isVisible && library == nil && continuation == nil ? min(3, brief?.nextPrompts.count ?? 0) : 0
    }

    private let panel = GhostPanel(
        contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered, defer: false)
    private let surface = NSVisualEffectView()
    private var hosting: HUDHostingView?
    private var brief: Brief?
    private var continuation: String?
    private var library: LibraryList?
    private var project = ""
    private var loading = false
    private var pasteEnabled = false
    private var mode: ShortcutMode = .coexist
    private var numberShortcuts = true
    private var visible = false
    private var visibilityRevision = 0
    var text = AppText()
    var select: ((Int) -> Void)?
    var dismiss: (() -> Void)?

    init() {
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isMovable = false
        panel.isReleasedWhenClosed = false
        panel.level = .floating
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .transient, .ignoresCycle]
        surface.material = .popover
        surface.blendingMode = .behindWindow
        surface.state = .active
        surface.wantsLayer = true
        surface.layer?.cornerRadius = 12
        surface.layer?.masksToBounds = true
        panel.contentView = surface
        panel.hit = { [weak self] point in
            guard let self, self.isVisible else { return nil }
            return HUDLayout.hit(at: point, size: self.panel.frame.size, suggestions: self.pasteEnabled ? self.suggestionCount : 0)
        }
        panel.activateHit = { [weak self] hit in
            switch hit {
            case .suggestion(let index): self?.select?(index)
            case .dismiss: self?.dismiss?()
            }
        }
    }

    func prompt(at index: Int) -> String? {
        guard (0..<suggestionCount).contains(index) else { return nil }
        return brief?.nextPrompts[index]
    }

    func containsPointer(_ point: CGPoint) -> Bool {
        guard isVisible, let primary = NSScreen.screens.first else { return false }
        return panel.frame.contains(CGPoint(x: point.x, y: primary.frame.maxY - point.y))
    }

    func hide() {
        guard visible else { return }
        visible = false
        panel.cancelPress()
        visibilityRevision += 1
        let revision = visibilityRevision
        panel.ignoresMouseEvents = true
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            panel.orderOut(nil)
            return
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.10
            panel.animator().alphaValue = 0
        } completionHandler: { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.visibilityRevision == revision else { return }
                self.panel.orderOut(nil)
            }
        }
    }

    func show(
        _ value: Brief?, continuation: String?, library: LibraryList?, on frame: CGRect,
        pasteEnabled: Bool, mode: ShortcutMode, project: String = "", loading: Bool = false,
        numberShortcuts: Bool = true
    ) {
        guard loading || library != nil || continuation != nil || value?.nextPrompts.isEmpty == false else {
            hide()
            return
        }
        let screens = NSScreen.screens
        let rows = HUDPlacement.rows(brief: value, continuation: continuation, library: library)
        let displays = screens.map { HUDPlacement.Display(frame: $0.frame, visibleFrame: $0.visibleFrame) }
        let showsFooter = !pasteEnabled || continuation != nil || library != nil || value?.nextPrompts.isEmpty != false
        guard let primary = screens.first,
            let placement = HUDPlacement.frame(
                for: frame, primary: primary.frame, displays: displays, rows: rows, showsFooter: showsFooter)
        else {
            hide()
            return
        }

        if hosting == nil || value != brief || continuation != self.continuation || library != self.library
            || pasteEnabled != self.pasteEnabled || mode != self.mode || project != self.project
            || loading != self.loading || numberShortcuts != self.numberShortcuts
        {
            brief = value
            self.continuation = continuation
            self.library = library
            self.pasteEnabled = pasteEnabled
            self.mode = mode
            self.project = project
            self.loading = loading
            self.numberShortcuts = numberShortcuts
            refreshContent()
        }
        if panel.frame != placement { panel.setFrame(placement, display: true) }
        guard !visible else { return }
        visible = true
        visibilityRevision += 1
        panel.ignoresMouseEvents = false
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if !panel.isVisible {
            panel.alphaValue = reduceMotion ? 1 : 0
            panel.orderFrontRegardless()
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = reduceMotion ? 0 : 0.10
            panel.animator().alphaValue = 1
        }
    }

    private func refreshContent() {
        panel.cancelPress()
        let content = HUDContent(
            brief: brief, continuation: continuation, library: library, project: project, loading: loading,
            pasteEnabled: pasteEnabled, mode: mode, numberShortcuts: numberShortcuts, text: text,
            select: { [weak self] index in self?.select?(index) }, dismiss: { [weak self] in self?.dismiss?() })
        if let hosting {
            hosting.rootView = content
            return
        }
        let view = HUDHostingView(rootView: content)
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
