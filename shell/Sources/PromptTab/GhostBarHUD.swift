import AppKit
import SwiftUI

private final class GhostPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class HUDHostingView: NSHostingView<HUDContent> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

private struct HUDContent: View {
    let brief: Brief?
    let continuation: String?
    let library: LibraryList?
    let selection: Int
    let pasteEnabled: Bool
    let mode: ShortcutMode
    let select: (Int) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if let library {
                libraryResults(library)
            } else if let continuation {
                Text(continuation)
                    .font(.system(size: 13))
                    .lineLimit(1)
                    .help(continuation)
                Text((mode == .coexist ? "⌥Tab" : "Tab") + " to append")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
            } else if let brief {
                navigation(brief)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    @ViewBuilder
    private func libraryResults(_ list: LibraryList) -> some View {
        if let entries = list.entries {
            if entries.isEmpty {
                Text("No matches").font(.system(size: 13))
            }
            ForEach(entries.indices, id: \.self) { index in
                let prompt = entries[index]
                HStack(spacing: 7) {
                    Image(systemName: index == list.selection ? "largecircle.fill.circle" : "circle")
                        .font(.system(size: 10))
                        .accessibilityHidden(true)
                    Text(prompt.name).fontWeight(.semibold)
                    Text(prompt.description).foregroundStyle(.secondary)
                }
                .font(.system(size: 12))
                .lineLimit(1)
                .frame(maxWidth: .infinity, minHeight: 21, alignment: .leading)
                .accessibilityAddTraits(index == list.selection ? .isSelected : [])
            }
            if !entries.isEmpty {
                Text("↑/↓ to select · " + (mode == .coexist ? "⌥Tab" : "Tab") + " to paste · Esc to close")
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        } else {
            Text("Searching prompts…").font(.system(size: 13))
        }
    }

    @ViewBuilder
    private func navigation(_ brief: Brief) -> some View {
        Text(brief.statusLine)
            .font(.system(size: 13, weight: .semibold))
            .lineLimit(1)
            .help(brief.statusLine)
        ForEach(brief.nextPrompts.indices, id: \.self) { index in
            Button {
                select(index)
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: index == selection ? "largecircle.fill.circle" : "circle")
                        .font(.system(size: 10))
                        .accessibilityHidden(true)
                    Text(brief.nextPrompts[index]).lineLimit(1)
                }
                .font(.system(size: 12))
                .frame(maxWidth: .infinity, minHeight: 21, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(brief.nextPrompts[index])
            .accessibilityAddTraits(index == selection ? .isSelected : [])
        }
        Text(
            pasteEnabled
                ? (mode == .coexist ? "⌥Tab" : "Tab") + " to paste draft"
                : "Focus the AI input to paste a draft"
        )
        .font(.system(size: 11))
        .foregroundStyle(.secondary)
        .lineLimit(1)
    }
}

struct HUDPlacement {
    struct Display {
        let frame: CGRect
        let visibleFrame: CGRect
    }

    static func frame(for target: CGRect, primary: CGRect, displays: [Display], rows: Int) -> CGRect? {
        // AX and AppKit both use points. Only the origin and vertical direction differ.
        let window = CGRect(x: target.minX, y: primary.maxY - target.maxY, width: target.width, height: target.height)
        guard let screen = displays.max(by: {
            area($0.frame.intersection(window)) < area($1.frame.intersection(window))
        }) else { return nil }

        let usable = screen.visibleFrame.intersection(window)
        guard !usable.isNull else { return nil }
        let width = min(560, usable.width - 20)
        let height = CGFloat(57 + 26 * rows)
        guard width >= 160, usable.height >= height + 20 else { return nil }
        return CGRect(x: usable.midX - width / 2, y: usable.minY + 12, width: width, height: height)
    }

    private static func area(_ rect: CGRect) -> CGFloat { rect.isNull ? 0 : rect.width * rect.height }
}

@MainActor
final class GhostBarHUD {
    var selectedPrompt: String? {
        guard let brief, brief.nextPrompts.indices.contains(selection) else { return nil }
        return brief.nextPrompts[selection]
    }
    var isVisible: Bool { panel.isVisible }
    var isLibraryVisible: Bool { isVisible && library != nil }
    var visibleContinuation: String? { isVisible ? continuation : nil }

    private let panel = GhostPanel(
        contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered, defer: false)
    private let surface = NSVisualEffectView()
    private var hosting: HUDHostingView?
    private var selection = 0
    private var brief: Brief?
    private var continuation: String?
    private var library: LibraryList?
    private var pasteEnabled = false
    private var mode: ShortcutMode = .coexist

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
    }

    func hide() {
        panel.orderOut(nil)
        brief = nil
        continuation = nil
        library = nil
        selection = 0
        hosting?.removeFromSuperview()
        hosting = nil
    }

    func show(
        _ value: Brief?, continuation: String?, library: LibraryList?, on frame: CGRect,
        pasteEnabled: Bool, mode: ShortcutMode
    ) {
        guard library != nil || continuation != nil || value?.nextPrompts.isEmpty == false else {
            hide()
            return
        }
        let screens = NSScreen.screens
        let rows = library != nil ? library?.entries?.count ?? 0
            : (continuation == nil ? value?.nextPrompts.count ?? 0 : 0)
        let displays = screens.map { HUDPlacement.Display(frame: $0.frame, visibleFrame: $0.visibleFrame) }
        guard let primary = screens.first,
            let placement = HUDPlacement.frame(for: frame, primary: primary.frame, displays: displays, rows: rows)
        else {
            hide()
            return
        }

        if value != brief || continuation != self.continuation || library != self.library
            || pasteEnabled != self.pasteEnabled || mode != self.mode
        {
            let previous = selectedPrompt
            selection = previous.flatMap { value?.nextPrompts.firstIndex(of: $0) } ?? 0
            brief = value
            self.continuation = continuation
            self.library = library
            self.pasteEnabled = pasteEnabled
            self.mode = mode
            refreshContent()
        }
        if panel.frame != placement { panel.setFrame(placement, display: true) }
        if !panel.isVisible { panel.orderFrontRegardless() }
    }

    private func refreshContent() {
        let content = HUDContent(
            brief: brief, continuation: continuation, library: library, selection: selection,
            pasteEnabled: pasteEnabled,
            mode: mode
        ) { [weak self] index in
            self?.selection = index
            self?.refreshContent()
        }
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
