import AppKit
import SwiftUI

/// Keep the non-activating panel's click targets fixed. Long text scrolls inside its row.
struct SuggestionReader: NSViewRepresentable {
    let index: Int
    let prompt: String
    let preview: HUDSuggestionText.Continuation?
    let size: CGFloat

    final class Reader: NSScrollView {
        let body = NSTextView()
        var row = 0
        var content: NSAttributedString?
        override func layout() {
            super.layout()
            guard let container = body.textContainer, let layout = body.layoutManager else { return }
            let width = max(1, contentSize.width)
            container.containerSize = .init(width: width, height: .greatestFiniteMagnitude)
            layout.ensureLayout(for: container)
            let height = ceil(layout.usedRect(for: container).height)
            let inset = max(0, floor((contentSize.height - height) / 2))
            if body.textContainerInset.height != inset { body.textContainerInset = .init(width: 0, height: inset) }
            let frame = NSSize(width: width, height: max(height + 2, contentSize.height))
            if body.frame.size != frame { body.setFrameSize(frame) }
        }
    }

    func makeNSView(context: Context) -> Reader {
        let scroll = Reader()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.verticalScrollElasticity = .none
        let body = scroll.body
        body.drawsBackground = false
        body.isEditable = false
        body.isSelectable = false
        body.isVerticallyResizable = false
        body.textContainer?.widthTracksTextView = false
        body.textContainer?.lineFragmentPadding = 0
        scroll.documentView = body
        return scroll
    }

    func updateNSView(_ scroll: Reader, context: Context) {
        scroll.row = index
        let font = NSFont.systemFont(ofSize: size, weight: .medium)
        let value = NSMutableAttributedString(string: preview?.draftTail ?? "",
            attributes: [.font: font, .foregroundColor: NSColor.secondaryLabelColor])
        value.append(NSAttributedString(string: preview?.displayedSuffix(prompt) ?? prompt,
            attributes: [.font: font, .foregroundColor: NSColor.labelColor]))
        guard scroll.content != value else { return }
        scroll.content = value
        scroll.body.textStorage?.setAttributedString(value)
        scroll.needsLayout = true
        scroll.contentView.scroll(to: .zero)
    }

    static func page(in view: NSView, index: Int, direction: Int) -> Bool {
        if let scroll = view as? Reader, scroll.row == index {
            let clip = scroll.contentView
            let limit = scroll.body.frame.height - clip.bounds.height
            guard limit > 2 else { return false }
            let stride = max(12, clip.bounds.height - 25)
            clip.scroll(to: CGPoint(x: 0, y: min(limit, max(0, clip.bounds.minY + CGFloat(direction) * stride))))
            scroll.reflectScrolledClipView(clip)
            return true
        }
        return view.subviews.contains { page(in: $0, index: index, direction: direction) }
    }
}
