// swift-tools-version: 5.9
import PackageDescription

// The command line tools lack XCTest. Both runners compile the same test files.
let checks: Target = Context.environment["PROMPT_TAB_SELF_CHECK"] == "1"
    ? .executableTarget(
        name: "PromptTabSelfCheck", dependencies: ["PromptTab"], path: ".",
        exclude: ["Sources/PromptTab", "Sources/PromptTabApp", "Info.plist"],
        sources: ["Sources/PromptTabSelfCheck", "Tests/PromptTabTests"],
        swiftSettings: [.define("SELF_CHECK")])
    : .testTarget(name: "PromptTabTests", dependencies: ["PromptTab"])

let package = Package(
    name: "PromptTab",
    defaultLocalization: "en",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "PromptTab", targets: ["PromptTabApp"])],
    targets: [
        .target(name: "PromptTab", resources: [.process("Resources")]),
        .executableTarget(name: "PromptTabApp", dependencies: ["PromptTab"]),
        checks,
    ]
)
