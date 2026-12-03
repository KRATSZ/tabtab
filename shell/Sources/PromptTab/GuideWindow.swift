import SwiftUI

struct GuideView: View {
    @ObservedObject var model: SettingsModel
    @State private var step: Int
    @State private var configureService = false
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
                Label("Prompt Tab", systemImage: "text.bubble.fill").font(.headline).foregroundStyle(Color.accentColor)
                Spacer()
                Text(text.format("Step %@ of 3", String(step + 1))).font(.callout).foregroundStyle(.secondary)
            }
            ProgressView(value: Double(step + 1), total: 3).labelsHidden()
            switch step {
            case 0:
                heading("Pick up where you left off",
                        subtitle: "Prompt Tab shows project progress and next steps when you return to a supported AI app.")
                SettingsCard(spacing: 0) {
                    HUDContent(brief: HUDExample.brief(text), continuation: nil, library: nil,
                               project: text("Demo Project"), loading: false, pasteEnabled: true,
                               mode: model.shortcut, numberShortcuts: model.numberShortcuts,
                               selectedIndex: 0, rowHeight: HUDLayout.compactRowHeight, hoveringClose: false, text: text,
                               select: nil, dismiss: nil)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Detail(text("Choose a suggestion to insert it as a draft. You decide when to send it."))
            case 1:
                heading("Allow keyboard shortcuts", subtitle: "Open System Settings and turn on both permissions for Prompt Tab.")
                ScrollView { PermissionRows(model: model) }
            default:
                heading("Make it yours", subtitle: "Choose your shortcut and decide whether to connect an AI service.")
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

    private func heading(_ title: String, subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(text(title)).font(.system(size: 27, weight: .semibold)).accessibilityAddTraits(.isHeader)
            Detail(text(subtitle))
        }
    }
}

enum HUDExample {
    static func brief(_ text: AppText) -> Brief {
        Brief(statusLine: text("The export flow is ready for review."), nextPrompts: [
            text("Review the export flow and list any edge cases."),
            text("Run the export tests and summarize the results."),
            text("Draft a short note for the release."),
        ], compactBrief: "")
    }
}
