import SwiftUI

enum PromptTabColors {
    static func accent(for scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.42, green: 0.72, blue: 1.0)
            : Color(red: 0.0, green: 0.32, blue: 0.74)
    }
}
