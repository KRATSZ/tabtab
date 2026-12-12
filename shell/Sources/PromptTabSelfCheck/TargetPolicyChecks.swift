import PromptTab

struct TargetPolicyChecks {
    private let policy = TargetPolicy(desktopBundles: TargetPolicy.desktopDefaults)

    func testHarnessComposerFromLiveFocusSamples() {
        // Empty and filled both exposed this chain. The description is reduced to its public marker.
        let ancestors = ["JZLxKW_grow", "JZLxKW_card", "kiGsTW_composerSeat", "kiGsTW_scrollBody",
                         "QwyHXq_layer", "kiGsTW_body", "kiGsTW_root", "PIRFFq_frame"].map {
            DesktopFocus(role: "AXGroup", domClasses: [$0])
        }
        let capture = DesktopFocus(role: "AXTextArea", description: "发消息或创建任务", domClasses: ["JZLxKW_input"])
        let bundle = TargetPolicy.deepSeekHarness
        checkTrue(DesktopInputPolicy.accepts(bundle, chain: [capture] + ancestors))

        // Renderer variants with the label missing or the editable node exposed as an AXGroup.
        let unlabeled = DesktopFocus(role: "AXTextArea", domClasses: ["JZLxKW_input"])
        let editableGroup = DesktopFocus(role: "AXGroup", domClasses: ["JZLxKW_input"], editableGroup: true)
        checkTrue(DesktopInputPolicy.accepts(bundle, chain: [unlabeled] + ancestors))
        checkTrue(DesktopInputPolicy.accepts(bundle, chain: [editableGroup] + ancestors))
        checkFalse(DesktopInputPolicy.accepts(bundle, chain: [.init(role: "AXGroup")] + ancestors))
        checkFalse(DesktopInputPolicy.accepts(bundle, chain: [.init(role: "AXWebArea")] + ancestors))

        let containers = Array(repeating: DesktopFocus(role: "AXGroup"), count: 5)
        let marker = DesktopFocus(role: "AXGroup", domIdentifier: "prompt-input")
        checkTrue(DesktopInputPolicy.accepts(bundle, chain: [editableGroup] + containers + [marker]))
        for blocked in [
            DesktopFocus(role: "AXGroup", domClasses: ["Kjh-qa_searchInput"]),
            DesktopFocus(role: "AXGroup", domIdentifier: "monaco-editor"),
            DesktopFocus(role: "AXGroup", domClasses: ["xterm"]),
            DesktopFocus(role: "AXTextField", subrole: "AXSecureTextField"),
        ] {
            checkFalse(DesktopInputPolicy.accepts(bundle, chain: [editableGroup, marker, blocked] + ancestors))
        }
    }

    func testDesktopWhitelistAndOverride() {
        checkEqual(policy.kind(bundle: "com.openai.codex", foregroundCommand: nil), .desktop)
        checkEqual(policy.kind(bundle: "com.todesktop.230313mzl4w4u92", foregroundCommand: nil), .desktop)
        checkNil(policy.kind(bundle: "com.example.editor", foregroundCommand: "codex"))
        let customized = TargetPolicy(desktopBundles: ["com.example.cursor", "com.apple.Terminal"])
        checkEqual(customized.kind(bundle: "com.example.cursor", foregroundCommand: nil), .desktop)
        checkNil(customized.kind(bundle: "com.apple.Terminal", foregroundCommand: "zsh"))
    }

    func testTerminalsOnlyAcceptExactForegroundAgents() {
        for bundle in TargetPolicy.terminalBundles {
            for command in ["claude", "codex", "aider", "opencode"] {
                checkEqual(policy.kind(bundle: bundle, foregroundCommand: command), .terminal)
            }
            for command in ["zsh", "bash", "fish", "vim", "nvim", "node", "tmux", "codex-helper", "zsh claude"] {
                checkNil(policy.kind(bundle: bundle, foregroundCommand: command), "\(bundle) \(command)")
            }
            checkNil(policy.kind(bundle: bundle, foregroundCommand: nil))
        }
    }

    func testTTYSelectionFailsClosedForAmbiguousWindowsTabsAndGroups() {
        let agent = TTYSession(device: 1, processGroup: 101)
        let shell = TTYSession(device: 2, processGroup: 102)
        checkNil(TTYSession.select([agent, shell], focusedTTY: nil, windowCount: 1))
        checkNil(TTYSession.select([agent], focusedTTY: nil, windowCount: 2))
        checkNil(TTYSession.select([agent], focusedTTY: 2, windowCount: 1))
        checkNil(TTYSession.select([agent, .init(device: 1, processGroup: 103)], focusedTTY: 1, windowCount: 2))
        checkEqual(TTYSession.select([agent, shell], focusedTTY: 2, windowCount: 2), shell)
        checkEqual(TTYSession.select([agent, agent], focusedTTY: nil, windowCount: 1), agent)
    }

    func testTerminalGroupWithVimOrShellIsSilentEvenWithAnAgent() {
        let bundle = "com.apple.Terminal"
        checkTrue(policy.acceptsForegroundGroup(bundle: bundle, commands: ["codex", "codex"]))
        checkFalse(policy.acceptsForegroundGroup(bundle: bundle, commands: ["claude", "vim"]))
        checkFalse(policy.acceptsForegroundGroup(bundle: bundle, commands: ["codex", "zsh"]))
        checkFalse(policy.acceptsForegroundGroup(bundle: bundle, commands: ["codex", nil]))
    }
}
