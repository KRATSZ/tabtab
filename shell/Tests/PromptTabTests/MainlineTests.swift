import ApplicationServices
import XCTest

@testable import PromptTab

final class MainlineTests: XCTestCase {
    func testFixedRouteKeepsParallelBranchesAndOriginal() {
        let original = "  MetaBioFab\n   │\n  布局设计 · 运营 · 评测\n ┌──┴──┐\n虚拟实验室    真实实验室\n三维设备  ↔  物理设备\n"
        var map = ProjectMap(original: original)
        let stages = map.outline()
        XCTAssertEqual(stages, ["MetaBioFab", "布局设计 · 运营 · 评测", "虚拟实验室 · 真实实验室", "三维设备 ↔ 物理设备"])
        XCTAssertEqual(map.locate(in: stages, signals: ["核对物理设备"]), stages.last)
        XCTAssertNil(map.locate(in: stages, signals: ["不相关的任务"]))
        XCTAssertNil(map.locate(in: stages, signals: ["布局设计与物理设备"]))
        map.pinned = stages[1]
        XCTAssertEqual(map.locate(in: stages, signals: ["真实实验室"]), stages[1])
        map.pinned = nil
        XCTAssertEqual(map.locate(in: stages, signals: ["真实实验室"]), stages[2])
        XCTAssertEqual(map.original, original)
        XCTAssertEqual(ProjectMap(original: "1. 调研 → 2. 设计 -> 开发").outline(), ["调研", "设计", "开发"])
    }

    func testMissingMalformedAndAmbiguousChainsKeepTheBrief() throws {
        let inputs: [Any?] = [
            nil, NSNull(), "not an array",
            [["label": "准备", "state": "done"], ["label": "上线", "state": "next"]],
            [["label": "旧会话", "state": "current"], ["label": "新会话", "state": "current"]],
            [["label": "   ", "state": "current"]],
        ]
        for input in inputs {
            let brief = try decodeBrief(chain: input)
            XCTAssertEqual(brief, Brief(statusLine: "正在聊", nextPrompts: ["继续"], compactBrief: "项目"))
            XCTAssertNil(brief.chain)
        }
    }

    func testInvalidItemsAreSkippedAndOversizedChainsKeepCurrent() throws {
        let mixed: [Any] = [
            NSNull(), 8, ["label": "非法", "state": "unknown"], ["state": "next"],
            ["label": " 取数 ", "state": "done"], ["label": "当前草稿摘要", "state": "current"],
            ["label": "发布", "state": "next"],
        ]
        XCTAssertEqual(try decodeBrief(chain: mixed).chain, [
            .init(label: "取数", state: .done), .init(label: "当前草稿摘要", state: .current),
            .init(label: "发布", state: .next),
        ])
        let tooMany = (0..<10).map { ["label": "步骤\($0)", "state": $0 == 9 ? "current" : "done"] }
        let capped = try XCTUnwrap(try decodeBrief(chain: tooMany).chain)
        XCTAssertEqual(capped.count, 7)
        XCTAssertEqual(capped.first?.label, "步骤3")
        XCTAssertEqual(capped.last?.state, .current)
    }

    func testWindowShowsOnlyTheNeighborsThatExist() {
        func steps(count: Int, current: Int) -> [ChainStep] {
            (0..<count).map {
                ChainStep(label: "步骤\($0)", state: $0 < current ? .done : $0 == current ? .current : .next)
            }
        }
        let first = steps(count: 5, current: 0)
        let middle = steps(count: 5, current: 2)
        let last = steps(count: 5, current: 4)
        XCTAssertEqual(HUDMainline.content(first, mode: .three), .steps(Array(first[0...1])))
        XCTAssertEqual(HUDMainline.content(middle, mode: .three), .steps(Array(middle[1...3])))
        XCTAssertEqual(HUDMainline.content(last, mode: .three), .steps(Array(last[3...4])))
        XCTAssertEqual(HUDMainline.content(first, mode: .two), .steps([first[0]]))
        XCTAssertEqual(HUDMainline.content(middle, mode: .two), .steps(Array(middle[1...2])))
        XCTAssertEqual(HUDMainline.content(last, mode: .two), .steps(Array(last[3...4])))
        XCTAssertEqual(HUDMainline.content(steps(count: 1, current: 0), mode: .three), .steps(steps(count: 1, current: 0)))
        XCTAssertEqual(HUDMainline.content(steps(count: 2, current: 0), mode: .three), .steps(steps(count: 2, current: 0)))
        XCTAssertEqual(HUDMainline.content(middle, mode: .hidden, expanded: true), .steps(middle))
        XCTAssertEqual(HUDMainline.content(middle, mode: .hidden), .hidden)
    }

