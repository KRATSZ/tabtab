import Foundation
import XCTest

@testable import PromptTab

final class DesktopWorkspacesTests: XCTestCase {
    private var home: URL!

    override func setUpWithError() throws {
        home = FileManager.default.temporaryDirectory.appendingPathComponent("prompttab-workspaces-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: home)
    }

    private func repo(_ path: String) throws -> URL {
        let location = home.appendingPathComponent(path, isDirectory: true)
        try FileManager.default.createDirectory(at: location.appendingPathComponent(".git"), withIntermediateDirectories: true)
        return location.resolvingSymlinksInPath().standardizedFileURL
    }

    private func put(_ path: String, _ value: Any) throws {
        let url = home.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONSerialization.data(withJSONObject: value).write(to: url)
    }

    func testDevinResolvesFolderURIsGeneratedWorkspacesAndRecentWindows() throws {
        let first = try repo("projects/Fixture One")
        let second = try repo("projects/fixture-two")
        let third = try repo("projects/fixture-three")
        let base = "Library/Application Support/Devin"
        let generated = "\(base)/Workspaces/fixture/workspace.json"
        try put("\(base)/User/workspaceStorage/one/workspace.json", ["folder": first.absoluteString])
        try put("\(base)/User/workspaceStorage/two/workspace.json", [
            "workspace": home.appendingPathComponent(generated).absoluteString,
        ])
        try put(generated, ["folders": [["path": second.path, "name": "Fixture Alias"]]])
        try put("\(base)/User/globalStorage/storage.json", [
            "windowsState": ["openedWindows": [["folderUri": third.absoluteString]]],
        ])
        let candidates = DesktopWorkspaces.read(bundle: TargetPolicy.devin, home: home)
        XCTAssertEqual(DesktopWorkspaces.directRepo(document: first.absoluteString, title: "Devin"), first.path)
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "source.swift — Fixture One - Devin", candidates: candidates), first.path)
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "Fixture Alias — Devin", candidates: candidates), second.path)
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "fixture-three — Devin", candidates: candidates), third.path)
    }

    func testHarnessUsesWorkspaceMetadataAndConfiguredRepositoryNames() throws {
        let project = try repo("projects/fixture")
        let configured = try repo("different/configured")
        let collision = try repo("different/fixture")
        try put(".dsh/storages/workspace.json", ["tables": ["workspaces": [
            "fixture-id": ["path": project.path, "title": "Team Workspace"],
        ]]])
        let metadata = DesktopWorkspaces.read(bundle: TargetPolicy.deepSeekHarness, home: home)
        let config = DesktopWorkspaces.configured([configured.path, collision.path])
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "DeepSeek Harness — Team Workspace", candidates: metadata + config), project.path)
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: "configured - DeepSeek Harness", candidates: metadata + config), configured.path)
        XCTAssertNil(DesktopWorkspaces.matchingRepo(title: "fixture - DeepSeek Harness", candidates: metadata + config))
        XCTAssertNil(DesktopWorkspaces.matchingRepo(title: "DeepSeek Harness", candidates: metadata + config))
    }

    private func putHarnessSidecar(_ id: String, title: String, initial: URL, current: URL? = nil,
                                   bucket: String = "fixture-store") throws {
        var rows: [String: Any] = ["title": ["val": title]]
        if let current { rows["workingDirectory"] = ["val": current.path] }
        try put(".dsh/storages/\(bucket)/sessions/\(id).json", [
            "version": 7,
            "record": ["identity": ["formatVersion": 4, "cwd": initial.path], "rows": rows],
        ])
    }

    func testHarnessResolvesTheWholeSessionTitleThroughWorkspaceMembership() throws {
        let project = try repo("projects/fixture")
        let bundle = TargetPolicy.deepSeekHarness
        let sessionTitle = "Review — fixture - release"
        let title = sessionTitle + " — DeepSeek Harness"
        try put(".dsh/storages/workspace.json", ["tables": ["workspaces": [
            "fixture-id": ["path": project.path, "title": "Team Workspace", "sessionIds": ["session-fixture"]],
        ]]])
        try putHarnessSidecar("session-fixture", title: sessionTitle, initial: project)
        // Chromium's JSON can contain an unpaired surrogate in an unused row.
        let unrelated = #"{"version":7,"record":{"identity":{"formatVersion":4,"cwd":"/fixture"},"rows":{"title":{"val":{}},"turnOutline":{"val":"\ud800"}}}}"#
        try Data(unrelated.utf8).write(to: home.appendingPathComponent(".dsh/storages/fixture-store/sessions/session-unlisted.json"))
        let candidates = DesktopWorkspaces.read(bundle: bundle, home: home)
        XCTAssertEqual(DesktopWorkspaces.matchingRepo(title: title, candidates: candidates, bundle: bundle), project.path)
        XCTAssertNil(DesktopWorkspaces.matchingRepo(
            title: "fixture — DeepSeek Harness", candidates: candidates, bundle: bundle))
        let pathTitle = project.path + " — DeepSeek Harness"
        XCTAssertNil(DesktopWorkspaces.directRepo(document: nil, title: pathTitle, bundle: bundle))
        XCTAssertEqual(DesktopWorkspaces.directRepo(document: project.absoluteString, title: pathTitle, bundle: bundle), project.path)
    }

    func testHarnessSessionTitleIsSilentForConflictingMetadata() throws {
        let project = try repo("projects/fixture")
        let other = try repo("projects/other")
        let nonRepo = home.appendingPathComponent("not-a-repo")
        try FileManager.default.createDirectory(at: nonRepo, withIntermediateDirectories: true)
        let bundle = TargetPolicy.deepSeekHarness
        let title = "Fixture Session"
        var workspaces: [String: [String: Any]] = [
            "project": ["path": project.path, "sessionIds": ["session-fixture"]],
            "other": ["path": nonRepo.path, "sessionIds": ["session-other"]],
        ]
        let metadataPath = ".dsh/storages/workspace.json"
        func match() -> String? {
            DesktopWorkspaces.matchingRepo(title: title + " — DeepSeek Harness",
                candidates: DesktopWorkspaces.read(bundle: bundle, home: home), bundle: bundle)
        }
        try put(metadataPath, ["tables": ["workspaces": workspaces]])
        try putHarnessSidecar("session-fixture", title: title, initial: project, current: other)
        XCTAssertNil(match())
        try putHarnessSidecar("session-fixture", title: title, initial: project, current: project)
        XCTAssertEqual(match(), project.path)
        try putHarnessSidecar("session-other", title: title, initial: nonRepo)
        XCTAssertNil(match())
        try putHarnessSidecar("session-other", title: "Other title", initial: nonRepo)
        try putHarnessSidecar("session-fixture", title: "Unlisted duplicate ID", initial: project, bucket: "other-store")
        XCTAssertNil(match())
        try FileManager.default.removeItem(at: home.appendingPathComponent(".dsh/storages/other-store"))
        XCTAssertEqual(match(), project.path)
        workspaces["other"] = ["path": nonRepo.path, "sessionIds": ["session-other", "session-fixture"]]
        try put(metadataPath, ["tables": ["workspaces": workspaces]])
        XCTAssertNil(match())
    }
}
