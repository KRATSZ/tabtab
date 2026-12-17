import AppKit
import ApplicationServices
import Carbon

struct CardElements {
    var selectedRow: AXUIElement?
    var workspaceName: String?
    var messageArea: AXUIElement?
    var composer: AXUIElement?

    var stillSelected: Bool {
        guard let selectedRow else { return true }
        AXUIElementSetMessagingTimeout(selectedRow, 0.04)
        return AXRead.attribute(selectedRow, kAXSelectedAttribute) == true
    }
}

// AX handles are immutable references. Cross-process reads run on a worker queue.
struct ActiveTarget: @unchecked Sendable {
    let pid: pid_t
    let window: AXUIElement
    let repo: String?
    let frame: CGRect
    let secureInput: Bool
    let inputFrame: CGRect?
    let appBundle: String
    let windowTitle: String
    let windowDocument: String?
    let elements: CardElements

    var sessionTitle: String? { DesktopWorkspaces.sessionTitle(windowTitle: windowTitle, bundle: appBundle) }

    func sameSwitch(as other: ActiveTarget) -> Bool {
        pid == other.pid && appBundle == other.appBundle && CFEqual(window, other.window)
            && repo == other.repo && windowTitle == other.windowTitle && windowDocument == other.windowDocument
    }
}

private enum ViewportLimits {
    static let budget: TimeInterval = 0.45
    static let elementLimit = 640
}

@MainActor
final class ActiveTargetDetector {
    private let workspaceHome: URL

    init(workspaceHome: URL = FileManager.default.homeDirectoryForCurrentUser) {
        self.workspaceHome = workspaceHome
    }

    // Obtain window and composer geometry without requiring keyboard focus in the composer.
    func current(in app: NSRunningApplication?, matching previous: ActiveTarget? = nil,
                 completion: @escaping @MainActor (ActiveTarget?) -> Void) {
        guard AXIsProcessTrusted(), let app, let bundle = app.bundleIdentifier,
              TargetPolicy.supportedCardBundles.contains(bundle),
              !app.isTerminated else { completion(nil); return }
        let pid = app.processIdentifier
        let home = workspaceHome
        DispatchQueue.global(qos: .userInitiated).async {
            let target = Self.cardTarget(pid: pid, bundle: bundle, previous: previous, home: home)
            DispatchQueue.main.async { completion(target) }
        }
    }

    nonisolated private static func cardTarget(
        pid: pid_t, bundle: String, previous: ActiveTarget?, home: URL
    ) -> ActiveTarget? {
        let root = AXRead.application(pid)
        guard let window: AXUIElement = AXRead.attribute(root, kAXFocusedWindowAttribute) else { return nil }
        AXUIElementSetMessagingTimeout(window, 0.08)
        guard let frame = elementFrame(window) else { return nil }
        let title: String = AXRead.attribute(window, kAXTitleAttribute) ?? ""
        let document: String? = AXRead.attribute(window, kAXDocumentAttribute)
        let repo: String?
        let elements = previous?.elements ?? (bundle == TargetPolicy.codex ? codexElements(window) : harnessElements(window))
        if let previous {
            // No index scan on the timer. A changed window, title or document invalidates the card.
            guard previous.pid == pid, previous.appBundle == bundle, CFEqual(window, previous.window), title == previous.windowTitle,
                  document == previous.windowDocument else { return nil }
            repo = previous.repo
        } else {
            repo = cardRepo(document: document, title: title, bundle: bundle, workspaceName: elements.workspaceName) {
                DesktopWorkspaces.read(bundle: bundle, home: home)
            }
            // The user may have switched while a large workspace index was being scanned.
            guard let live: AXUIElement = AXRead.attribute(root, kAXFocusedWindowAttribute),
                  CFEqual(window, live), (AXRead.attribute(window, kAXTitleAttribute) as String? ?? "") == title,
                  (AXRead.attribute(window, kAXDocumentAttribute) as String?) == document else { return nil }
        }
        guard elements.stillSelected else { return nil }
        let focus: AXUIElement? = AXRead.attribute(root, kAXFocusedUIElementAttribute)
        if let focus { AXUIElementSetMessagingTimeout(focus, 0.08) }
        let secure = IsSecureEventInputEnabled() || focus.map {
            (AXRead.attribute($0, kAXSubroleAttribute) as String?) == kAXSecureTextFieldSubrole
        } == true
        let inputFrame: CGRect? = elements.composer.flatMap { composer in
            guard let rect = elementFrame(composer), rect.intersects(frame),
                  rect.width >= 80, rect.height >= 12, rect.height < frame.height * 0.6 else { return nil }
            return rect
        } ?? (secure ? nil : focus.flatMap { element in
            let role: String? = AXRead.attribute(element, kAXRoleAttribute)
            if bundle == TargetPolicy.codex {
                let classes: [String] = AXRead.attribute(element, "AXDOMClassList") ?? []
                guard role == kAXTextAreaRole, classes.contains("ProseMirror") else { return nil }
            }
            guard role == kAXTextAreaRole || role == kAXTextFieldRole ||
                    (role == kAXGroupRole && AXRead.attribute(element, "AXEditable") == true),
                  let rect = elementFrame(element), rect.intersects(frame),
                  rect.width >= 80, rect.height >= 12, rect.height < frame.height * 0.6 else { return nil }
            return rect
        })
        return ActiveTarget(pid: pid, window: window, repo: repo, frame: frame, secureInput: secure,
                            inputFrame: inputFrame, appBundle: bundle, windowTitle: title,
                            windowDocument: document, elements: elements)
    }

