import SwiftUI

struct CardView: View {
    @ObservedObject var state: CardModel
    @Environment(\.colorScheme) private var scheme
    @FocusState private var editing: Bool

    private let text = AppText()
    private var accent: Color { PromptTabColors.accent(for: scheme) }

    var body: some View {
        VStack(spacing: 0) {
            header
            ScrollView {
                recap
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 20)
                    .padding(.bottom, 18)
            }
            .id(state.card == .loading)
            Divider().padding(.horizontal, 20)
            notes.fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxHeight: state.panelHeightLimit)
        .fixedSize(horizontal: false, vertical: true)
        .foregroundStyle(.primary)
        .tint(accent)
        .background(Color(nsColor: .windowBackgroundColor), in: RoundedRectangle(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(.primary.opacity(0.13)))
        .background(GeometryReader { geo in
            Color.clear.onAppear { state.onResize?(geo.size.height) }
                .onChange(of: geo.size.height) { state.onResize?($0) }
        })
        .frame(maxHeight: .infinity, alignment: .bottom)
    }

    private var header: some View {
        HStack(spacing: 5) {
            Text(verbatim: state.heading)
                .font(.system(size: 14, weight: .medium))
                .lineLimit(1).truncationMode(.middle)
                .help(state.heading)
            Spacer(minLength: 4)
            icon("arrow.clockwise", text("Refresh")) { state.refreshCard() }
                .disabled(state.loading || state.card == .unmatched)
            icon("xmark", text("Close")) { state.onDismiss?() }
        }
        .foregroundStyle(.secondary)
        .padding(.leading, 20).padding(.trailing, 12)
        .padding(.vertical, 11)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func icon(_ symbol: String, _ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 14, weight: .medium))
                .frame(width: 28, height: 28)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title).help(title)
    }

    @ViewBuilder private var recap: some View {
        if case let .ready(title, why, progress, remind) = state.card {
            VStack(alignment: .leading, spacing: 15) {
                Text(verbatim: title)
                    .font(.system(size: 21, weight: .bold))
                    .lineLimit(1).minimumScaleFactor(0.8).help(title)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityLabel(text("Topic")).accessibilityValue(title)
                field(text("Why"), why)
                field(text("Progress"), progress)
                field(text("Reminder"), remind, emphasized: true)
                    .padding(.horizontal, 13).padding(.vertical, 11)
                    .background(accent.opacity(scheme == .dark ? 0.14 : 0.08), in: RoundedRectangle(cornerRadius: 10))
            }
            .fixedSize(horizontal: false, vertical: true)
        } else if let message = state.card.message {
            VStack(spacing: 12) {
                if state.card == .loading { ProgressView().controlSize(.small) }
                Text(verbatim: text(message))
                    .font(.system(size: 16))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .lineSpacing(4)
                    .fixedSize(horizontal: false, vertical: true)
                if state.card == .unavailable(.unconfigured) {
                    Button(text("Open Settings")) { state.onSettings?() }
                }
            }
            .padding(.horizontal, 14)
            .frame(maxWidth: .infinity, minHeight: 105)
        }
    }

    private func field(_ label: String, _ value: String, emphasized: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(verbatim: label)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(emphasized ? accent : .secondary)
            Text(verbatim: value)
                .font(.system(size: 16, weight: emphasized ? .medium : .regular))
                .lineSpacing(4)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var notes: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack {
                Text(text("Conversation note")).font(.system(size: 14, weight: .semibold))
                Spacer()
                Text(verbatim: saveLabel)
                    .font(.system(size: 13))
                    .foregroundStyle(state.noteSaveState == .failed ? Color.red : .secondary)
            }
            ZStack(alignment: .topLeading) {
                if let id = state.noteSessionId {
                    TextEditor(text: Binding(
                        get: { state.noteSessionId == id ? state.noteText : "" },
                        set: { state.editNote($0, for: id) }))
                        .id(id)
                        .font(.system(size: 16))
                        .scrollContentBackground(.hidden)
                        .padding(.horizontal, 7).padding(.vertical, 10)
                        .focused($editing)
                        .accessibilityLabel(text("Conversation note"))
                    if state.noteText.isEmpty {
                        placeholder(text("Write ideas or to-dos here. Changes save automatically…"))
                    }
                } else {
                    placeholder(text("Send your first message to start taking notes."))
                }
            }
            .frame(maxWidth: .infinity, minHeight: 128, maxHeight: 128, alignment: .topLeading)
            .background(Color(nsColor: .textBackgroundColor).opacity(state.noteSessionId == nil ? 0.35 : 0.85),
                        in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10)
                .strokeBorder(editing ? accent.opacity(0.72) : Color.primary.opacity(0.15), lineWidth: editing ? 1.5 : 1)
                .allowsHitTesting(false))
        }
        .padding(.horizontal, 20).padding(.top, 15).padding(.bottom, 19)
    }

    private func placeholder(_ text: String) -> some View {
        Text(verbatim: text).font(.system(size: 15)).foregroundStyle(.secondary)
            .padding(12).allowsHitTesting(false)
    }

    private var saveLabel: String {
        switch state.noteSaveState {
        case .idle, .dirty: return ""
        case .saving: return text("Saving…")
        case .saved: return text("Saved")
        case .failed: return state.noteTooLong ? text("Couldn’t save. Shorten the note to 64 KiB or less.") : text("Couldn’t save.")
        }
    }
}
