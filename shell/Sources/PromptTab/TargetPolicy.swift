enum TargetPolicy {
    static let codex = "com.openai.codex"
    static let deepSeekHarness = "com.deepseek.dsh"
    static let supportedCardBundles: Set<String> = [deepSeekHarness, codex]
}