    // A project may be known even when the thread isn't. The engine alone resolves same-project
    // duplicates using visible text. A title spanning projects still cannot select a repository.
    nonisolated static func cardRepo(
        document: String?, title: String, bundle: String, workspaceName: String? = nil,
        workspaces: () -> [DesktopWorkspace]
    ) -> String? {
        guard TargetPolicy.supportedCardBundles.contains(bundle) else { return nil }
        if let direct = DesktopWorkspaces.directRepo(document: document, title: title, bundle: bundle) { return direct }
        let candidates = workspaces()
        if bundle == TargetPolicy.codex {
            return DesktopWorkspaces.codexCardWorkspace(title: title, candidates: candidates)
        }
        let match = DesktopWorkspaces.matchingRepo(title: title, candidates: candidates, bundle: bundle)
        // A selected session's own project row can identify the directory for an untitled
        // conversation. Never use recent folders or a guessed session ID to break a tie.
        if let workspaceName {
            let repos = Set(candidates.filter { $0.names.contains(workspaceName.trimmed.lowercased()) }.map(\.repo))
            if repos.count == 1, let selected = repos.first {
                guard match == nil || match == selected else { return nil }
                return selected
            }
        }
        return match
    }

    // A Codex editor may be visible without owning keyboard focus. Look only for its geometry,
    // never its value. A small traversal budget keeps a missing editor from blocking the card.
    nonisolated private static func codexElements(_ window: AXUIElement) -> CardElements {
        let budget = AXRead.Budget(deadline: ProcessInfo.processInfo.systemUptime + 0.16, timeout: 0.035)
        var result = CardElements()
        var stack = [window]
        for _ in 0..<160 {
            guard let element = stack.popLast(), budget.prepare(element) else { break }
            guard let role: String = AXRead.attribute(element, kAXRoleAttribute),
                  [kAXWindowRole, kAXGroupRole, kAXScrollAreaRole, "AXWebArea", kAXTextAreaRole, "AXSplitGroup"].contains(role)
            else { continue }
            let classes: [String] = AXRead.attribute(element, "AXDOMClassList") ?? []
            if classes.contains(where: { $0.lowercased().contains("sidebar") }) { continue }
            if classes.contains(where: { $0.hasPrefix("ComposerLayoutBody-") })
                || (role == kAXTextAreaRole && classes.contains("ProseMirror")) {
                result.composer = element
                break
            }
            if role != kAXTextAreaRole, let children = budget.children(of: element, limit: 48) {
                stack.append(contentsOf: children)
            }
        }
        return result
    }

    /// Harness exposes the selected sidebar row and the composer even when keyboard focus
    /// is elsewhere. Avoid traversing message history during this short geometry lookup.
    nonisolated private static func harnessElements(_ window: AXUIElement) -> CardElements {
        let budget = AXRead.Budget(deadline: ProcessInfo.processInfo.systemUptime + 0.16, timeout: 0.04)
        var result = CardElements()
        var queue = [window]
        var index = 0
        while index < min(queue.count, 144), budget.hasTime {
            let element = queue[index]
            index += 1
            guard budget.prepare(element), let role: String = AXRead.attribute(element, kAXRoleAttribute) else { continue }
            if role == kAXOutlineRole {
                if let selected: [AXUIElement] = AXRead.attribute(element, kAXSelectedRowsAttribute),
                   selected.count == 1, let row = selected.first, budget.prepare(row),
                   hasClass(row, suffix: "_sessionRow"), AXRead.attribute(row, kAXSelectedAttribute) == true {
                    result.selectedRow = row
                    if let group: AXUIElement = AXRead.attribute(row, kAXParentAttribute), budget.prepare(group),
                       let project = budget.children(of: group, limit: 1)?.first, budget.prepare(project),
                       hasClass(project, suffix: "_projectRow") {
                        result.workspaceName = AXRead.attribute(project, kAXTitleAttribute)
                    }
                }
            } else if [kAXWindowRole, kAXGroupRole, "AXWebArea", kAXScrollAreaRole].contains(role) {
                if hasClass(element, suffix: "_scrollBody") {
                    result.messageArea = element
                    result.composer = budget.children(of: element, limit: 8)?.first {
                        budget.prepare($0) && hasClass($0, suffix: "_composerSeat")
                    }
                } else if let children = budget.children(of: element, limit: 32) {
                    queue.append(contentsOf: children)
                }
            }
            if result.messageArea != nil && result.selectedRow != nil { break }
        }
        return result
    }