    func testTruncationCountsCharactersAndFitsMeasuredWidth() {
        XCTAssertEqual(HUDMainline.truncated("一二三四五六七八九十"), "一二三四五六七八九十")
        XCTAssertEqual(HUDMainline.truncated("一二三四五六七八九十甲乙"), "一二三四五六七八九…")
        XCTAssertEqual(HUDMainline.truncated("👩🏽‍💻甲乙", maximum: 2), "👩🏽‍💻…")
        XCTAssertEqual(HUDMainline.fittedLabel("检查发布结果", width: 45) { CGFloat($0.count) * 10 }, "检查发…")
        XCTAssertEqual(HUDMainline.fittedLabel("检查发布结果", width: 5) { CGFloat($0.count) * 10 }, "")
    }

    func testPlacementDropsNextThenHidesChainWithoutLosingRecommendations() throws {
        let display = HUDPlacement.Display(frame: CGRect(x: 0, y: 0, width: 1440, height: 900),
                                           visibleFrame: CGRect(x: 0, y: 45, width: 1440, height: 825))
        func fit(width: CGFloat = 320, inputY: CGFloat, metrics: HUDLayout.MainlineMetrics = .init()) throws -> HUDPlacement {
            let window = CGRect(x: 50, y: 100, width: width, height: 300)
            let input = CGRect(x: 60, y: inputY, width: width - 20, height: 28)
            let placement = try XCTUnwrap(HUDPlacement.fit(
                for: window, primary: display.frame, displays: [display], rows: 3,
                showsFooter: false, wrapsSuggestions: true, anchor: input, mainline: metrics))
            XCTAssertEqual(placement.frame.minY, display.frame.maxY - inputY + 8)
            XCTAssertEqual(placement.rowHeight, HUDLayout.expandedRowHeight)
            return placement
        }

        let three = try fit(inputY: 341)
        let two = try fit(inputY: 333)
        let hidden = try fit(inputY: 321)
        XCTAssertEqual(three.mainlineMode, .three)
        XCTAssertEqual(two.mainlineMode, .two)
        XCTAssertEqual(hidden.mainlineMode, .hidden)
        XCTAssertEqual(three.frame.height, 221)
        XCTAssertEqual(two.frame.height, 213)
        XCTAssertEqual(hidden.frame.height, 172)
        XCTAssertEqual(try fit(width: 195, inputY: 341).mainlineMode, .two)
        XCTAssertEqual(try fit(inputY: 361, metrics: .init(fontSize: 19, currentWidth: 99)).progressHeight, 59)
    }

    func testExpandedRecapFitsAFullGridOrUsesAScrollableArea() throws {
        let display = HUDPlacement.Display(frame: CGRect(x: 0, y: 0, width: 1440, height: 900),
                                           visibleFrame: CGRect(x: 0, y: 45, width: 1440, height: 825))
        func fit(width: CGFloat, height: CGFloat) throws -> HUDPlacement {
            let window = CGRect(x: 50, y: 100, width: width, height: height)
            return try XCTUnwrap(HUDPlacement.fit(
                for: window, primary: display.frame, displays: [display], rows: 3,
                showsFooter: false, wrapsSuggestions: true, recapExpanded: true, mainline: .init(), chainCount: 7))
        }
        let full = try fit(width: 660, height: 700)
        XCTAssertEqual(full.progressHeight, 193)
        XCTAssertEqual(full.rowHeight, HUDLayout.expandedRowHeight)
        let short = try fit(width: 195, height: 260)
        XCTAssertEqual(short.progressHeight, 63)
        XCTAssertEqual(short.rowHeight, HUDLayout.expandedRowHeight)
        XCTAssertTrue(CGRect(x: 50, y: 540, width: 195, height: 260).contains(short.frame))
        let shorter = try fit(width: 195, height: 210)
        XCTAssertEqual(shorter.progressHeight, 361)
        XCTAssertTrue(display.visibleFrame.contains(shorter.frame))
    }

