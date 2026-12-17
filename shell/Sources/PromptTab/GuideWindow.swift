import SwiftUI

struct GuideView: View {
    @ObservedObject var model: SettingsModel
    @State private var step: Int
    @State private var configureService = false
    @Environment(\.colorScheme) private var colorScheme
    let finish: (Bool) -> Void
    var text: AppText { model.text }

    init(model: SettingsModel, step: Int = 0, finish: @escaping (Bool) -> Void) {
        self.model = model
        _step = State(initialValue: step)
        self.finish = finish
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Label("Prompt Tab", systemImage: "text.bubble.fill")
                    .font(.headline).foregroundStyle(PromptTabColors.accent(for: colorScheme))
                Spacer()
                Text(text.format("Step %@ of 3", String(step + 1))).font(.callout).foregroundStyle(.secondary)
            }
            ProgressView(value: Double(step + 1), total: 3).labelsHidden()
            switch step {
            case 0:
                demo
            case 1:
                WindowHeading(text("Permissions"), subtitle: text("Allow access to identify the active conversation in DeepSeek Harness or Codex."))
                ScrollView { PermissionRows(model: model) }
            default:
                WindowHeading(text("AI Service"))
                SettingsCard {
                    Detail(text(GuideCopy.cloud))
                    Detail(text(GuideCopy.local))
                }
                Toggle(text("Open AI Service settings when I finish"), isOn: $configureService)
            }
            Spacer(minLength: 0)
            HStack {
                if step == 0 { Button(text("Close")) { finish(false) } }
                else { Button(text("Back")) { step -= 1 } }
                Spacer()
                if step == 2 {
                    Button(text("Done")) { finish(configureService) }.keyboardShortcut(.defaultAction)
                } else {
                    Button(text("Continue")) { step += 1 }.keyboardShortcut(.defaultAction)
                }
            }
        }
        .padding(27)
    }

    private var demo: some View {
        VStack(alignment: .leading, spacing: 16) {
            WindowHeading(text(GuideCopy.title))
            SettingsCard(spacing: 14) {
                ForEach(GuideCopy.steps, id: \.self) { key in
                    Text(text(key)).font(.system(size: 16)).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

enum GuideCopy {
    static let title = "Conversation cards for DeepSeek Harness and Codex"
    static let steps = [
        "In DeepSeek Harness or Codex, press ⌥Tab anywhere in a conversation.",
        "Read the recap and reminder. Notes save automatically for this conversation only.",
        "Press ⌥Tab again or Esc to close the card.",
    ]
    static let cloud = "To generate a recap and reminder, the configured AI service receives redacted excerpts from this conversation and its note."
    static let local = "Without an AI service, you can still save notes on this Mac."
}
