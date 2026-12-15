import ApplicationServices
import Darwin
import Foundation

/// Small in-process regression fixtures used by PromptTabSelfCheck when XCTest
/// is unavailable on the host. They exercise only the advisor state machine,
/// with no engine, desktop permissions, or real draft involved.
@MainActor
package enum AdvisorRegression {
    private static func report(
        status: String, thread: String?, answer: String? = nil, reply: String = "先核对结果。",
        project: String = "项目", revision: String = "r1", progress: String = "原型已交付",
        next: String = "试读", reason: String = "先验证风险", replyWhy: String = "有直接依据",
        replySource: String? = "local", nextSource: String? = "local", basis: String? = nil,
        evidence: [AdvisorReport.Source] = [], threadFingerprint: String? = nil,
        portfolioFingerprint: String? = nil, threadNote: String? = nil
    ) -> AdvisorReport {
        AdvisorReport(
            projectTitle: project, reply: reply, replyWhy: replyWhy, cards: [], revision: revision,
            vision: "减少漏读", progress: progress, model: "本地", next: next, reason: reason,
            available: false, steps: [], suggestedSteps: [], map: nil,
            notes: .init(vision: "减少漏读", decisions: ""), evidence: evidence, answer: answer,
            basis: basis, source: nil, currentStage: nil, asOf: nil, analyzed: answer != nil,
            failed: false, nextSource: nextSource, replySource: replySource, proposal: nil,
            threadStatus: status, threadNote: threadNote, threadId: thread, threadFingerprint: threadFingerprint,
            portfolioFingerprint: portfolioFingerprint)
    }

    private static func session(_ path: String, _ key: String?, app: String = TargetPolicy.codex) -> AdvisorSession {
        AdvisorSession(path: path, key: key, title: key == nil ? "同名窗口" : nil, app: app)
    }

    package static func sessionCardDisplay() -> Bool {
        func decode(_ card: String) -> SessionCardResult? {
            let wire = #"{"jsonrpc":"2.0","id":1,"result":{"card":\#(card)}}"#
            return try? RPCCodec.decode(SessionCardResult.self, data: Data(wire.utf8), id: 1)
        }
        let ready = decode(#"{"title":"整理课程","why":"方便复习。","progress":"已完成22/40节。"}"#)
        let failed = decode(#"{"title":"旧标题","why":"旧原因","progress":"旧内容","degraded":true}"#)
        return SessionCardResult.display(ready)?.lines == ["整理课程", "为什么做：方便复习。", "做到哪了：已完成22/40节。"]
            && SessionCardResult.Display.loading.lines == ["正在想起这段对话…"]
            && SessionCardResult.display(failed)?.lines == ["未能生成"]
            && SessionCardResult.display(decode("{}")) == .failed
            && SessionCardResult.display(decode("null")) == nil
    }

    private static func recapModel(matched: Bool = true) -> AdvisorModel {
        let model = AdvisorModel()
        model.prepare(path: "/A", session: session("/A", "codex|A"))
        model.attachedPath = "/A"
        model.attachedIdentityKnown = true
        model.report = report(status: matched ? "matched" : "unmatched", thread: matched ? "A" : nil,
                              progress: "已读到第二十二节。")
        return model
    }

    package static func readyCardHidesReportRecap() -> Bool {
        let model = recapModel()
        var finish: (@MainActor (SessionCardResult?) -> Void)?
        model.updateCard { _, done in finish = done; return {} }
        guard model.sessionCard == .loading, model.showsReportRecap, model.canFill else { return false }
        let context = model.fillContextKey
        finish?(.init(card: .init(title: "整理课程", why: "方便复习。", progress: "已完成22/40节。", degraded: nil)))
        return !model.showsReportRecap && model.report?.progress == "已读到第二十二节。"
            && model.suggestion == "先核对结果。" && model.canFill && model.fillContextKey == context
    }

    package static func degradedCardKeepsReportRecap() -> Bool {
        let model = recapModel()
        model.updateCard { _, done in
            done(.init(card: .init(title: "旧标题", why: "旧原因", progress: "旧进度", degraded: true)))
            return {}
        }
        return model.sessionCard == .failed && model.showsReportRecap && model.canFill
            && model.report?.vision == "减少漏读" && model.report?.progress == "已读到第二十二节。"
    }

    package static func absentCardKeepsReportRecap() -> Bool {
        let model = recapModel(matched: false)
        var requested = false
        model.updateCard { _, _ in requested = true; return {} }
        return !requested && model.sessionCard == nil && model.showsReportRecap && !model.canFill
            && model.report?.vision == "减少漏读" && model.report?.progress == "已读到第二十二节。"
    }

    package static func sessionCardIsolation() -> Bool {
        let model = AdvisorModel()
        var requests = [AdvisorRequest]()
        var finish: (@MainActor (SessionCardResult?) -> Void)?
        var cancellations = 0
        let send: AdvisorModel.CardRequest = { request, done in
            requests.append(request)
            finish = done
            return { cancellations += 1 }
        }
        func attach(_ app: String, _ status: String, _ id: String?) {
            model.prepare(path: "/A", session: session("/A", "same-title", app: app))
            model.attachedPath = "/A"
            model.attachedIdentityKnown = true
            model.report = report(status: status, thread: id)
            model.updateCard(using: send)
        }
        attach(TargetPolicy.codex, "unmatched", nil)
        attach(TargetPolicy.devin, "matched", "A")
        guard requests.isEmpty, model.sessionCard == nil else { return false }
        attach(TargetPolicy.codex, "matched", "A")
        let late = finish
        model.updateCard(using: send)
        guard requests.count == 1, requests.first?.method == "card.read", requests.first?.params.threadId == "A",
              model.sessionCard == .loading, !model.busy, model.suggestion == "先核对结果。" else { return false }
        attach(TargetPolicy.deepSeekHarness, "matched", "B")
        late?(nil)
        guard requests.count == 2, cancellations == 1, model.sessionCard == .loading else { return false }
        finish?(.init(card: .init(title: "新对话", why: "新原因", progress: "新进度", degraded: nil)))
        guard model.sessionCard == .ready("新对话", "新原因", "新进度") else { return false }
        model.invalidateContext()
        return model.sessionCard == nil
    }

    package static func matchedThreadAtoBtoARestoresOnlyA() -> Bool {
        let model = AdvisorModel()
        model.path = "/A"; model.session = session("/A", "codex|A")
        model.displayForTesting(report(status: "matched", thread: "A", answer: "A答"), prompt: "判断A")
        model.question = "A待发"; model.suspend()
        model.prepare(path: "/B", session: session("/B", "codex|B")); model.path = "/B"
        model.displayForTesting(report(status: "matched", thread: "B", answer: "B答"), prompt: "判断B")
        model.question = "B待发"; model.suspend()
        model.prepare(path: "/A", session: session("/A", "codex|A")); model.path = "/A"
        model.displayForTesting(report(status: "matched", thread: "A"))
        return model.question == "A待发" && model.exchanges.count == 1 && model.exchanges.first?.reply == "A答"
    }

    package static func sameNameDoesNotRestore() -> Bool {
        let model = AdvisorModel()
        let sameName = session("/A", "codex|same-title")
        model.path = "/A"; model.session = sameName
        model.displayForTesting(report(status: "matched", thread: "thread-a", answer: "旧答"), prompt: "旧问题")
        model.question = "旧待发"; model.suspend()
        model.prepare(path: "/A", session: sameName); model.path = "/A"
        model.displayForTesting(report(status: "matched", thread: "thread-b"))
        return model.exchanges.isEmpty && model.question.isEmpty && model.last == nil
    }

    package static func unmatchedStaysInWindowOnly() -> Bool {
        let model = AdvisorModel()
        let unknown = session("/A", nil)
        model.prepare(path: "/A", session: unknown); model.path = "/A"
        model.displayForTesting(report(status: "unmatched", thread: nil, answer: "答一"), prompt: "问题一")
        model.displayForTesting(report(status: "unmatched", thread: nil, answer: "答二"), prompt: "问题二")
        guard model.exchanges.count == 2 else { return false }
        model.prepare(path: "/A", session: unknown); model.path = "/A"
        model.displayForTesting(report(status: "unmatched", thread: nil))
        return model.exchanges.isEmpty && model.question.isEmpty
    }

    package static func punctuationIsNotSuggestion() -> Bool {
        let model = AdvisorModel()
        model.path = "/A"; model.attachedPath = "/A"
        model.report = report(status: "project", thread: nil, reply: "，。")
        guard model.suggestion == nil else { return false }
        model.hasPrefix = true; model.alternatives = ["……"]
        return model.suggestion == nil
    }

    package static func suggestionSafetySeparatesCopyFromFill() -> Bool {
        let combining = "\u{0301}"
        let controlsOnly = "\n\t"
        let chinese = "核对结果"
        let english = "Check the CSV export"
        let mixed = "先检查 CSV 导出 3 次"
        let composed = "e\u{0301}"
        let multiline = "核对\n结果"
        let model = AdvisorModel()
        model.path = "/A"; model.attachedPath = "/A"; model.attachedIdentityKnown = true
        model.session = session("/A", "codex|A")
        model.report = report(status: "matched", thread: "A", reply: multiline)
        return !AdvisorModel.isDisplayableSuggestion(combining)
            && !AdvisorModel.isDisplayableSuggestion(controlsOnly)
            && AdvisorModel.isDisplayableSuggestion(chinese)
            && AdvisorModel.isFillableSuggestion(chinese)
            && AdvisorModel.isFillableSuggestion(english)
            && AdvisorModel.isFillableSuggestion(mixed)
            && AdvisorModel.isFillableSuggestion(composed)
            && AdvisorModel.isDisplayableSuggestion(multiline)
            && !AdvisorModel.isFillableSuggestion(multiline)
            && model.suggestion == multiline
            && !model.canFill
    }

    package static func lateResultIsIgnored() -> Bool {
        let model = AdvisorModel()
        model.path = "/A"; model.session = session("/A", "codex|A")
        model.displayForTesting(report(status: "matched", thread: "A", answer: "旧答"), prompt: "旧问题")
        model.prepare(path: "/B", session: session("/B", "codex|B")); model.path = "/B"
        model.displayForTesting(report(status: "matched", thread: "A", answer: "迟到结果"), requestPath: "/A")
        return model.exchanges.isEmpty && model.question.isEmpty
    }

    package static func sameNameRoundTripRestoresByThreadId() -> Bool {
        let model = AdvisorModel()
        let sameName = session("/A", "codex|same-title")
        model.path = "/A"; model.session = sameName
        model.displayForTesting(report(status: "matched", thread: "thread-a", answer: "A答"), prompt: "A问题")
        model.question = "A待发"
        model.select("/B")
        model.displayForTesting(report(status: "matched", thread: "thread-b", answer: "B答"), prompt: "B问题")
        model.question = "B待发"
        model.select("/A")
        model.displayForTesting(report(status: "matched", thread: "thread-a"))
        // A menu-selected project is not a verified conversation, even when
        // its path and title happen to match the old thread.
        return model.session == nil && model.question.isEmpty && model.exchanges.isEmpty
    }

    package static func suspendedJudgmentRestoresReplyWithoutOldSummary() -> Bool {
        let model = AdvisorModel()
        let a = session("/A", "codex|A")
        model.path = "/A"; model.session = a
        model.displayForTesting(report(
            status: "matched", thread: "A", answer: "A答", reply: "A建议", project: "旧项目",
            progress: "旧进度", next: "旧下一步", reason: "旧理由", replyWhy: "旧依据",
            replySource: "cloud"), prompt: AdvisorModel.judgment)
        model.question = "A草稿"
        model.hasPrefix = true

        model.prepare(path: "/B", session: session("/B", "codex|B")); model.path = "/B"
        model.displayForTesting(report(status: "matched", thread: "B", answer: "B答"), prompt: AdvisorModel.judgment)
        model.prepare(path: "/A", session: a); model.path = "/A"
        model.displayForTesting(report(
            status: "matched", thread: "A", reply: "", project: "新项目",
            progress: "新进度", next: "新下一步", reason: "新理由", replyWhy: "本地空说明",
            replySource: "local"))

        guard model.restored, model.hasPrefix, model.question == "A草稿",
              model.exchanges.count == 1, model.exchanges.first?.reply == "A答",
              !model.showDecision, model.report?.reply == "A建议", model.report?.replyWhy == "旧依据",
              model.report?.replySource == "cloud" else { return false }
        return model.report?.projectTitle == "新项目"
            && model.report?.progress == "新进度"
            && model.report?.next == "新下一步"
            && model.report?.reason == "新理由"
    }

    package static func cloudJudgmentRestoresOneDecision() -> Bool {
        let model = AdvisorModel()
        let a = session("/A", "codex|A")
        let evidence = [AdvisorReport.Source(source: "当前对话", excerpt: "同一证据")]
        model.path = "/A"; model.session = a
        model.displayForTesting(report(
            status: "matched", thread: "A", answer: "云端答复", reply: "云端回复",
            project: "旧项目", progress: "旧进度", next: "云端下一步", reason: "云端理由",
            replySource: "cloud", nextSource: "cloud", evidence: evidence), prompt: AdvisorModel.judgment)
        model.prepare(path: "/B", session: session("/B", "codex|B")); model.path = "/B"
        model.displayForTesting(report(status: "matched", thread: "B", answer: "B答"), prompt: AdvisorModel.judgment)
        model.prepare(path: "/A", session: a); model.path = "/A"
        model.displayForTesting(report(
            status: "matched", thread: "A", reply: "", project: "新项目", progress: "新进度",
            next: "本地下一步", reason: "本地理由", replySource: "local", nextSource: "local",
            evidence: evidence))
        return model.restored && model.report?.reply == "云端回复"
            && model.report?.next == "云端下一步" && model.report?.reason == "云端理由"
            && model.report?.nextSource == "cloud" && model.report?.projectTitle == "新项目"
            && model.report?.progress == "新进度"
    }

    package static func changedEvidenceDoesNotRestoreStaleReply() -> Bool {
        let model = AdvisorModel()
        let a = session("/A", "codex|A")
        model.path = "/A"; model.session = a
        let oldEvidence = [AdvisorReport.Source(source: "当前对话", excerpt: "旧依据")]
        model.displayForTesting(report(status: "matched", thread: "A", answer: "旧答", reply: "旧建议",
                                        evidence: oldEvidence), prompt: AdvisorModel.judgment)
        model.question = "A草稿"
        model.prepare(path: "/B", session: session("/B", "codex|B")); model.path = "/B"
        model.displayForTesting(report(status: "matched", thread: "B", answer: "B答"), prompt: AdvisorModel.judgment)
        model.prepare(path: "/A", session: a); model.path = "/A"
        let newEvidence = [AdvisorReport.Source(source: "当前对话", excerpt: "新依据")]
        model.displayForTesting(report(status: "matched", thread: "A", reply: "新建议",
                                        next: "新本地下一步", reason: "新本地理由", nextSource: "local",
                                        evidence: newEvidence))
        return !model.restored && model.outdated && model.report?.reply == "新建议"
            && model.report?.progress == "原型已交付" && model.report?.next == "新本地下一步"
            && model.report?.reason == "新本地理由" && model.exchanges.first?.reply == "旧答"
    }

    package static func staleExchangesStayOutOfNewHistory() -> Bool {
        let model = AdvisorModel()
        let a = session("/A", "codex|A")
        model.path = "/A"; model.session = a
        let oldEvidence = [AdvisorReport.Source(source: "当前对话", excerpt: "旧依据")]
        model.displayForTesting(report(status: "matched", thread: "A", answer: "旧答", evidence: oldEvidence),
                                prompt: AdvisorModel.judgment)
        model.prepare(path: "/B", session: session("/B", "codex|B")); model.path = "/B"
        model.displayForTesting(report(status: "matched", thread: "B", answer: "B答"), prompt: AdvisorModel.judgment)
        model.prepare(path: "/A", session: a); model.path = "/A"
        let newEvidence = [AdvisorReport.Source(source: "当前对话", excerpt: "新依据")]
        model.displayForTesting(report(status: "matched", thread: "A", evidence: newEvidence))
        guard model.outdated, model.exchanges.first?.reply == "旧答",
              model.requestHistoryForTesting("本轮问题").isEmpty else { return false }
        model.displayForTesting(report(status: "matched", thread: "A", answer: "新答", evidence: newEvidence),
                                prompt: "本轮问题")
        let history = model.requestHistoryForTesting("再问")
        return !history.contains("旧答") && history.contains("新答")
    }

    package static func currentQuestionWinsOverCachedJudgment() -> Bool {
        let model = AdvisorModel()
        let a = session("/A", "codex|A")
        model.path = "/A"; model.session = a
        model.displayForTesting(report(status: "matched", thread: "A", answer: "旧答", reply: "旧建议"),
                                prompt: AdvisorModel.judgment)
        model.displayForTesting(report(status: "matched", thread: "A", answer: "本轮答", reply: "本轮建议",
                                        replyWhy: "本轮依据"), prompt: "本轮问题")
        return !model.restored && model.report?.reply == "本轮建议"
            && model.report?.replyWhy == "本轮依据"
            && model.exchanges.map(\.reply) == ["旧答", "本轮答"]
    }

    package static func advisorRequestCarriesDraftFlagOnly() -> Bool {
        let request = AdvisorRequest(params: .init(repoPath: "/A", text: nil, hasDraft: true))
        guard let data = try? JSONEncoder().encode(request), let json = String(data: data, encoding: .utf8) else {
            return false
        }
        return json.contains("\"hasDraft\":true") && !json.contains("draftText")
    }

    package static func advisorRequestPortfolioIsExplicit() -> Bool {
        func encoded(_ portfolio: Bool?) -> String {
            let request = AdvisorRequest(params: .init(repoPath: "/A", text: "判断", portfolio: portfolio))
            return String(data: (try? JSONEncoder().encode(request)) ?? Data(), encoding: .utf8) ?? ""
        }
        let local = encoded(nil)
        let optedIn = encoded(true)
        return !local.contains("\"portfolio\"") && optedIn.contains("\"portfolio\":true")
    }

    package static func manualSwitchRestoresAfterProjectBrief() -> Bool {
        let model = AdvisorModel()
        let a = session("/A", "codex|A")
        model.path = "/A"; model.session = a
        model.displayForTesting(report(status: "matched", thread: "A", answer: "A答"), prompt: "A问题")
        model.question = "A待发"
        model.select("/B")
        model.displayForTesting(report(status: "project", thread: nil))
        model.select("/A")
        model.displayForTesting(report(status: "matched", thread: "A"))
        return model.session == nil && model.question.isEmpty && model.exchanges.isEmpty
    }

    package static func staleFillOffersAreRejected() -> Bool {
        let element = AXUIElementCreateApplication(getpid())
        let target = ActiveTarget(
            pid: getpid(), window: element, focus: nil, repo: "/A", frame: .zero,
            acceptsPaste: true, secureInput: false, terminalSession: nil,
            repositorySource: .session, appBundle: TargetPolicy.codex,
            windowTitle: "同一窗口", sessionTitle: "同一窗口", sessionKey: "codex|thread-a")
        let before = DraftSnapshot(text: "原文", selection: NSRange(location: 2, length: 0))
        let first = UUID()
        let offer = AdvisorWindow.FillOffer(windowID: first, target: target, baseline: before,
                                            suggestion: "建议", appendingDecision: false)
        let same = offer.matches(windowID: first, target: target, baseline: before, suggestion: "建议",
                                 appendingDecision: false, identityKnown: true)
        let delayed = offer.matches(windowID: UUID(), target: target, baseline: before, suggestion: "建议",
                                    appendingDecision: false, identityKnown: true)
        let unknown = offer.matches(windowID: first, target: target, baseline: before, suggestion: "建议",
                                    appendingDecision: false, identityKnown: false)
        let changed = offer.matches(windowID: first, target: target,
                                    baseline: DraftSnapshot(text: "已改", selection: before.selection),
                                    suggestion: "建议", appendingDecision: false, identityKnown: true)
        let changedContext = offer.matches(windowID: first, target: target, baseline: before,
                                           suggestion: "建议", appendingDecision: false,
                                           contextKey: "new-turn", identityKnown: true)
        return same && !delayed && !unknown && !changed && !changedContext
    }

    package static func fillCoordinatorGuardsStartAndText() -> Bool {
        let coordinator = AdvisorFillCoordinator()
        var failures: [String] = []
        var writeCalls = 0
        var validationCalls = 0
        var validationInsideWrite = 0
        var activations = 0
        var states: [Bool] = []
        var sharedInserting = false
        var callbacks: [() -> Void] = []
        let rejected = coordinator.start(
            isCurrent: false, isInserting: false, cursorAtEnd: true,
            validate: { validationCalls += 1; return true },
            activate: { activations += 1 }, value: "建议",
            insert: { _, _ in writeCalls += 1; return true },
            schedule: { callbacks.append($0) }, observe: { .matched },
            setInserting: { states.append($0) }, confirm: {},
            fail: { failures.append($0) })
        guard rejected == .ignored, writeCalls == 0, validationCalls == 0 else { return false }

        let cursor = coordinator.start(
            isCurrent: true, isInserting: false, cursorAtEnd: false,
            validate: { validationCalls += 1; return true },
            activate: { activations += 1 }, value: "建议",
            insert: { _, _ in writeCalls += 1; return true },
            schedule: { callbacks.append($0) }, observe: { .matched },
            setInserting: { states.append($0) }, confirm: {},
            fail: { failures.append($0) })
        guard cursor == .cursorNotAtEnd, writeCalls == 0, validationCalls == 0 else { return false }

        let text = coordinator.insertionText(
            suggestion: "请先核对。", appendingDecision: true, baselineText: "继续")
        let punctuation = coordinator.insertionText(
            suggestion: "请先核对。", appendingDecision: true, baselineText: "继续。")
        let started = coordinator.start(
            isCurrent: true, isInserting: false, cursorAtEnd: true,
            validate: { validationCalls += 1; return true },
            activate: { activations += 1 }, value: text,
            insert: { _, validate in
                guard validate() else { return false }
                writeCalls += 1
                validationInsideWrite += 1
                return true
            },
            schedule: { callbacks.append($0) }, observe: { .matched },
            setInserting: { sharedInserting = $0; states.append($0) }, confirm: {},
            fail: { failures.append($0) })
        guard started == .started, writeCalls == 1, validationInsideWrite == 1,
              validationCalls == 2, activations == 1, callbacks.count == 1,
              text == "。请先核对。", punctuation == "请先核对。" else { return false }

        // Production creates a fresh coordinator for each trigger, while the
        // advisor state is shared. A second click during the first readback
        // must be ignored and must not reserve another callback.
        let duplicateCoordinator = AdvisorFillCoordinator()
        var duplicateWrites = 0
        var duplicateSchedules = 0
        let duplicate = duplicateCoordinator.start(
            isCurrent: true, isInserting: sharedInserting, cursorAtEnd: true,
            validate: { true }, activate: {}, value: "重复建议",
            insert: { _, _ in duplicateWrites += 1; return true },
            schedule: { _ in duplicateSchedules += 1 }, observe: { .matched },
            setInserting: { _ in }, confirm: {}, fail: { _ in })
        guard duplicate == .ignored, duplicateWrites == 0, duplicateSchedules == 0 else {
            return false
        }
        let firstCallback = callbacks.removeFirst()
        firstCallback()
        firstCallback()
        guard writeCalls == 1 && activations == 1 && sharedInserting == false
            && states == [true, false] && failures.count == 1 && failures[0].contains("光标")
        else { return false }

        // The draft can change between the first preflight and the injector's
        // second validation. That must reject before any write or readback is
        // scheduled.
        let changedDraft = AdvisorFillCoordinator()
        var changedValidationCalls = 0
        var changedWrites = 0
        var changedSchedules = 0
        var changedStates: [Bool] = []
        var changedFailure = ""
        let changed = changedDraft.start(
            isCurrent: true, isInserting: false, cursorAtEnd: true,
            validate: {
                changedValidationCalls += 1
                return changedValidationCalls == 1
            }, activate: {}, value: "建议",
            insert: { _, validate in
                guard validate() else { return false }
                changedWrites += 1
                return true
            }, schedule: { _ in changedSchedules += 1 }, observe: { .matched },
            setInserting: { changedStates.append($0) }, confirm: {},
            fail: { changedFailure = $0 })
        guard changed == .writeRejected, changedValidationCalls == 2,
              changedWrites == 0, changedSchedules == 0,
              changedStates == [true, false], changedFailure.contains("没填进去") else {
            return false
        }

        // An injector rejection also leaves no readback work behind.
        let rejectedWrite = AdvisorFillCoordinator()
        var rejectedSchedules = 0
        var rejectedStates: [Bool] = []
        let rejectedResult = rejectedWrite.start(
            isCurrent: true, isInserting: false, cursorAtEnd: true,
            validate: { true }, activate: {}, value: "建议",
            insert: { _, _ in false }, schedule: { _ in rejectedSchedules += 1 },
            observe: { .matched }, setInserting: { rejectedStates.append($0) },
            confirm: {}, fail: { _ in })
        return rejectedResult == .writeRejected && rejectedSchedules == 0
            && rejectedStates == [true, false]
    }

    package static func fillCoordinatorGuardsReadback() -> Bool {
        let coordinator = AdvisorFillCoordinator(maxAttempts: 2)
        var callbacks: [() -> Void] = []
        var observations: [AdvisorFillCoordinator.Observation] = [.pending, .matched]
        var states: [Bool] = []
        var confirmations = 0
        var failures: [String] = []
        var writes = 0
        let started = coordinator.start(
            isCurrent: true, isInserting: false, cursorAtEnd: true,
            validate: { true }, activate: {}, value: "建议",
            insert: { _, _ in writes += 1; return true },
            schedule: { callbacks.append($0) },
            observe: { observations.removeFirst() },
            setInserting: { states.append($0) },
            confirm: { confirmations += 1 },
            fail: { failures.append($0) })
        guard started == .started, writes == 1, callbacks.count == 1 else { return false }
        callbacks.removeFirst()()
        guard callbacks.count == 1, confirmations == 0 else { return false }
        let matchedCallback = callbacks.removeFirst()
        matchedCallback()
        matchedCallback()
        guard confirmations == 1, writes == 1,
              states == [true, false], failures.isEmpty else { return false }

        // A stale callback must not cancel a later transaction on the same
        // coordinator or invoke either transaction's confirmation closure.
        let staleCoordinator = AdvisorFillCoordinator(maxAttempts: 1)
        var oldCallbacks: [() -> Void] = []
        var newCallbacks: [() -> Void] = []
        var oldConfirms = 0
        var newConfirms = 0
        let oldStart = staleCoordinator.start(
            isCurrent: true, isInserting: false, cursorAtEnd: true,
            validate: { true }, activate: {}, value: "旧建议",
            insert: { _, _ in true }, schedule: { oldCallbacks.append($0) },
            observe: { .stale }, setInserting: { _ in },
            confirm: { oldConfirms += 1 }, fail: { _ in })
        guard oldStart == .started, oldCallbacks.count == 1 else { return false }
        let oldCallback = oldCallbacks.removeFirst()
        oldCallback()
        let newStart = staleCoordinator.start(
            isCurrent: true, isInserting: false, cursorAtEnd: true,
            validate: { true }, activate: {}, value: "新建议",
            insert: { _, _ in true }, schedule: { newCallbacks.append($0) },
            observe: { .matched }, setInserting: { _ in },
            confirm: { newConfirms += 1 }, fail: { _ in })
        guard newStart == .started, newCallbacks.count == 1 else { return false }
        newCallbacks.removeFirst()()
        oldCallback()
        guard oldConfirms == 0, newConfirms == 1 else { return false }

        // The scheduled callback retains the transaction until it runs, then
        // releases it. This catches a weak-capture regression where readback
        // silently never executes after start returns.
        weak var released: AdvisorFillCoordinator?
        var retained: AdvisorFillCoordinator? = AdvisorFillCoordinator(maxAttempts: 0)
        released = retained
        var lifecycleCallbacks: [() -> Void] = []
        var lifecycleConfirms = 0
        let lifecycleStart = retained?.start(
            isCurrent: true, isInserting: false, cursorAtEnd: true,
            validate: { true }, activate: {}, value: "建议",
            insert: { _, _ in true }, schedule: { lifecycleCallbacks.append($0) },
            observe: { .matched }, setInserting: { _ in },
            confirm: { lifecycleConfirms += 1 }, fail: { _ in })
        guard lifecycleStart == .started, lifecycleCallbacks.count == 1 else { return false }
        retained = nil
        guard released != nil else { return false }
        var lifecycleCallback: (() -> Void)? = lifecycleCallbacks.removeFirst()
        lifecycleCallback?()
        lifecycleCallback = nil
        lifecycleCallbacks.removeAll()
        guard released == nil, lifecycleConfirms == 1 else { return false }

        let timeout = AdvisorFillCoordinator(maxAttempts: 1)
        var timeoutCallbacks: [() -> Void] = []
        var timeoutStates: [Bool] = []
        var timeoutFailure = ""
        let timeoutStart = timeout.start(
            isCurrent: true, isInserting: false, cursorAtEnd: true,
            validate: { true }, activate: {}, value: "建议",
            insert: { _, _ in true },
            schedule: { timeoutCallbacks.append($0) }, observe: { .pending },
            setInserting: { timeoutStates.append($0) }, confirm: {},
            fail: { timeoutFailure = $0 })
        guard timeoutStart == .started else { return false }
        timeoutCallbacks.removeFirst()()
        timeoutCallbacks.removeFirst()()
        return timeoutStates == [true, false] && timeoutFailure.contains("还没确认")
    }

    package static func codexUnmatchedIsCopyOnly() -> Bool {
        let model = AdvisorModel()
        model.path = "/A"
        model.attachedPath = "/A"
        model.attachedIdentityKnown = true
        model.session = session("/A", "codex|same-title")
        model.report = report(status: "unmatched", thread: nil)
        guard !model.canFill else { return false }
        model.report = report(status: "matched", thread: "thread-a")
        return model.canFill
    }

    package static func summaryHidesGenericReasonButKeepsConcreteHold() -> Bool {
        let generic = report(
            status: "matched", thread: "A", reply: "", progress: "当前结果已收到。",
            next: "现在还不好判断，先不急着往下做。",
            reason: "上次有了结果，接下来做什么还没定。",
            replyWhy: "还没有明确可执行动作")
        let repeated = report(
            status: "matched", thread: "A", reply: "", progress: "导出已完成。",
            next: "现在还不好判断，先不急着往下做。",
            reason: "导出已完成。", replyWhy: "有直接依据")
        let backgroundOnly = report(
            status: "matched", thread: "A", reply: "", progress: "当前只作背景参考。",
            next: "", reason: "只作取舍背景，不新增任务。")
        let hold = report(
            status: "matched", thread: "A", reply: "", progress: "发布被权限阻塞。",
            next: "现在还不好判断，先不急着往下做。",
            reason: "还缺授权或部署结果，先不动。", replyWhy: "等待授权")
        let stop = report(
            status: "matched", thread: "A", reply: "", progress: "正在讨论范围。",
            next: "现在还不好判断，先不急着往下做。",
            reason: "按你说的，先不动。", replyWhy: "你明确叫停")
        let conflict = report(
            status: "matched", thread: "A", reply: "", progress: "同一检查出现两种结论。",
            next: "现在还不好判断，先不急着往下做。",
            reason: "同主题对话结论不同，先核对版本和条件。", replyWhy: "先排除冲突")
        let noSuggestion: String? = nil
        let ninetyToOneTenCharacterRecall = "上次回答：“"
            + String(repeating: "验收条件未齐，先保留限制。", count: 8)
            + "”"
        let attributedAction = report(
            status: "matched", thread: "A", reply: "先用已有样例跑一轮，对照人工打分。",
            reason: "已有材料能直接比较回答质量，先找出评测缺口。",
            basis: "历史证据 P1 · 会议评测", threadNote: "可复用材料：我整理了会议纪要的纠错样例和人工打分，后续可以复用。")
        let historicalRisk = report(
            status: "matched", thread: "A", reply: "", next: "",
            reason: "这条风险只针对这份材料，不等于整个方向失效。",
            basis: "历史证据 P1 · 旧决定", threadNote: "历史风险：旧材料的结论还没有复核。")
        let relatedOrigin = report(
            status: "matched", thread: "A", reply: "", next: "", reason: "",
            basis: "历史证据 P1 · 项目初衷", threadNote: "相关初衷：让系统能持续帮助判断。")
        let historyConflict = report(
            status: "matched", thread: "A", reply: "", next: "",
            reason: "同主题对话结论不同，先核对版本和条件。",
            threadNote: "同主题对话结论不同，先核对版本和条件。")
        return AdvisorView.visibleReason(generic, suggestion: noSuggestion, readonlyNext: nil) == nil
            && !AdvisorView.shouldShowWhy(generic, suggestion: noSuggestion, readonlyNext: nil)
            && AdvisorView.visibleReason(repeated, suggestion: noSuggestion, readonlyNext: nil) == nil
            && !AdvisorView.shouldShowWhy(repeated, suggestion: noSuggestion, readonlyNext: nil)
            && AdvisorView.visibleReason(backgroundOnly, suggestion: noSuggestion, readonlyNext: nil) == nil
            && !AdvisorView.shouldShowWhy(backgroundOnly, suggestion: noSuggestion, readonlyNext: nil)
            && AdvisorView.visibleReason(hold, suggestion: noSuggestion, readonlyNext: nil) == hold.reason
            && AdvisorView.visibleReason(stop, suggestion: noSuggestion, readonlyNext: nil) == stop.reason
            && AdvisorView.visibleReason(conflict, suggestion: noSuggestion, readonlyNext: nil) == conflict.reason
            && !AdvisorView.shouldShowWhy(hold, suggestion: noSuggestion, readonlyNext: nil)
            && !AdvisorView.shouldShowWhy(stop, suggestion: noSuggestion, readonlyNext: nil)
            && !AdvisorView.shouldShowWhy(conflict, suggestion: noSuggestion, readonlyNext: nil)
            && AdvisorView.summaryBody("想解决什么：看清哪些结论可以交付。") == "看清哪些结论可以交付。"
            && AdvisorView.summaryBody("上次聊到：新版报告已完成。") == "新版报告已完成。"
            && AdvisorView.summaryBody("你上次说：先核对结果。") == "你上次说：先核对结果。"
            && AdvisorView.summaryBody("项目记录：先核对结果。") == "项目记录：先核对结果。"
            && AdvisorView.summaryBody("上次建议：先核对结果。") == "上次建议：先核对结果。"
            && AdvisorView.summaryBody("想解决什么：") == "想解决什么："
            && AdvisorView.summaryBody("上次的看法：结论：新版报告已完成。") == "上次的看法：新版报告已完成。"
            && AdvisorView.summaryBody("你上次说：结论：新版报告已完成。") == "你上次说：结论：新版报告已完成。"
            && AdvisorView.progressLineLimit("短进度。") == 3
            && AdvisorView.progressLineLimit("你上次说：用户发现限制。\n上次回答：先核对条件。") == 5
            && AdvisorView.progressLineLimit(String(repeating: "很长的无关内容。", count: 80) + " 你上次说：旧话\n上次回答：旧答") == 5
            && AdvisorView.progressLineLimit("上次回答：“" + String(repeating: "核对条件并保留限制。", count: 6) + "”") == 5
            && AdvisorView.progressLineLimit("上次的回答：“" + String(repeating: "核对条件并保留限制。", count: 6) + "”") == 5
            && AdvisorView.progressLineLimit(ninetyToOneTenCharacterRecall) == 5
            && AdvisorView.progressLineLimit("上次回答：“这段回顾还没收完") == 3
            && AdvisorView.progressLineLimit("上次回答：“已收完”但后面还有说明") == 3
            && !AdvisorView.shouldShowThreadNote(attributedAction, suggestion: attributedAction.reply)
            && AdvisorView.briefActionReason(attributedAction, suggestion: attributedAction.reply,
                                             threadNote: attributedAction.threadNote) == attributedAction.reason
            && !AdvisorView.shouldShowWhy(attributedAction, suggestion: attributedAction.reply, readonlyNext: nil)
            && AdvisorView.shouldShowThreadNote(historicalRisk, suggestion: nil)
            && !AdvisorView.threadNoteIsConflict(historicalRisk)
            && AdvisorView.shouldShowThreadNote(relatedOrigin, suggestion: nil)
            && AdvisorView.threadNoteIsConflict(historyConflict)
            && AdvisorView.threadNoteLineLimit == 2
            && pendingReplyCannotFillOrRestorePausedDecision()
            && crossProjectPauseChain()
            && interactionSwitchPreservesUnsentQuestion()
            && localDecisionNoticeDistinguishesFallback()
            && decisionAnswerReviewRequiresFreshCurrentExchange()
            && sourceLabelFollowsVisibleItem()
            && freshLocalJudgmentWinsOverCachedLocal()
            && whyButtonAvoidsRepeatingReason()
    }

    package static func whyButtonAvoidsRepeatingReason() -> Bool {
        let reasonOnly = report(status: "matched", thread: "A", reply: "",
                                progress: "发布受阻", next: "", reason: "还缺授权，先不动。",
                                replyWhy: "等待授权")
        let repeated = report(status: "matched", thread: "A", reply: "",
                              progress: "导出已完成", next: "导出已完成", reason: "导出已完成",
                              replyWhy: "有直接依据")
        let extra = report(status: "matched", thread: "A", reply: "",
                           progress: "发布受阻", next: "先确认授权", reason: "还缺授权，先不动。",
                           replyWhy: "等待授权")
        let suggestion = report(status: "matched", thread: "A", reply: "先确认授权",
                                replySource: "local", nextSource: "local")
        return !AdvisorView.shouldShowWhy(reasonOnly, suggestion: nil, readonlyNext: nil)
            && !AdvisorView.shouldShowWhy(repeated, suggestion: nil, readonlyNext: nil)
            && AdvisorView.shouldShowWhy(extra, suggestion: nil, readonlyNext: nil)
            && AdvisorView.expandableWhyNext(extra, readonlyNext: nil, showDecision: false,
                                             visibleReason: extra.reason) == extra.next
            && AdvisorView.shouldShowWhy(suggestion, suggestion: suggestion.reply, readonlyNext: nil)
    }

    package static func localDecisionNoticeDistinguishesFallback() -> Bool {
        let matched = report(status: "matched", thread: "A", reply: "暂不能交付。",
                             replySource: "local", nextSource: "local")
        let project = report(status: "project", thread: nil, reply: "暂不能交付。",
                             replySource: "local", nextSource: "local")
        let unmatched = report(status: "unmatched", thread: nil, reply: "",
                               replySource: "local", nextSource: "local")
        let cloud = report(status: "matched", thread: "A", reply: "云端建议",
                           replySource: "cloud", nextSource: "cloud")
        let mixed = report(status: "matched", thread: "A", reply: "云端建议",
                           replySource: "cloud", nextSource: "local")
        return AdvisorModel.decisionNotice(for: matched) == "这次先保留本地判断。"
            && AdvisorModel.decisionNotice(for: project) == nil
            && AdvisorModel.decisionNotice(for: unmatched) == nil
            && AdvisorModel.decisionNotice(for: cloud) == nil
            && AdvisorModel.decisionNotice(for: mixed) == nil
    }

    package static func decisionAnswerReviewRequiresFreshCurrentExchange() -> Bool {
        let model = AdvisorModel()
        let a = session("/A", "codex|A")
        model.path = "/A"; model.session = a
        model.displayForTesting(report(
            status: "matched", thread: "A", answer: "本轮回答", reply: "本地判断",
            replySource: "local", nextSource: "local"), prompt: AdvisorModel.judgment)
        guard model.notice == AdvisorModel.localDecisionNotice,
              model.shouldReviewCurrentDecisionAnswer else { return false }

        // A later ordinary local answer must not inherit the decision shortcut
        // merely because the earlier decision remains in the same exchanges.
        model.displayForTesting(report(
            status: "matched", thread: "A", answer: "普通回答", reply: "普通本地判断",
            replySource: "local", nextSource: "local"), prompt: "普通问题")
        guard !model.shouldReviewCurrentDecisionAnswer else { return false }

        // Reopening another thread has no current decision exchange to review.
        model.prepare(path: "/B", session: session("/B", "codex|B")); model.path = "/B"
        model.displayForTesting(report(status: "matched", thread: "B"))
        return !model.shouldReviewCurrentDecisionAnswer
    }

    package static func sourceLabelFollowsVisibleItem() -> Bool {
        let reply = report(status: "matched", thread: "A", reply: "暂不能交付。",
                           replySource: "local", nextSource: "local")
        let next = report(status: "project", thread: nil, reply: "",
                          next: "先核对结果", replySource: "local", nextSource: "local")
        let unknown = report(status: "project", thread: nil, reply: "",
                             next: "先核对结果", replySource: nil, nextSource: nil)
        let reasonOnly = report(status: "matched", thread: "A", reply: "",
                                next: "", reason: "等待授权", replySource: nil, nextSource: "paused")
        return AdvisorView.sourceLabel(reply, suggestion: reply.reply, readonlyNext: nil, continuing: false) == "本地"
            && AdvisorView.sourceLabel(next, suggestion: nil, readonlyNext: next.next, continuing: false) == "本地"
            && AdvisorView.sourceLabel(unknown, suggestion: nil, readonlyNext: unknown.next, continuing: false) == nil
            && AdvisorView.sourceLabel(reasonOnly, suggestion: nil, readonlyNext: nil, continuing: false) == nil
            && AdvisorView.sourceLabel(reply, suggestion: nil, readonlyNext: nil, continuing: true) == "续写"
    }

    package static func freshLocalJudgmentWinsOverCachedLocal() -> Bool {
        let model = AdvisorModel()
        let a = session("/A", "codex|A")
        let evidence = [AdvisorReport.Source(source: "当前对话", excerpt: "同一条件")]
        model.path = "/A"; model.session = a
        model.displayForTesting(report(
            status: "matched", thread: "A", answer: "旧答", reply: "旧本地判断",
            progress: "旧进度", next: "旧下一步", reason: "旧理由", replySource: "local",
            nextSource: "local", evidence: evidence), prompt: AdvisorModel.judgment)
        model.prepare(path: "/B", session: session("/B", "codex|B"))
        model.displayForTesting(report(status: "matched", thread: "B", answer: "B答"),
                                prompt: AdvisorModel.judgment)
        model.prepare(path: "/A", session: a)
        model.displayForTesting(report(
            status: "matched", thread: "A", reply: "暂不能交付。", progress: "最新进度",
            next: "最新下一步", reason: "最新理由", replySource: "local", nextSource: "local",
            evidence: evidence))
        return !model.restored && model.report?.reply == "暂不能交付。"
            && model.report?.progress == "最新进度"
            && model.report?.next == "最新下一步"
            && model.report?.reason == "最新理由"
    }

    /// A synthetic A → B → A hand-off: an unanswered A question must not
    /// accept a late A response while B is active, then must return when A is
    /// reopened. A failed live-identity check also blocks old offers.
    package static func interactionSwitchPreservesUnsentQuestion() -> Bool {
        let model = AdvisorModel()
        let a = session("/A", "codex|A")
        let b = session("/A", "codex|B")
        model.path = "/A"; model.session = a
        model.displayForTesting(report(status: "matched", thread: "A", answer: nil,
                                        reply: "A 旧建议", progress: "A 已开始"))
        model.question = "A 未发问题"
        model.suspend()

        model.prepare(path: "/A", session: b)
        model.displayForTesting(report(status: "matched", thread: "B", answer: "B答",
                                        reply: "B 建议", progress: "B 已开始"), prompt: "B问题")
        model.question = "B 未发问题"
        // This is the response that belonged to A, arriving while B is live.
        model.displayForTesting(report(status: "matched", thread: "A", answer: "A迟到"),
                                prompt: "A问题", requestPath: "/A", requestSession: a)
        let lateIgnored = model.report?.threadId == "B" && model.question == "B 未发问题"

        model.prepare(path: "/A", session: a)
        model.displayForTesting(report(status: "matched", thread: "A"))
        let aRestored = model.report?.threadId == "A" && model.question == "A 未发问题"

        var checks = 0
        model.onContextCheck = { checks += 1; return false }
        let blocked = !model.validateContextForAction()
            && model.contextInvalidated && model.choices.isEmpty && !model.canFill
        model.markContextVerified()
        let contextNoticeCleared = !model.contextInvalidated && model.notice.isEmpty
        model.invalidateContext(message: "还没确认当前对话，稍后再试。", stopRequest: false)
        model.notice = "模型没有答复。"
        model.markContextVerified()
        let unrelatedNoticeKept = model.notice == "模型没有答复。"
        return lateIgnored && aRestored && blocked && checks == 1
            && contextNoticeCleared && unrelatedNoticeKept
    }

    package static func pendingReplyCannotFillOrRestorePausedDecision() -> Bool {
        let model = AdvisorModel()
        model.path = "/A"
        model.attachedPath = "/A"
        model.attachedIdentityKnown = true
        model.session = session("/A", "codex|A")
        model.report = report(status: "matched", thread: "A", reply: "旧建议")
        let ready = model.canFill
        model.busy = true
        let waiting = model.suggestion == nil && !model.canFill
        model.busy = false
        model.replySuppressed = true
        let failed = model.suggestion == nil && !model.canFill
        model.replySuppressed = false

        let paused = report(status: "matched", thread: "A", answer: "这条建议先放一放。", reply: "",
                            next: "", reason: "", replyWhy: "", nextSource: "paused",
                            threadFingerprint: "same")
        let stale = report(status: "matched", thread: "A", reply: "旧建议",
                            next: "旧下一步", reason: "旧理由", replyWhy: "旧依据",
                            threadFingerprint: "same")
        let roundTrip = AdvisorModel()
        roundTrip.path = "/A"
        roundTrip.session = session("/A", "codex|A")
        roundTrip.displayForTesting(paused, prompt: AdvisorModel.judgment)
        roundTrip.prepare(path: "/B", session: session("/B", "codex|B")); roundTrip.path = "/B"
        roundTrip.displayForTesting(report(status: "matched", thread: "B"), prompt: AdvisorModel.judgment)
        roundTrip.prepare(path: "/A", session: session("/A", "codex|A")); roundTrip.path = "/A"
        roundTrip.displayForTesting(stale)

        return ready && waiting && failed
            && roundTrip.restored
            && roundTrip.report?.reply == ""
            && roundTrip.report?.next == ""
            && roundTrip.report?.reason == ""
            && roundTrip.report?.nextSource == "paused"
    }

    package static func crossProjectPauseChain() -> Bool {
        let a = AdvisorModel()
        a.path = "/A"
        a.attachedPath = "/A"
        a.attachedIdentityKnown = true
        a.session = session("/A", "codex|A")
        let aEvidence = [AdvisorReport.Source(source: "当前对话", excerpt: "A 原对话")]
        a.displayForTesting(report(status: "matched", thread: "A", reply: "A建议",
                                    next: "A下一步", reason: "A理由", evidence: aEvidence,
                                    threadFingerprint: "a-stop"))
        let aReady = a.report?.next == "A下一步" && a.choices == ["A建议"] && a.canFill

        // A request is still in flight: neither the button path nor the
        // keyboard path may turn the previous report into a fill/copy offer.
        a.busy = true
        a.isAsking = true
        let aWaiting = a.choices.isEmpty && !a.canFill
        a.busy = false
        a.isAsking = false
        let paused = report(status: "matched", thread: "A", answer: "这条建议先放一放。", reply: "",
                            next: "", reason: "", replyWhy: "", nextSource: "paused",
                            evidence: aEvidence, threadFingerprint: "a-stop")
        a.displayForTesting(paused, prompt: "先别做了")
        let aPaused = a.report?.next == "" && a.choices.isEmpty && !a.canFill

        a.prepare(path: "/B", session: session("/B", "codex|B"))
        a.path = "/B"; a.attachedPath = "/B"; a.attachedIdentityKnown = true; a.page = .brief
        let bEvidence = [AdvisorReport.Source(source: "当前对话", excerpt: "B 原对话")]
        a.displayForTesting(report(status: "matched", thread: "B", reply: "B建议",
                                    next: "B下一步", reason: "B理由", evidence: bEvidence,
                                    threadFingerprint: "b1"))
        let bUnaffected = a.report?.next == "B下一步" && a.choices == ["B建议"] && a.canFill

        a.prepare(path: "/A", session: session("/A", "codex|A"))
        a.path = "/A"; a.attachedPath = "/A"; a.attachedIdentityKnown = true; a.page = .brief
        // A stale base report still carries an old reply, but the cached
        // paused judgment must restore its empty next/reason as one unit.
        a.displayForTesting(report(status: "matched", thread: "A", reply: "旧A建议",
                                    next: "旧A下一步", reason: "旧A理由", evidence: aEvidence,
                                    threadFingerprint: "a-stop"))
        let aStillPaused = a.restored && a.report?.next == ""
            && a.report?.reason == "" && a.choices.isEmpty && !a.canFill

        let changedEvidence = [AdvisorReport.Source(source: "当前对话", excerpt: "A 新对话")]
        a.displayForTesting(report(status: "matched", thread: "A", reply: "A新建议",
                                    next: "A新下一步", reason: "A新理由", evidence: changedEvidence,
                                    threadFingerprint: "a-new"))
        let aChanged = a.outdated && !a.restored
            && a.report?.next == "A新下一步" && a.choices == ["A新建议"] && a.canFill
        return aReady && aWaiting && aPaused && bUnaffected && aStillPaused && aChanged
    }

    package static func threadFingerprintGuardsRestoration() -> Bool {
        func roundTrip(
            old: AdvisorReport, fresh: AdvisorReport,
            app: String = TargetPolicy.codex, draft: Bool = false
        ) -> AdvisorModel {
            let model = AdvisorModel()
            model.path = "/A"; model.session = session("/A", "codex|A", app: app)
            model.displayForTesting(old, prompt: AdvisorModel.judgment)
            if draft {
                model.question = "保留中的草稿"
                model.hasPrefix = true
            }
            model.prepare(path: "/B", session: session("/B", "codex|B", app: app)); model.path = "/B"
            model.prepare(path: "/A", session: session("/A", "codex|A", app: app)); model.path = "/A"
            model.displayForTesting(fresh)
            return model
        }

        let sameCloud = report(
            status: "matched", thread: "A", answer: "旧云端答复", reply: "旧云端回复",
            progress: "旧云端进度", next: "旧云端下一步", reason: "旧云端理由",
            replySource: "cloud", nextSource: "cloud", threadFingerprint: "same")
        let freshLocal = report(
            status: "matched", thread: "A", reply: "", progress: "本地最新失败",
            next: "本地下一步", reason: "本地理由", replySource: "local", nextSource: "local",
            threadFingerprint: "same")
        let same = roundTrip(old: sameCloud, fresh: freshLocal, draft: true)
        let sameRestored = same.restored
            && same.report?.progress == "本地最新失败"
            && same.report?.reply == "旧云端回复"
            && same.report?.next == "旧云端下一步"
            && same.report?.reason == "旧云端理由"
            && same.question == "保留中的草稿"
            && !same.showDecision

        let changed = roundTrip(
            old: report(
                status: "matched", thread: "A", answer: "旧答", reply: "旧回复",
                progress: "旧进度", next: "旧下一步", reason: "旧理由",
                replySource: "cloud", nextSource: "cloud", threadFingerprint: "old"),
            fresh: report(
                status: "matched", thread: "A", reply: "", progress: "最新失败",
                next: "最新下一步", reason: "最新理由", replySource: "local", nextSource: "local",
                threadFingerprint: "new"),
            draft: true)
        let changedDrops = !changed.restored
            && changed.outdated
            && changed.report?.reply == ""
            && changed.report?.progress == "最新失败"
            && changed.report?.next == "最新下一步"
            && changed.report?.reason == "最新理由"
            && changed.question == "保留中的草稿"
            && !changed.showDecision
            && changed.requestHistoryForTesting("新问题").isEmpty

        let oneSided = roundTrip(
            old: report(status: "matched", thread: "A", answer: "旧答", reply: "旧回复",
                        threadFingerprint: "old"),
            fresh: report(status: "matched", thread: "A", reply: "", progress: "新进度",
                          threadFingerprint: nil))
        let oneSidedDrops = !oneSided.restored && oneSided.report?.reply == ""

        let legacy = roundTrip(
            old: report(status: "matched", thread: "A", answer: "旧答", reply: "旧回复"),
            fresh: report(status: "matched", thread: "A", reply: "", progress: "新进度"))
        let legacyStillMatches = legacy.restored && legacy.report?.reply == "旧回复"

        let nonCodex = roundTrip(
            old: report(status: "matched", thread: "A", answer: "旧答", reply: "旧回复",
                        threadFingerprint: "old"),
            fresh: report(status: "matched", thread: "A", reply: "", progress: "新进度",
                          threadFingerprint: "new"),
            app: "com.example.other")
        let nonCodexKeepsOldBehavior = nonCodex.restored && nonCodex.report?.reply == "旧回复"
        return sameRestored && changedDrops && oneSidedDrops && legacyStillMatches
            && nonCodexKeepsOldBehavior
    }

    package static func advisorReportDecodesThreadFingerprint() -> Bool {
        let json = """
        {"projectTitle":"项目","reply":"","replyWhy":"","cards":[],"revision":"r1","vision":"愿景","progress":"进度","model":"本地","next":"下一步","reason":"理由","available":false,"steps":[],"suggestedSteps":[],"map":null,"notes":{"vision":"愿景","decisions":""},"evidence":[],"answer":null,"basis":null,"source":null,"currentStage":null,"asOf":null,"analyzed":false,"failed":false,"nextSource":"local","replySource":"local","proposal":null,"threadStatus":"matched","threadNote":null,"threadId":"A","threadFingerprint":"fp-123"}
        """
        guard let data = json.data(using: .utf8),
              let decoded = try? JSONDecoder().decode(AdvisorReport.self, from: data),
              decoded.threadFingerprint == "fp-123" else { return false }
        let oldJSON = json.replacingOccurrences(of: ",\"threadFingerprint\":\"fp-123\"", with: "")
        guard let oldData = oldJSON.data(using: .utf8),
              let old = try? JSONDecoder().decode(AdvisorReport.self, from: oldData) else { return false }
        return old.threadFingerprint == nil
    }

    package static func advisorReportDecodesPortfolioFingerprint() -> Bool {
        let json = """
        {"projectTitle":"项目","reply":"","replyWhy":"","cards":[],"revision":"r1","vision":"愿景","progress":"进度","model":"本地","next":"下一步","reason":"理由","available":false,"steps":[],"suggestedSteps":[],"map":null,"notes":{"vision":"愿景","decisions":""},"evidence":[],"answer":null,"basis":null,"source":null,"currentStage":null,"asOf":null,"analyzed":false,"failed":false,"nextSource":"local","replySource":"local","proposal":null,"threadStatus":"matched","threadNote":null,"threadId":"A","portfolioFingerprint":"empty-set-v1"}
        """
        guard let data = json.data(using: .utf8),
              let decoded = try? JSONDecoder().decode(AdvisorReport.self, from: data),
              decoded.portfolioFingerprint == "empty-set-v1" else { return false }
        let legacyJSON = json.replacingOccurrences(of: ",\"portfolioFingerprint\":\"empty-set-v1\"", with: "")
        guard let legacyData = legacyJSON.data(using: .utf8),
              let legacy = try? JSONDecoder().decode(AdvisorReport.self, from: legacyData) else { return false }
        return legacy.portfolioFingerprint == nil
    }

    package static func sameThreadIdAcrossHostsDoesNotRestore() -> Bool {
        let model = AdvisorModel()
        let codex = session("/A", "shared-thread", app: TargetPolicy.codex)
        model.path = "/A"; model.session = codex
        model.displayForTesting(report(status: "matched", thread: "shared", answer: "Codex 旧答"),
                                prompt: AdvisorModel.judgment)
        model.question = "Codex 草稿"
        model.suspend()

        model.prepare(path: "/B", session: session("/B", "other", app: TargetPolicy.deepSeekHarness))
        model.prepare(path: "/A", session: session("/A", "shared-thread", app: TargetPolicy.deepSeekHarness))
        model.displayForTesting(report(status: "matched", thread: "shared"))
        return !model.restored && model.exchanges.isEmpty && model.question.isEmpty
    }

    package static func deepSeekFingerprintGuardsRestoration() -> Bool {
        let model = AdvisorModel()
        let harness = session("/A", "harness-thread", app: TargetPolicy.deepSeekHarness)
        model.path = "/A"; model.session = harness
        model.displayForTesting(report(status: "matched", thread: "harness", answer: "旧答",
                                       threadFingerprint: "old"), prompt: AdvisorModel.judgment)
        model.suspend()
        model.prepare(path: "/B", session: session("/B", "other", app: TargetPolicy.deepSeekHarness))
        model.prepare(path: "/A", session: harness)
        model.displayForTesting(report(status: "matched", thread: "harness", reply: "",
                                       threadFingerprint: "new"))
        return !model.restored && model.outdated && model.report?.reply.isEmpty == true
    }

    package static func changedPortfolioFingerprintDropsOldJudgmentAndHistory() -> Bool {
        let model = AdvisorModel()
        let current = session("/A", "codex|current", app: TargetPolicy.codex)
        model.path = "/A"; model.session = current
        model.displayForTesting(report(status: "matched", thread: "current", answer: "旧跨对话判断",
                                       reply: "旧回复", portfolioFingerprint: "portfolio-v1"),
                                prompt: AdvisorModel.judgment, portfolioAuthorized: true)
        model.suspend()
        model.prepare(path: "/B", session: session("/B", "other", app: TargetPolicy.codex))
        model.prepare(path: "/A", session: current)
        model.displayForTesting(report(status: "matched", thread: "current", reply: "",
                                       portfolioFingerprint: "portfolio-v2"))
        return !model.restored && model.outdated
            && model.requestHistoryForTesting("普通问题", portfolioAuthorized: true).isEmpty
    }

    package static func samePortfolioFingerprintReusesJudgment() -> Bool {
        let model = AdvisorModel()
        let current = session("/A", "codex|current", app: TargetPolicy.codex)
        model.path = "/A"; model.session = current
        model.displayForTesting(report(status: "matched", thread: "current", answer: "可复用判断",
                                       reply: "可复用回复", portfolioFingerprint: "portfolio-v1"),
                                prompt: AdvisorModel.judgment, portfolioAuthorized: true)
        model.suspend()
        model.prepare(path: "/B", session: session("/B", "other", app: TargetPolicy.codex))
        model.prepare(path: "/A", session: current)
        model.displayForTesting(report(status: "matched", thread: "current", answer: "同一证据的新问题",
                                       reply: "同一证据的新回复", portfolioFingerprint: "portfolio-v1"),
                                prompt: "普通问题", portfolioAuthorized: true)
        let history = model.requestHistoryForTesting("普通问题", portfolioAuthorized: true)
        return !model.outdated && !model.restored && model.report?.reply == "同一证据的新回复"
            && history.contains("同一证据的新问题")
    }

    package static func portfolioHistoryStaysLocalWhenDisabled() -> Bool {
        let model = AdvisorModel()
        let current = session("/A", "codex|current", app: TargetPolicy.codex)
        model.path = "/A"; model.session = current
        model.displayForTesting(report(status: "matched", thread: "current", answer: "跨对话判断",
                                       basis: nil), prompt: AdvisorModel.judgment,
                                portfolioAuthorized: true)
        model.displayForTesting(report(status: "matched", thread: "current", answer: "本轮判断"),
                                prompt: "当前问题")
        let history = model.requestHistoryForTesting("下一问")
        return !history.contains("跨对话判断") && history.contains("本轮判断")
    }

    package static func portfolioAnswerWithoutBasisDoesNotRestoreWhenDisabled() -> Bool {
        let model = AdvisorModel()
        let current = session("/A", "codex|current", app: TargetPolicy.codex)
        model.path = "/A"; model.session = current
        model.displayForTesting(report(status: "matched", thread: "current", answer: "被保护的跨对话回答"),
                                prompt: AdvisorModel.judgment, portfolioAuthorized: true)
        model.suspend()
        model.prepare(path: "/B", session: session("/B", "other", app: TargetPolicy.codex))
        model.prepare(path: "/A", session: current)
        model.displayForTesting(report(status: "matched", thread: "current", reply: ""))
        return !model.restored && !model.requestHistoryForTesting("下一问").contains("被保护的跨对话回答")
    }

}
