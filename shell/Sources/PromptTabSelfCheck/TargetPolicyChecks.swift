import PromptTab

struct TargetPolicyChecks {
    private let policy = TargetPolicy(desktopBundles: TargetPolicy.desktopDefaults)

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
