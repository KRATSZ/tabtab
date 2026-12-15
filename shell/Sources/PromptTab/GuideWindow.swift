import SwiftUI

struct GuideView: View {
    @ObservedObject var model: SettingsModel
    @State private var step: Int
    @State private var configureService = false
    @State private var demoSelection: Int?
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
                WindowHeading(text("Allow keyboard shortcuts"),
                              subtitle: text("Open System Settings and turn on both permissions for Prompt Tab."))
                ScrollView { PermissionRows(model: model) }
            default:
                WindowHeading(text("Make it yours"),
                              subtitle: text("Choose your shortcut and decide whether to connect an AI service."))
                SettingsCard { ShortcutOptions(model: model) }
                Toggle(text("Open AI Service settings when I finish"), isOn: $configureService)
                Detail(text("You can skip setup and use local suggestions without internet."))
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
        let example = HUDExample.brief(text)
        return VStack(alignment: .leading, spacing: 10) {
            WindowHeading(text(GuideCopy.title))
            VStack(alignment: .leading, spacing: 6) {
                ForEach(GuideCopy.steps(for: model.trigger, numberShortcuts: model.numberShortcuts), id: \.self) { key in
                    Text(text(key)).font(.system(size: 14)).fixedSize(horizontal: false, vertical: true)
                }
            }
            SettingsCard(spacing: 0) {
                HUDContent(brief: example, continuation: nil, library: nil, project: text("Demo Project"),
                           loading: false, pasteEnabled: true, mode: model.shortcut, numberShortcuts: model.numberShortcuts,
                           selectedIndex: demoSelection ?? 0, rowHeight: HUDLayout.expandedRowHeight, hoveringClose: false,
                           text: text, select: { demoSelection = $0 }, dismiss: nil, usesViewHover: true)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let demoSelection {
                let draft = example.nextPrompts[demoSelection]
                LabeledContent(text("Demo draft")) { Text(draft).lineLimit(1).help(draft) }
                    .font(.callout)
            }
        }
    }
}

package enum GuideCopy {
    package static let title = "How to add a suggestion"

    package static func steps(for trigger: HUDTriggerMode, numberShortcuts: Bool) -> [String] {
        let start = switch trigger {
        case .manual: ["First, click the AI chat input.", "Press Option + Space to open suggestions."]
        case .automatic: ["Click the AI chat input to see suggestions automatically."]
        }
        let add = numberShortcuts
            ? "Press Option + 1 or click a suggestion to add it to your draft."
            : "Click a suggestion to add it to your draft."
        return start + [add, "Check your draft before sending it yourself. Prompt Tab never sends it for you."]
    }
}

package enum HUDExample {
    package static let promptKeys = [
        "Review the export flow and list its edge cases (edge cases only, no code changes).",
        "Run the export tests and summarize the results (paste failures verbatim).",
        "Draft a short release note for this change (three sentences at most).",
    ]

    static func brief(_ text: AppText) -> Brief {
        Brief(
            statusLine: text("The export flow is ready for review."),
            nextPrompts: promptKeys.map { text($0) }, compactBrief: "")
    }
}
