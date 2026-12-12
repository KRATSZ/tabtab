import Foundation
#if DEBUG
import os
#endif

package struct TargetPolicy {
    package static let codex = "com.openai.codex"
    package static let devin = "com.exafunction.windsurf"
    package static let deepSeekHarness = "com.deepseek.dsh"
    package static let desktopDefaults: Set<String> = [
        codex, "com.todesktop.230313mzl4w4u92", devin, deepSeekHarness,
    ]
    package static let terminalBundles: Set<String> = [
        "com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "com.github.wez.wezterm",
    ]
    private static let agents: Set<String> = ["claude", "codex", "aider", "opencode"]
    let desktopBundles: Set<String>
    let enabledTerminalBundles: Set<String>

    package init(desktopBundles: Set<String>, terminalBundles: Set<String> = TargetPolicy.terminalBundles) {
        self.desktopBundles = desktopBundles
        enabledTerminalBundles = terminalBundles
    }

    package enum Kind: Equatable { case desktop, terminal }

    package func kind(bundle: String, foregroundCommand: String?) -> Kind? {
        if Self.terminalBundles.contains(bundle) {
            guard enabledTerminalBundles.contains(bundle), let foregroundCommand, Self.agents.contains(foregroundCommand) else { return nil }
            return .terminal
        }
        return desktopBundles.contains(bundle) ? .desktop : nil
    }

    package func acceptsForegroundGroup(bundle: String, commands: [String?]) -> Bool {
        !commands.isEmpty && commands.allSatisfy { kind(bundle: bundle, foregroundCommand: $0) == .terminal }
    }

    package func summonFailure(bundle: String?, permissionsGranted: Bool, canGuide: Bool) -> SummonFailure {
        guard permissionsGranted else { return .permissions }
        guard canGuide, let bundle, kind(bundle: bundle, foregroundCommand: nil) == .desktop else {
            return .icon
        }
        return .focusChat
    }
}

package enum SummonFailure: Equatable {
    case icon, focusChat, permissions, paused

    package var messageKey: String? {
        switch self {
        case .icon: return nil
        case .focusChat: return "Click the chat input, then press Option + Space."
        case .permissions: return "Turn on permissions in System Settings first."
        case .paused: return "Prompt Tab is paused. Resume it from the menu bar."
        }
    }
}

package struct DesktopFocus {
    var role: String?
    var subrole: String?
    var identifier: String?
    var description: String?
    var placeholder: String?
    var title: String?
    var domClasses: [String]
    var domIdentifier: String?
    var editableGroup: Bool

    package init(
        role: String? = nil, subrole: String? = nil, identifier: String? = nil, description: String? = nil,
        placeholder: String? = nil, title: String? = nil, domClasses: [String] = [], domIdentifier: String? = nil,
        editableGroup: Bool = false
    ) {
        self.role = role
        self.subrole = subrole
        self.identifier = identifier
        self.description = description
        self.placeholder = placeholder
        self.title = title
        self.domClasses = domClasses
        self.domIdentifier = domIdentifier
        self.editableGroup = editableGroup
    }

    var labels: [String] { [identifier, description, placeholder, title].compactMap { $0?.lowercased() } }
    var domLabels: [String] { (domClasses + [identifier, domIdentifier].compactMap { $0 }).map { $0.lowercased() } }
}

