import Foundation

package struct TargetPolicy {
    package static let desktopDefaults: Set<String> = ["com.openai.codex", "com.todesktop.230313mzl4w4u92"]
    package static let terminalBundles: Set<String> = [
        "com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "com.github.wez.wezterm",
    ]
    private static let agents: Set<String> = ["claude", "codex", "aider", "opencode"]
    let desktopBundles: Set<String>

    package init(desktopBundles: Set<String>) { self.desktopBundles = desktopBundles }

    package enum Kind: Equatable { case desktop, terminal }

    package func kind(bundle: String, foregroundCommand: String?) -> Kind? {
        if Self.terminalBundles.contains(bundle) {
            guard let foregroundCommand, Self.agents.contains(foregroundCommand) else { return nil }
            return .terminal
        }
        return desktopBundles.contains(bundle) ? .desktop : nil
    }

    package func acceptsForegroundGroup(bundle: String, commands: [String?]) -> Bool {
        !commands.isEmpty && commands.allSatisfy { kind(bundle: bundle, foregroundCommand: $0) == .terminal }
    }
}

package struct TTYSession: Equatable {
    let device: UInt32
    let processGroup: UInt32

    package init(device: UInt32, processGroup: UInt32) {
        self.device = device
        self.processGroup = processGroup
    }

    package static func select(_ sessions: [TTYSession], focusedTTY: UInt32?, windowCount: Int) -> TTYSession? {
        let all = Set(sessions.map(\.device))
        let device: UInt32
        if let focusedTTY {
            device = focusedTTY
        } else {
            guard windowCount == 1, all.count == 1, let only = all.first else { return nil }
            device = only
        }
        let groups = Set(sessions.filter { $0.device == device }.map(\.processGroup))
        guard groups.count == 1, let group = groups.first, group > 0, group <= UInt32(Int32.max) else { return nil }
        return TTYSession(device: device, processGroup: group)
    }
}
