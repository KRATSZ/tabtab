// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "PromptTab",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "PromptTab", targets: ["PromptTabApp"])],
    targets: [
        .target(name: "ProcessProbe", publicHeadersPath: "include"),
        .target(name: "PromptTab", dependencies: ["ProcessProbe"]),
        .executableTarget(name: "PromptTabApp", dependencies: ["PromptTab"]),
        .executableTarget(name: "PromptTabSelfCheck", dependencies: ["PromptTab"]),
        .testTarget(name: "PromptTabTests", dependencies: ["PromptTab"]),
    ]
)
