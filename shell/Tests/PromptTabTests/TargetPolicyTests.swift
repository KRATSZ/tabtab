import XCTest

@testable import PromptTab

final class TargetPolicyTests: XCTestCase {
    private let policy = TargetPolicy(desktopBundles: TargetPolicy.desktopDefaults)

    func testHarnessComposerFromLiveFocusSamples() {
        // Empty and filled both exposed this chain. The description is reduced to its public marker.
        let ancestors = ["JZLxKW_grow", "JZLxKW_card", "kiGsTW_composerSeat", "kiGsTW_scrollBody",
                         "QwyHXq_layer", "kiGsTW_body", "kiGsTW_root", "PIRFFq_frame"].map {
            DesktopFocus(role: "AXGroup", domClasses: [$0])
        }
        let capture = DesktopFocus(role: "AXTextArea", description: "发消息或创建任务", domClasses: ["JZLxKW_input"])
        let bundle = TargetPolicy.deepSeekHarness
        XCTAssertTrue(DesktopInputPolicy.accepts(bundle, chain: [capture] + ancestors))

        // Renderer variants with the label missing or the editable node exposed as an AXGroup.
        let unlabeled = DesktopFocus(role: "AXTextArea", domClasses: ["JZLxKW_input"])
        let editableGroup = DesktopFocus(role: "AXGroup", domClasses: ["JZLxKW_input"], editableGroup: true)
        XCTAssertTrue(DesktopInputPolicy.accepts(bundle, chain: [unlabeled] + ancestors))
        XCTAssertTrue(DesktopInputPolicy.accepts(bundle, chain: [editableGroup] + ancestors))
        XCTAssertFalse(DesktopInputPolicy.accepts(bundle, chain: [.init(role: "AXGroup")] + ancestors))
        XCTAssertFalse(DesktopInputPolicy.accepts(bundle, chain: [.init(role: "AXWebArea")] + ancestors))

        let containers = Array(repeating: DesktopFocus(role: "AXGroup"), count: 5)
        let marker = DesktopFocus(role: "AXGroup", domIdentifier: "prompt-input")
        XCTAssertTrue(DesktopInputPolicy.accepts(bundle, chain: [editableGroup] + containers + [marker]))
        for blocked in [
            DesktopFocus(role: "AXGroup", domClasses: ["Kjh-qa_searchInput"]),
            DesktopFocus(role: "AXGroup", domIdentifier: "monaco-editor"),
            DesktopFocus(role: "AXGroup", domClasses: ["xterm"]),
            DesktopFocus(role: "AXTextField", subrole: "AXSecureTextField"),
        ] {
            XCTAssertFalse(DesktopInputPolicy.accepts(bundle, chain: [editableGroup, marker, blocked] + ancestors))
        }
    }

    func testDesktopWhitelistAndOverride() {
        XCTAssertEqual(policy.kind(bundle: "com.openai.codex", foregroundCommand: nil), .desktop)
        XCTAssertEqual(policy.kind(bundle: "com.todesktop.230313mzl4w4u92", foregroundCommand: nil), .desktop)
        XCTAssertEqual(policy.kind(bundle: "com.exafunction.windsurf", foregroundCommand: nil), .desktop)
        XCTAssertEqual(policy.kind(bundle: "com.deepseek.dsh", foregroundCommand: nil), .desktop)
        XCTAssertNil(policy.kind(bundle: "com.example.editor", foregroundCommand: "codex"))
        let customized = TargetPolicy(desktopBundles: ["com.example.cursor", "com.apple.Terminal"])
        XCTAssertEqual(customized.kind(bundle: "com.example.cursor", foregroundCommand: nil), .desktop)
        XCTAssertNil(customized.kind(bundle: "com.exafunction.windsurf", foregroundCommand: nil))
        XCTAssertNil(customized.kind(bundle: "com.deepseek.dsh", foregroundCommand: nil))
        XCTAssertNil(customized.kind(bundle: "com.apple.Terminal", foregroundCommand: "zsh"))
    }