    func testProgressDoesNotStealCloseUndoOrSuggestionClicks() {
        for progress: CGFloat in [0, 36, 44, 193] {
            let offset: CGFloat = progress > 0 ? progress + 5 : 0
            let size = CGSize(width: 320, height: 150 + offset)
            func hit(_ x: CGFloat, _ top: CGFloat) -> HUDLayout.Hit? {
                HUDLayout.hit(at: CGPoint(x: x, y: size.height - top), size: size, suggestions: 3,
                              rowHeight: HUDLayout.compactRowHeight, showsRecap: true, shortcutWidth: 37,
                              showsUndo: true, progressHeight: progress)
            }
            XCTAssertEqual(hit(306, 17), .dismiss)
            XCTAssertEqual(hit(200, 17), .toggleRecap)
            if progress > 0 { XCTAssertNil(hit(50, 38)) }
            XCTAssertEqual(hit(50, 38 + offset), .undo)
            XCTAssertEqual(hit(50, 67 + offset), .suggestion(0))
            XCTAssertEqual(hit(50, 119 + offset), .suggestion(2))
        }
    }

    func testLateChainReplacesPlaceholderAndSessionSwitchClearsIt() throws {
        func target(bundle: String, key: String) -> ActiveTarget {
            ActiveTarget(pid: getpid(), window: AXUIElementCreateApplication(getpid()), focus: nil, repo: "/fixtures/repo",
                         frame: .zero, acceptsPaste: true, secureInput: false, terminalSession: nil,
                         appBundle: bundle, sessionKey: key)
        }
        let first = target(bundle: "com.openai.codex", key: "first")
        let second = target(bundle: "com.openai.codex", key: "second")
        let otherApp = target(bundle: "com.deepseek.dsh", key: "second")
        var polling = ContextPolling()
        let oldReply = polling.session(for: first)
        let promptsOnly = try decodeBrief(chain: nil)
        polling.receive(promptsOnly)
        XCTAssertEqual(HUDMainline.content(polling.brief?.chain, mode: .three), .loading("Preparing the mainline…"))
        let lateChain = try decodeBrief(chain: [["label": "草稿正在检查", "state": "current"]])
        polling.receive(lateChain, ready: false)
        let steps = try XCTUnwrap(lateChain.chain)
        XCTAssertEqual(HUDMainline.content(polling.brief?.chain, mode: .three), .steps(steps))
        polling.receive(promptsOnly)
        XCTAssertEqual(polling.brief?.chain, steps)

        for (previous, current) in [(first, second), (second, otherApp), (otherApp, first)] {
            XCTAssertTrue(SessionSwitch.isSwitch(from: previous, to: current))
            polling.switchTarget(hasTarget: true)
            XCTAssertNil(polling.brief)
            XCTAssertTrue(polling.session(for: current) != oldReply)
            XCTAssertEqual(HUDMainline.content(polling.brief?.chain, mode: .three), .loading(HUDMainline.loadingKey))
            polling.receive(lateChain)
        }
    }

    func testDraftAddsDeletesMovesAndPreparesASaveWithoutRPC() throws {
        var draft = MainlineDraft(["调研", "设计", "开发", "验证", "发布"])
        let design = draft.steps[1].id
        draft.move(design, by: -1)
        draft.move(design, by: -1)
        XCTAssertEqual(try draft.stepsForSave(), ["设计", "调研", "开发", "验证", "发布"])
        draft.move(design, by: 1)
        draft.remove(draft.steps[4].id)
        XCTAssertEqual(try draft.stepsForSave(), ["调研", "设计", "开发", "验证"])
        draft.add()
        let last = try XCTUnwrap(draft.steps.last).id
        XCTAssertThrowsError(try draft.stepsForSave()) { XCTAssertEqual($0 as? MainlineDraft.Validation, .label) }
        draft.rename(last, to: " 一二三四五六七八九十甲 ")
        XCTAssertEqual(try draft.stepsForSave().last, "一二三四五六七八九十甲")
        draft.rename(last, to: "上线\n发布")
        XCTAssertThrowsError(try draft.stepsForSave()) { XCTAssertEqual($0 as? MainlineDraft.Validation, .label) }
        draft.rename(last, to: " 发布 ")
        XCTAssertEqual(try draft.stepsForSave(), ["调研", "设计", "开发", "验证", "发布"])
        XCTAssertEqual(try MainlineDraft([]).stepsForSave(), [])
        let existing = (1...12).map { "步骤\($0)" }
        XCTAssertEqual(try MainlineDraft(existing).stepsForSave(), existing)
    }