package enum DesktopInputPolicy {
    static let chatFocusBundles: Set<String> = [TargetPolicy.codex, TargetPolicy.deepSeekHarness, TargetPolicy.devin]

    #if DEBUG
    private static let codexLog = Logger(subsystem: "com.prompttab.app", category: "CodexAX")
    #endif

    static func requiresChatFocus(_ bundle: String) -> Bool {
        chatFocusBundles.contains(bundle)
    }

    static let textRoles: Set<String> = ["AXTextField", "AXTextArea"]
    static let composerAncestorLimit = 8

    package static func accepts(_ bundle: String, chain: some Sequence<DesktopFocus>) -> Bool {
        var iterator = chain.makeIterator()
        if bundle == TargetPolicy.codex { return acceptsCodex(chain: &iterator) }
        guard let focus = iterator.next(), let role = focus.role else { return false }
        let elements = sequence(first: focus) { _ in iterator.next() }
        let exclusions = ["search", "find in", "command palette", "code editor", "message list"]
        if !requiresChatFocus(bundle) {
            guard textRoles.contains(role) else { return false }
            for element in elements {
                let context = element.labels.joined(separator: " ")
                if exclusions.contains(where: context.contains) { return false }
                if [
                    "composer", "chat input", "chatinput", "prompt", "ask anything", "ask codex",
                    "ask cursor", "message input", "chat panel", "ai chat",
                ].contains(where: context.contains) { return true }
            }
            return false
        }

        guard textRoles.contains(role) || role == "AXGroup" else { return false }
        let inputMarkers = [
            "chat input", "chat-input", "chatinput", "message input", "message-input", "chat composer", "chat-composer",
            "send a message", "type a message", "ask anything", "ask a question", "输入消息", "輸入訊息",
        ]
        let appMarkers = bundle == TargetPolicy.devin
            ? ["cascade input", "cascade-input", "ask cascade", "ask devin", "message devin"]
            : [
                "composer-input", "message or run a task", "describe what you want to build",
                "发消息或创建任务", "描述你想要构建的内容", "ask deepseek", "message deepseek",
            ]
        let markers = inputMarkers + appMarkers
        let inputDOMMarkers = ["chat-input", "prompt-input", "composer-input", "composerinput"]
        if role == "AXGroup" {
            // An attachment control can be an AXGroup inside the composer too.
            guard focus.editableGroup || hasMarker(inputDOMMarkers, in: focus.domLabels)
                || hasMarker(markers, in: focus.labels) else { return false }
        }
        let composer = Array(elements.prefix(composerAncestorLimit + 1).prefix {
            $0.role != "AXWebArea" && $0.role != "AXWindow" && $0.role != "AXApplication"
        })
        let excludedRoles = ["AXSearchField", "AXSecureTextField"]
        let editorMarkers = ["editor content", "editor textarea", "monaco-editor", "view-lines", "quick input",
                             "quick-input", "terminal", "xterm", "password"]
        guard !composer.contains(where: {
            excludedRoles.contains($0.role ?? "") || excludedRoles.contains($0.subrole ?? "")
                || hasMarker(exclusions + editorMarkers, in: $0.labels + $0.domLabels)
        }) else { return false }
        return composer.contains {
            hasMarker(markers, in: $0.labels) || hasMarker(inputDOMMarkers + ["composer"], in: $0.domLabels)
        }
    }

    private static func hasMarker(_ markers: [String], in labels: [String]) -> Bool {
        labels.contains { label in markers.contains(where: label.contains) }
    }

    private static func acceptsCodex(chain: inout some IteratorProtocol<DesktopFocus>) -> Bool {
        // Electron exposes the composer markers in AXDOMClassList across localizations.
        guard let focus = chain.next(), focus.role == "AXTextArea",
            focus.subrole != "AXSearchField", focus.subrole != "AXSecureTextField",
            focus.domClasses.contains("ProseMirror")
        else {
            #if DEBUG
            codexLog.debug("Rejected Codex focus before ancestor match")
            #endif
            return false
        }
        for (depth, element) in IteratorSequence(chain).enumerated() {
            if element.role == "AXGroup", element.domClasses.contains(where: { $0.hasPrefix("ComposerLayoutBody-") }) {
                #if DEBUG
                codexLog.debug("Matched Codex composer at ancestor depth \(depth + 1, privacy: .public)")
                #endif
                return true
            }
        }
        #if DEBUG
        codexLog.debug("Rejected ProseMirror focus without a Codex composer ancestor")
        #endif
        return false
    }
}

package struct TTYSession: Equatable {
    let device: UInt32
    let processGroup: UInt32

    package init(device: UInt32, processGroup: UInt32) {
        self.device = device
        self.processGroup = processGroup
    }

    /// Stable identity of the terminal session, used inside a session key.
    var fingerprint: String { "tty\(device)/pg\(processGroup)" }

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
