import Foundation
import PromptTab

struct PhraseSettingsChecks {
    func testListKeepsPreviewsSourcesAndMovesSavedEntries() {
        let old = PhraseEntry(id: "old.json", name: "我的常用语", text: "第一行\n第二行\n第三行", origin: .user)
        let preset = PhraseEntry(id: "preset-1.md", name: "先给方案", text: "先给方案。", origin: .preset)
        let saved = PhraseEntry(id: "new.md", name: "编辑后", text: "更新后的正文", origin: .user)
        var state = PhraseSettingsState()
        state.setEntries([old, preset])
        checkEqual(old.preview, "第一行\n第二行")
        checkEqual(state.entries.map(\.origin), [.user, .preset])
        state.saved(saved, replacing: old.id)
        state.saved(saved)
        checkEqual(state.entries, [saved, preset])
        state.deleted(preset.id)
        checkEqual(state.entries, [saved])
    }

    func testCandidatesHideUntilTheNextVisitAndIgnoreStaleProjects() {
        var state = PhraseSettingsState()
        let values = (1...4).map { PhraseCandidate(id: "\($0)", name: "短名称", text: "重复的完整句子") }
        state.selectRepo("/first")
        state.setCandidates(values, repo: "/first")
        checkEqual(state.candidates.map(\.id), ["1", "2", "3"])
        state.hideCandidate("1", repo: "/first")
        state.setCandidates(Array(values.prefix(3)), repo: "/first")
        checkEqual(state.candidates.map(\.id), ["2", "3"])
        state.selectRepo("/next")
        state.setCandidates(values, repo: "/first")
        checkTrue(state.candidates.isEmpty)
        state.setCandidates(values, repo: "/next")
        state.hideCandidate("1", repo: "/first")
        checkEqual(state.candidates.map(\.id), ["1", "2", "3"])
    }

    func testDraftValidationUsesUnicodeScalarsAndKeepsParagraphs() {
        var draft = PhraseDraft()
        checkFalse(draft.canSave)
        draft.name = "复验 👩🏽‍💻"
        draft.text = "第一行\r\n\t第二行"
        checkTrue(draft.canSave)
        draft.text = String(repeating: "😀", count: 1000)
        checkTrue(draft.canSave)
        draft.text += "字"
        checkFalse(draft.canSave)
        draft.text = "一\u{0000}二"
        checkFalse(draft.canSave)
        draft.text = "正文"
        draft.name = "无效\n名称"
        checkFalse(draft.canSave)
    }

    func testWireParametersAndLocalizedLabels() throws {
        let request = try PhraseRequest.accept(repo: "/repo", candidateId: "abc", name: "收藏").encode(id: 7)
        checkEqual(request.last, 10)
        let fields = try unwrap(JSONSerialization.jsonObject(with: request) as? [String: Any])
        checkEqual(fields["method"] as? String, "phrases.accept")
        checkEqual(fields["params"] as? [String: String], ["repoPath": "/repo", "candidateId": "abc", "name": "收藏"])
        let response = """
        {"jsonrpc":"2.0","id":7,"result":{"entries":[{"id":"preset-1.md","name":"预置","text":"正文","origin":"preset"}],
        "candidates":[{"id":"abc","name":"收藏","text":"候选原文"}]}}
        """
        let result = try RPCCodec.decode(PhraseRPCResult.self, data: Data(response.utf8), id: 7)
        checkEqual(result.entries?.first?.origin, .preset)
        checkEqual(result.candidates?.first?.text, "候选原文")
        for language in ["en", "zh-Hans", "zh-Hant"] {
            let strings = try AppText.strings(language: language)
            for key in ["Common Phrases", "You say this often. Save it?", "Add Phrase", "Keep Phrase", "Dismiss Phrase",
                        "Delete this phrase?", PhraseOrigin.user.title, PhraseOrigin.discovered.title, PhraseOrigin.preset.title] {
                checkTrue(strings[key]?.isEmpty == false)
            }
        }
    }
}