    func testMainlineRPCRequestAndResponseFields() throws {
        let repo = "/fixture/project"
        let steps = ["调研", "设计", "开发", "验证", "发布"]
        let get = RPCRequest(id: 4, method: "mainline.get", params: .init(repoPath: repo))
        let set = RPCRequest(id: 5, method: "mainline.set", params: .init(repoPath: repo, steps: steps))
        let getObject = try XCTUnwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(get)) as? [String: Any])
        let setObject = try XCTUnwrap(JSONSerialization.jsonObject(with: RPCCodec.encode(set)) as? [String: Any])
        XCTAssertEqual(getObject["method"] as? String, "mainline.get")
        XCTAssertEqual(getObject["params"] as? [String: String], ["repoPath": repo])
        XCTAssertEqual(setObject["method"] as? String, "mainline.set")
        let setParams = try XCTUnwrap(setObject["params"] as? [String: Any])
        XCTAssertEqual(Set(setParams.keys), ["repoPath", "steps"])
        XCTAssertEqual(setParams["repoPath"] as? String, repo)
        XCTAssertEqual(setParams["steps"] as? [String], steps)
        for source: MainlineResult.Source in [.files, .history, .manual] {
            let wire = try response(id: 4, result: ["repoPath": repo, "steps": steps, "source": source.rawValue])
            let value = try RPCCodec.decode(MainlineResult.self, data: wire, id: 4)
            XCTAssertEqual(value.repoPath, repo)
            XCTAssertEqual(value.steps, steps)
            XCTAssertEqual(value.source, source)
        }
        let saved = try RPCCodec.decode(MainlineSaveResult.self, data: response(id: 5, result: ["ok": true, "steps": steps]), id: 5)
        XCTAssertTrue(saved.ok)
        XCTAssertEqual(saved.steps, steps)
    }

    func testMainlineCopyIsCompleteInAllThreeLanguages() throws {
        let keys = [
            "You are here",
            "Completed",
            "Upcoming",
            "Preparing the mainline…",
            "No more clues yet",
            "Project mainline",
            "Project",
            "Open a project in a supported AI app or add a folder below.",
            "Step %@",
            "Move step up",
            "Move step down",
            "Remove step",
            "Add step",
            "Save mainline",
            "Enter a name on one line for each step, or delete the empty step.",
            "Larger mainline text in suggestions",
            "Loading project mainline…",
            "Saving project mainline…",
            "The project mainline is temporarily unavailable.",
            "Retry loading mainline",
            "Project mainline saved.",
            "Check the project and step names, then try saving again.",
            "Couldn’t save the project mainline. Try again.",
        ]
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            for key in keys { XCTAssertTrue(strings[key]?.isEmpty == false) }
        }
        let simplified = AppText(language: "zh-Hans")
        XCTAssertEqual(simplified(HUDMainline.loadingKey), "主线整理中…")
        XCTAssertEqual(simplified(HUDMainline.emptyRecapKey), "暂时没有更多线索")
        XCTAssertEqual(simplified("You are here"), "你在这里")
        XCTAssertEqual(simplified("The project mainline is temporarily unavailable."), "主线功能暂不可用")
    }

    private func decodeBrief(chain: Any?) throws -> Brief {
        var object: [String: Any] = ["status_line": "正在聊", "next_prompts": ["继续"], "compact_brief": "项目"]
        object["chain"] = chain
        let wire = try response(id: 3, result: ["state": "ready", "brief": object])
        return try XCTUnwrap(RPCCodec.decode(ContextResult.self, data: wire, id: 3).brief)
    }

    private func response(id: Int, result: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "id": id, "result": result])
    }
}