    func testDevinOnlyAcceptsAnExplicitChatInput() {
        let cascade = DesktopFocus(role: "AXGroup", identifier: "cascade-chat-panel")
        let composer = DesktopFocus(role: "AXTextArea", identifier: "cascade-input", description: "Ask Devin")
        XCTAssertTrue(DesktopInputPolicy.accepts(TargetPolicy.devin, chain: [composer, cascade]))
        let editor = DesktopFocus(role: "AXTextArea", description: "Editor content; Press Option+F1")
        let monaco = DesktopFocus(role: "AXGroup", identifier: "monaco-editor")
        XCTAssertFalse(DesktopInputPolicy.accepts(TargetPolicy.devin, chain: [editor, cascade]))
        XCTAssertFalse(DesktopInputPolicy.accepts(TargetPolicy.devin, chain: [composer, monaco, cascade]))
        XCTAssertFalse(DesktopInputPolicy.accepts(TargetPolicy.devin, chain: [.init(role: "AXTextArea"), cascade]))
        XCTAssertFalse(DesktopInputPolicy.accepts(TargetPolicy.devin, chain: [.init(role: "AXTextArea", identifier: "prompt")]))
    }

    func testCodexRecognizesTheLocalizedComposerThroughItsAXDOMClasses() {
        let bundle = TargetPolicy.codex
        let input = DesktopFocus(
            role: "AXTextArea", description: "随心输入", domClasses: ["ProseMirror", "ProseMirror-focused"])
        let composer = DesktopFocus(role: "AXGroup", domClasses: ["ComposerLayoutBody-uBBf1A"])
        XCTAssertTrue(DesktopInputPolicy.requiresChatFocus(bundle))
        XCTAssertTrue(DesktopInputPolicy.accepts(bundle, chain: [input, composer]))
        XCTAssertTrue(DesktopInputPolicy.accepts(bundle, chain: [input]
            + Array(repeating: DesktopFocus(role: "AXGroup"), count: 9) + [composer]))
        XCTAssertFalse(DesktopInputPolicy.accepts(bundle, chain: [input]))
        XCTAssertFalse(DesktopInputPolicy.accepts(bundle, chain: [
            .init(role: "AXTextArea", subrole: "AXSecureTextField", domClasses: ["ProseMirror"]), composer,
        ]))
        XCTAssertFalse(DesktopInputPolicy.accepts(bundle, chain: [
            .init(role: "AXTextField", subrole: "AXSearchField", domClasses: ["ProseMirror"]), composer,
        ]))
    }

    func testHarnessRejectsSearchSecureAndUnlabeledFields() {
        for label in [
            "Message or run a task, / commands, @ files or sessions",
            "发消息或创建任务, / 调用指令, @ 文件或对话",
            "Describe what you want to build, / commands, @ files or sessions",
        ] {
            XCTAssertTrue(DesktopInputPolicy.accepts(TargetPolicy.deepSeekHarness, chain: [
                .init(role: "AXTextArea", description: label),
            ]))
        }
        for focus in [
            DesktopFocus(role: "AXTextField", subrole: "AXSearchField", placeholder: "Ask anything"),
            DesktopFocus(role: "AXTextField", subrole: "AXSecureTextField", description: "Message input"),
            DesktopFocus(role: "AXStaticText", identifier: "chat-input"),
            DesktopFocus(role: "AXTextArea"),
            DesktopFocus(role: "AXTextArea", description: "Choose workspace"),
        ] {
            XCTAssertFalse(DesktopInputPolicy.accepts(TargetPolicy.deepSeekHarness, chain: [focus]))
        }
    }

    func testCursorKeepsItsChatAncestorHeuristic() {
        let cursor = "com.todesktop.230313mzl4w4u92"
        let field = DesktopFocus(role: "AXTextArea")
        let composer = DesktopFocus(identifier: "composer")
        XCTAssertTrue(DesktopInputPolicy.accepts(cursor, chain: [field, composer]))
        XCTAssertFalse(DesktopInputPolicy.accepts(cursor, chain: [
            .init(role: "AXTextField", description: "Search files"), composer,
        ]))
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
