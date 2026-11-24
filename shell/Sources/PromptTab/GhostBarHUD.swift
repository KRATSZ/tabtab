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
    let brief: Brief
    let selection: Int
    let pasteEnabled: Bool
    let mode: ShortcutMode
    let select: (Int) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(brief.statusLine)
                .font(.system(size: 13, weight: .semibold))
                .lineLimit(1)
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
            Text(pasteEnabled
                 ? (mode == .coexist ? "⌥Tab" : "Tab") + " to paste draft"
                 : "Focus the AI input to paste a draft")
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

final class GhostBarHUD {
    var selectedPrompt: String? {
        guard let brief, brief.nextPrompts.indices.contains(selection) else { return nil }
        return brief.nextPrompts[selection]
    }
    var isVisible: Bool { panel.isVisible }

    private let panel = GhostPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                   backing: .buffered, defer: false)
    private let surface = NSVisualEffectView()
    private var hosting: HUDHostingView?
    private var selection = 0
    private var brief: Brief?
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
        surface.material = .hudWindow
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
        selection = 0
    }

    func show(_ value: Brief, on frame: CGRect, pasteEnabled: Bool, mode: ShortcutMode) {
        guard let primary = NSScreen.screens.first else { hide(); return }
        let rect = CGRect(x: frame.minX, y: primary.frame.maxY - frame.maxY, width: frame.width, height: frame.height)
        guard let screen = NSScreen.screens.max(by: {
            area($0.frame.intersection(rect)) < area($1.frame.intersection(rect))
        }), area(screen.frame.intersection(rect)) > 0 else { hide(); return }

        if value != brief || pasteEnabled != self.pasteEnabled || mode != self.mode {
            let previous = selectedPrompt
            selection = previous.flatMap { value.nextPrompts.firstIndex(of: $0) } ?? 0
            brief = value
            self.pasteEnabled = pasteEnabled
            self.mode = mode
            refreshContent()
        }
        let usable = screen.visibleFrame
        let width = min(560, rect.width - 20, usable.width - 20)
        let height = CGFloat(57 + 26 * value.nextPrompts.count)
        guard width >= 180, usable.height >= height else { hide(); return }
        let x = max(usable.minX + 8, min(rect.midX - width / 2, usable.maxX - width - 8))
        let y = max(usable.minY + 8, min(rect.minY + 12, usable.maxY - height))
        let placement = CGRect(x: x, y: y, width: width, height: height)
        if panel.frame != placement { panel.setFrame(placement, display: true) }
        if !panel.isVisible { panel.orderFrontRegardless() }
    }

    private func area(_ rect: CGRect) -> CGFloat { rect.isNull ? 0 : rect.width * rect.height }

    private func refreshContent() {
        guard let brief else { return }
        let content = HUDContent(brief: brief, selection: selection, pasteEnabled: pasteEnabled, mode: mode) { [weak self] index in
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
            view.bottomAnchor.constraint(equalTo: surface.bottomAnchor)
        ])
        hosting = view
    }
}
