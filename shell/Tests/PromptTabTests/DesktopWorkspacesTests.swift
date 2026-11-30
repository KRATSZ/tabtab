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
}
