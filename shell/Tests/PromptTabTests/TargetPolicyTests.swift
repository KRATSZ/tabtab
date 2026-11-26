import XCTest

@testable import PromptTab

final class TargetPolicyTests: XCTestCase {
    private let policy = TargetPolicy(desktopBundles: TargetPolicy.desktopDefaults)

    func testDesktopWhitelistAndOverride() {
        XCTAssertEqual(policy.kind(bundle: "com.openai.codex", foregroundCommand: nil), .desktop)
        XCTAssertEqual(policy.kind(bundle: "com.todesktop.230313mzl4w4u92", foregroundCommand: nil), .desktop)
        XCTAssertNil(policy.kind(bundle: "com.example.editor", foregroundCommand: "codex"))
        let customized = TargetPolicy(desktopBundles: ["com.example.cursor", "com.apple.Terminal"])
        XCTAssertEqual(customized.kind(bundle: "com.example.cursor", foregroundCommand: nil), .desktop)
        XCTAssertNil(customized.kind(bundle: "com.apple.Terminal", foregroundCommand: "zsh"))
    }

    func testTerminalsOnlyAcceptExactForegroundAgents() {
        for bundle in TargetPolicy.terminalBundles {
            for command in ["claude", "codex", "aider", "opencode"] {
                XCTAssertEqual(policy.kind(bundle: bundle, foregroundCommand: command), .terminal)
            }
            for command in ["zsh", "bash", "fish", "vim", "nvim", "node", "tmux", "codex-helper", "zsh claude"] {
                XCTAssertNil(policy.kind(bundle: bundle, foregroundCommand: command), "\(bundle) \(command)")
            }
            XCTAssertNil(policy.kind(bundle: bundle, foregroundCommand: nil))
        }
    }

    func testTTYSelectionFailsClosedForAmbiguousWindowsTabsAndGroups() {
        let agent = TTYSession(device: 1, processGroup: 101)
        let shell = TTYSession(device: 2, processGroup: 102)
        XCTAssertNil(TTYSession.select([agent, shell], focusedTTY: nil, windowCount: 1))
        XCTAssertNil(TTYSession.select([agent], focusedTTY: nil, windowCount: 2))
        XCTAssertNil(TTYSession.select([agent], focusedTTY: 2, windowCount: 1))
        XCTAssertNil(TTYSession.select([agent, .init(device: 1, processGroup: 103)], focusedTTY: 1, windowCount: 2))
        XCTAssertEqual(TTYSession.select([agent, shell], focusedTTY: 2, windowCount: 2), shell)
        XCTAssertEqual(TTYSession.select([agent, agent], focusedTTY: nil, windowCount: 1), agent)
    }

    func testTerminalGroupWithVimOrShellIsSilentEvenWithAnAgent() {
        let bundle = "com.apple.Terminal"
        XCTAssertTrue(policy.acceptsForegroundGroup(bundle: bundle, commands: ["codex", "codex"]))
        XCTAssertFalse(policy.acceptsForegroundGroup(bundle: bundle, commands: ["claude", "vim"]))
        XCTAssertFalse(policy.acceptsForegroundGroup(bundle: bundle, commands: ["codex", "zsh"]))
        XCTAssertFalse(policy.acceptsForegroundGroup(bundle: bundle, commands: ["codex", nil]))
    }
}
