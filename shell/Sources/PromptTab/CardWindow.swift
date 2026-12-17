import AppKit
import Carbon
import SwiftUI

final class CardPanel: NSPanel {
    var acceptsTyping = false
    var dismiss: (() -> Void)?
    override var canBecomeKey: Bool { acceptsTyping }
    override var canBecomeMain: Bool { false }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown, event.keyCode == kVK_Escape {
            // NSPanel's default Escape handling can close the panel during composition.
            // Cancel only the marked range, preserving the already committed note.
            if let editor = firstResponder as? NSTextView, editor.hasMarkedText() {
                editor.insertText("", replacementRange: editor.markedRange())
                editor.inputContext?.discardMarkedText()
            } else {
                dismiss?()
            }
            return
        }
        super.sendEvent(event)
    }

    override func performClose(_ sender: Any?) { dismiss?() }
}

private final class CardHosting: NSHostingView<CardView> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

@MainActor
final class CardWindow {
    let state: CardModel
    private let panel = CardPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                     backing: .buffered, defer: false)
    private(set) var destination: ActiveTarget?
    private(set) var presentationID = UUID()
    private var height: CGFloat = 365
    private var outsideMonitor: Any?
    var visible: Bool { panel.isVisible }
    var interacting: Bool { visible && (panel.isKeyWindow || NSApp.keyWindow === panel) }

    init(engine: CardEngine, openSettings: @escaping () -> Void) {
        state = CardModel(engine: engine)
        panel.title = AppText()("Conversation Card · Prompt Tab")
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.level = .floating
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
        panel.acceptsTyping = true
        panel.isMovableByWindowBackground = false
        panel.allowsToolTipsWhenApplicationIsInactive = true
        let host = CardHosting(rootView: CardView(state: state))
        host.sizingOptions = []
        panel.contentView = host
        state.onResize = { [weak self] h in
            guard let self, h > 0, self.height != ceil(h) else { return }
            self.height = ceil(h)
            self.place()
        }
        state.onDismiss = { [weak self] in self?.hide() }
        panel.dismiss = state.onDismiss
        state.onSettings = { [weak self] in
            self?.hide()
            openSettings()
        }
    }

    func show(target: ActiveTarget, detector: ActiveTargetDetector) {
        guard TargetPolicy.supportedCardBundles.contains(target.appBundle) else { return }
        if visible { hide() }
        presentationID = UUID()
        destination = target
        if let session = CardSession.forTarget(target) {
            state.open(session) { detector.readViewport(for: target, completion: $0) }
        } else {
            state.showUnmatched()
        }
        place()
        panel.orderFrontRegardless()
        // Global monitors only see events delivered to other apps. A sidebar click may switch
        // between two threads with identical titles, so close and flush before the next summon.
        outsideMonitor = NSEvent.addGlobalMonitorForEvents(
            matching: [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]
        ) { [weak self] event in
            guard let self else { return }
            if event.type == .keyDown && (event.keyCode != kVK_Escape || self.interacting) { return }
            self.hide()
        }
    }

    func update(_ target: ActiveTarget) {
        guard visible, let destination else { return }
        guard destination.sameSwitch(as: target) else { hide(); return }
        guard !interacting else { return }
        if target.inputFrame != destination.inputFrame || target.frame != destination.frame {
            self.destination = target
            place()
        }
    }

    func hide() {
        if let outsideMonitor { NSEvent.removeMonitor(outsideMonitor) }
        outsideMonitor = nil
        panel.makeFirstResponder(nil)
        state.close()
        panel.orderOut(nil)
        destination = nil
    }

    private func place() {
        let screens = NSScreen.screens
        guard let target = destination, let primary = screens.first else { return }
        let anchor = target.inputFrame ?? target.frame
        let middle = CGPoint(x: anchor.midX, y: primary.frame.maxY - anchor.midY)
        let screen = screens.first { $0.frame.contains(middle) } ?? primary
        let area = screen.visibleFrame.insetBy(dx: 10, dy: 10)
        let limit = min(680, area.height)
        if state.panelHeightLimit != limit { state.panelHeightLimit = limit }
        panel.setFrame(Self.placement(window: target.frame, input: target.inputFrame, height: min(height, limit),
                                      primaryTop: primary.frame.maxY, area: area), display: true)
    }

    static func placement(window: CGRect, input: CGRect?, height: CGFloat, primaryTop: CGFloat, area: CGRect) -> CGRect {
        let w = min(448, area.width), h = min(height, area.height)
        let x: CGFloat, y: CGFloat
        if let input {
            x = input.midX - w / 2
            let above = primaryTop - input.minY + 9
            let below = primaryTop - input.maxY - 9 - h
            y = above + h <= area.maxY || below < area.minY ? above : below
        } else {
            x = max(window.midX - w / 2, window.maxX - w - 24)
            y = primaryTop - window.maxY + min(80, window.height * 0.10)
        }
        return CGRect(x: min(max(area.minX, x), area.maxX - w), y: min(max(area.minY, y), area.maxY - h),
                      width: w, height: h).integral
    }
}