    nonisolated private static func hasClass(_ element: AXUIElement, suffix: String) -> Bool {
        let names: [String] = AXRead.attribute(element, "AXDOMClassList") ?? []
        return names.contains { $0.hasSuffix(suffix) }
    }

    /// Race the AX walk against a real deadline. A hung accessibility provider cannot delay
    /// card.read or deliver a second result. Never reuse a viewport by title across openings.
    func readViewport(for target: ActiveTarget, completion: @escaping @MainActor (String?) -> Void) {
        guard TargetPolicy.supportedCardBundles.contains(target.appBundle), !target.secureInput else { completion(nil); return }
        let deadline = ProcessInfo.processInfo.systemUptime + ViewportLimits.budget
        var reply: (@MainActor (String?) -> Void)? = completion
        let finish: @MainActor (String?) -> Void = { text in
            let callback = reply
            reply = nil
            callback?(text)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + ViewportLimits.budget) { finish(nil) }
        DispatchQueue.global(qos: .userInitiated).async {
            let value = Self.visibleText(target, deadline: deadline)
            DispatchQueue.main.async { finish(value) }
        }
    }

    nonisolated private static func visibleText(_ target: ActiveTarget, deadline: TimeInterval) -> String? {
        guard target.pid > 0, target.pid != getpid(), !IsSecureEventInputEnabled() else { return nil }
        let budget = AXRead.Budget(deadline: deadline, timeout: 0.05)
        var visibleFrame = target.frame
        if let area = target.elements.messageArea, let rect = elementFrame(area) {
            visibleFrame = visibleFrame.intersection(rect)
        }
        if let composer = target.inputFrame, composer.minY > target.frame.midY {
            visibleFrame.size.height = min(visibleFrame.height, composer.minY - visibleFrame.minY)
        }
        guard !visibleFrame.isNull, visibleFrame.size.height > 0 else { return nil }
        var stack = [(target.elements.messageArea ?? target.window, 0)]
        var pieces: [String] = []
        var length = 0
        // Electron nests messages many groups deep. Visit the tail first and only take
        // visible static text, pruning controls and the entire editable composer subtree.
        for _ in 0..<ViewportLimits.elementLimit {
            guard ProcessInfo.processInfo.systemUptime < deadline - 0.06,
                  let (element, depth) = stack.popLast(), budget.prepare(element) else { break }
            guard let role: String = AXRead.attribute(element, kAXRoleAttribute) else { continue }
            if [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, kAXButtonRole, kAXToolbarRole,
                kAXOutlineRole, kAXMenuRole, kAXPopUpButtonRole, kAXCheckBoxRole].contains(role) { continue }
            if role == kAXStaticTextRole {
                guard let rect = elementFrame(element), visibleFrame.intersects(rect),
                      let value: String = AXRead.attribute(element, kAXValueAttribute) else { continue }
                let clean = String(String.UnicodeScalarView(value.unicodeScalars.filter {
                    !CharacterSet.controlCharacters.contains($0) || $0.value == 10 || $0.value == 9
                })).trimmed
                guard !clean.isEmpty else { continue }
                pieces.append(clean)
                length += clean.utf16.count
                if length >= 4000 { break }
                continue
            }
            guard depth < 24, (AXRead.attribute(element, "AXEditable") as Bool?) != true else { continue }
            let classes: [String] = AXRead.attribute(element, "AXDOMClassList") ?? []
            if classes.contains(where: {
                let name = $0.lowercased()
                return name.contains("composer") || name.contains("sidebar")
                    || (target.appBundle == TargetPolicy.codex && (name.contains("prosemirror")
                        || name.contains("monaco-editor") || name.contains("xterm")))
            }) { continue }
            let visible: [AXUIElement]? = AXRead.attribute(element, kAXVisibleChildrenAttribute)
            let children = visible ?? budget.children(of: element, limit: ViewportLimits.elementLimit) ?? []
            for child in children.suffix(ViewportLimits.elementLimit) { stack.append((child, depth + 1)) }
        }
        guard budget.hasTime, !pieces.isEmpty, !IsSecureEventInputEnabled(), target.elements.stillSelected,
              (AXRead.attribute(target.window, kAXTitleAttribute) as String? ?? "") == target.windowTitle
        else { return nil }
        return CardRequest.boundedViewport(pieces.reversed().joined(separator: "\n"))
    }

    nonisolated static func repoRoot(_ path: String) -> String? {
        guard path.hasPrefix("/") else { return nil }
        var url = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL
        while true {
            if FileManager.default.fileExists(atPath: url.appendingPathComponent(".git").path) { return url.path }
            if url.path == "/" { return nil }
            url.deleteLastPathComponent()
        }
    }

    nonisolated private static func elementFrame(_ element: AXUIElement) -> CGRect? {
        guard let position: CFTypeRef = AXRead.attribute(element, kAXPositionAttribute),
            let size: CFTypeRef = AXRead.attribute(element, kAXSizeAttribute),
            CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID()
        else { return nil }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
            AXValueGetValue(size as! AXValue, .cgSize, &dimensions),
            dimensions.width > 0, dimensions.height > 0
        else { return nil }
        return CGRect(origin: point, size: dimensions)
    }
}
