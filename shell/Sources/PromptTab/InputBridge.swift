import AppKit
import ApplicationServices
import Carbon

package enum ShortcutMode: String {
    case coexist, exclusive

    package var labelKey: String {
        switch self {
        case .coexist: return "Keep Tab as usual (use ⌥Tab to add a suggestion)"
        case .exclusive: return "Use Tab to add a suggestion"
        }
    }
}

let forbiddenInputCharacters = CharacterSet.controlCharacters.union(.newlines)
    .subtracting(CharacterSet(charactersIn: "\u{200C}\u{200D}"))

package struct RecentInput {
    private var storage: [Character?]
    private var head = 0
    private var count = 0
    private(set) var wrapped = false

    package init(capacity: Int = 512) {
        precondition(capacity > 0)
        storage = Array(repeating: nil, count: capacity)
    }

    package mutating func append(_ text: String) {
        guard !text.isEmpty, text.rangeOfCharacter(from: forbiddenInputCharacters) == nil else { return }
        var incoming = text[...]
        let last = (head + max(0, count - 1)) % storage.count
        if count > 0, let previous = storage[last] {
            let joined = String(previous) + text
            storage[last] = joined.first
            incoming = joined.dropFirst()
        }
        for character in incoming {
            storage[(head + count) % storage.count] = character
            if count == storage.count {
                head = (head + 1) % storage.count
                wrapped = true
            } else {
                count += 1
            }
        }
    }

    package mutating func backspace() {
        guard count > 0 else { return }
        count -= 1
        storage[(head + count) % storage.count] = nil
    }

    package func recentText() -> String {
        String((0..<count).compactMap { storage[(head + $0) % storage.count] })
    }

    package mutating func reset() {
        storage = Array(repeating: nil, count: storage.count)
        head = 0
        count = 0
        wrapped = false
    }
}

enum NumberShortcut {
    static func index(code: Int64, flags: CGEventFlags, repeating: Bool, count: Int, enabled: Bool, targetActive: Bool) -> Int? {
        guard enabled, targetActive, flags == .maskAlternate, !repeating, (18...20).contains(code) else { return nil }
        let index = Int(code - 18)
        return index < count ? index : nil
    }
}

package final class InputBridge {
    package typealias Cancel = () -> Void
    package typealias Schedule = (Int, @escaping () -> Void) -> Cancel
    package enum Key {
        case text(String)
        case backspace, clear, submit, escape, up, down
        case shortcut(repeating: Bool)
    }

    package var mode: ShortcutMode = .coexist
    package var isPlainKeyboardLayout: () -> Bool = { true }
    package var apply: ((String?) -> Bool)?
    package var suggest: ((String, String, @escaping (String) -> Void) -> Cancel)?
    package var search: ((LibraryQuery, String, @escaping ([LibraryPrompt]) -> Void) -> Cancel)?
    package var replacePrefix: ((LibraryPrompt, Int) -> Bool)?
    package var feedback: ((LibraryPrompt, FeedbackEvent, String, String?) -> Void)?
    package var libraryVisible: (() -> Bool)?
    package var currentTarget: (() -> ActiveTarget?)?
    package var hudVisibleForTarget: (ActiveTarget) -> Bool = { _ in false }
    var numberShortcuts = true
    package var suggestionCount: (() -> Int)?
    package var selectedSuggestionIndex: (() -> Int?)?
    var pageSuggestion: ((Int) -> Bool)?
    package var moveSuggestionSelection: ((Int) -> Bool)?
    package var applySuggestion: ((Int) -> Bool)?
    package var quickAccept: (() -> Bool)?
    package var dismissHUD: (() -> Bool)?
    package var undoSuggestion: (() -> Bool)?
    var draftInteraction: (() -> Void)?
    var draftSubmit: (() -> Void)?
    private var swallowingUndoRepeat = false
    private var swallowingQuickAcceptRepeat = false
    private var quickAcceptRepeatTarget: ActiveTarget?
    package var hudContainsPointer: ((CGPoint) -> Bool)?
    var suggestionChanged: (() -> Void)?
    package private(set) var suffix: String?
    private var library: LibraryList?
    package var selectedLibraryPrompt: LibraryPrompt? { library?.selected }
    private var startsAtBoundary = true
    private var adoptedDraft: (prompt: LibraryPrompt, text: String)?
    package var prefix: String { buffer.recentText() }
    var isListening: Bool { tap.map { CGEvent.tapIsEnabled(tap: $0) } ?? false }

    private let schedule: Schedule
    private var buffer = RecentInput()
    private var trackedTarget: ActiveTarget?
    private var debounce: Cancel?
    private var request: Cancel?
    private var revision = 0
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private var tapContext: Unmanaged<TapContext>?

    private final class TapContext {
        weak var bridge: InputBridge?
        init(_ bridge: InputBridge) { self.bridge = bridge }
    }

    package init(schedule: @escaping Schedule) { self.schedule = schedule }

    convenience init() {
        self.init { milliseconds, action in
            let timer = Timer(timeInterval: Double(milliseconds) / 1000, repeats: false) { _ in action() }
            RunLoop.main.add(timer, forMode: .common)
            return { timer.invalidate() }
        }
        isPlainKeyboardLayout = Self.usesKeyboardLayout
    }

    private static func usesKeyboardLayout() -> Bool {
        guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue() else { return false }
        return withExtendedLifetime(source) {
            guard let type = TISGetInputSourceProperty(source, kTISPropertyInputSourceType) else { return false }
            return CFEqual(Unmanaged<CFString>.fromOpaque(type).takeUnretainedValue(), kTISTypeKeyboardLayout)
        }
    }

    func setListening(_ enabled: Bool) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard enabled else {
            if tap != nil { stopListening() }
            return
        }
        if let tap {
            if !isListening {
                CGEvent.tapEnable(tap: tap, enable: true)
                reset()
            }
            return
        }

        let events: [CGEventType] = [.keyDown, .keyUp, .leftMouseDown, .rightMouseDown, .otherMouseDown]
        let mask = events.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
        let context = Unmanaged.passRetained(TapContext(self))
        guard
            let port = CGEvent.tapCreate(
                tap: .cgSessionEventTap, place: .headInsertEventTap,
                options: .defaultTap, eventsOfInterest: mask,
                callback: {
                    _, type, event, info in
                    let original = Unmanaged.passUnretained(event)
                    guard let info, let bridge = Unmanaged<TapContext>.fromOpaque(info).takeUnretainedValue().bridge
                    else {
                        return original
                    }
                    dispatchPrecondition(condition: .onQueue(.main))
                    // Core Graphics owns the incoming event for the duration of the callback.
                    return bridge.handle(type, event: event) == nil ? nil : original
                }, userInfo: context.toOpaque())
        else {
            context.release()
            return
        }
        guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0) else {
            CFMachPortInvalidate(port)
            context.release()
            return
        }
        tap = port
        self.source = source
        tapContext = context
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: port, enable: true)
    }

    func stopListening() {
        dispatchPrecondition(condition: .onQueue(.main))
        removeTap()
        reset()
    }

    private func removeTap() {
        if let tap { CFMachPortInvalidate(tap) }
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        tap = nil
        source = nil
        tapContext?.release()
        tapContext = nil
    }

    deinit {
        debounce?()
        request?()
        // The application explicitly removes the tap on the main thread before releasing the bridge.
        if tap != nil {
            dispatchPrecondition(condition: .onQueue(.main))
            removeTap()
        }
    }

    package func updateTarget(_ target: ActiveTarget?) {
        let destination = target.flatMap { $0.acceptsPaste && !$0.secureInput ? $0 : nil }
        let changed = !isTracking(destination)
        trackedTarget = destination
        if changed { reset() }
    }

    func continuation(for target: ActiveTarget) -> String? {
        isTracking(target) ? suffix : nil
    }

    func libraryList(for target: ActiveTarget) -> LibraryList? {
        isTracking(target) ? library : nil
    }

    func isTracking(_ destination: ActiveTarget?) -> Bool {
        guard let trackedTarget, let destination else { return trackedTarget == nil && destination == nil }
        return trackedTarget.sameDestination(as: destination)
    }

    package func reset() {
        clear(startsAtBoundary: true)
    }

    private func clear(startsAtBoundary: Bool) {
        buffer.reset()
        self.startsAtBoundary = startsAtBoundary
        adoptedDraft = nil
        clearQuickAcceptRepeat()
        invalidateSuggestion()
        setLibrary(nil)
    }

    private func clearQuickAcceptRepeat() {
        swallowingQuickAcceptRepeat = false
        quickAcceptRepeatTarget = nil
    }

    private func armQuickAcceptRepeat(target: ActiveTarget?) {
        guard let target, target.acceptsPaste, !target.secureInput else {
            clearQuickAcceptRepeat()
            return
        }
        swallowingQuickAcceptRepeat = true
        quickAcceptRepeatTarget = target
    }

    private func setLibrary(_ value: LibraryList?) {
        guard library != value else { return }
        library = value
        suggestionChanged?()
    }

    private func dismissLibrary(repo: String) {
        if let selected = library?.selected, libraryVisible?() ?? true {
            feedback?(selected, .ignored, repo, nil)
        }
        setLibrary(nil)
    }

    private func editDraft(with key: Key) {
        guard var draft = adoptedDraft else { return }
        switch key {
        case .text(let text):
            guard draft.text.utf16.count + text.utf16.count <= 65_536 else {
                adoptedDraft = nil
                return
            }
            draft.text += text
        case .backspace:
            guard !draft.text.isEmpty else {
                adoptedDraft = nil
                return
            }
            draft.text.removeLast()
        default:
            return
        }
        adoptedDraft = draft
    }

    private func acceptLibrary(repeating: Bool, repo: String) -> Bool {
        guard !repeating, let list = library, libraryVisible?() ?? true, let selected = list.selected,
            LibraryQuery(prefix, startsAtBoundary: startsAtBoundary && !buffer.wrapped) == list.query,
            replacePrefix?(selected, list.query.backspaces) == true
        else { return false }
        for _ in 0..<list.query.backspaces { buffer.backspace() }
        if let lastLine = selected.text.split(separator: "\n", omittingEmptySubsequences: false).last {
            if selected.text.contains("\n") {
                buffer.reset()
                startsAtBoundary = true
            }
            buffer.append(String(lastLine).replacingOccurrences(of: "\t", with: " "))
        }
        invalidateSuggestion()
        setLibrary(nil)
        adoptedDraft = (selected, selected.text)
        feedback?(selected, .adopted, repo, selected.text)
        return true
    }

    private func searchLibrary(_ query: LibraryQuery, repo: String) {
        setLibrary(LibraryList(query: query, entries: nil))
        let expected = revision
        debounce = schedule(80) { [weak self] in
            guard let self, self.isCurrent(expected) else { return }
            self.debounce = nil
            guard let search = self.search else {
                self.setLibrary(LibraryList(query: query, entries: []))
                return
            }
            self.request = search(query, repo) { [weak self] entries in
                guard let self, self.isCurrent(expected) else { return }
                self.request = nil
                self.setLibrary(LibraryList(query: query, entries: entries))
            }
        }
    }

    private func invalidateSuggestion() {
        revision += 1
        debounce?()
        debounce = nil
        request?()
        request = nil
        setSuffix(nil)
    }

    private func setSuffix(_ value: String?) {
        guard suffix != value else { return }
        suffix = value
        suggestionChanged?()
    }

    private func isCurrent(_ expected: Int) -> Bool {
        guard revision == expected else { return false }
        if let currentTarget { updateTarget(currentTarget()) }
        return revision == expected
    }

    @discardableResult
    package func receive(_ key: Key, repo: String?, secure: Bool) -> Bool {
        guard let repo, !secure else {
            reset()
            return false
        }

        switch key {
        case .submit:
            if let draft = adoptedDraft, draft.text != draft.prompt.text {
                feedback?(draft.prompt, .edited, repo, nil)
            }
            dismissLibrary(repo: repo)
            reset()
            return false
        case .clear:
            dismissLibrary(repo: repo)
            clear(startsAtBoundary: false)
            return false
        case .escape, .up, .down:
            if var list = library, libraryVisible?() ?? true {
                if case .escape = key {
                    invalidateSuggestion()
                    dismissLibrary(repo: repo)
                } else if let entries = list.entries, !entries.isEmpty {
                    let step = if case .up = key { -1 } else { 1 }
                    list.selection = (list.selection + step + entries.count) % entries.count
                    setLibrary(list)
                }
                return true
            }
            clear(startsAtBoundary: false)
            return false
        case .shortcut(let repeating):
            if library != nil {
                if acceptLibrary(repeating: repeating, repo: repo) { return true }
                if !repeating {
                    dismissLibrary(repo: repo)
                    clear(startsAtBoundary: false)
                }
                return false
            }
            let offered = suffix
            let count = suggestionCount?() ?? 0
            let expected = revision
            let applied: Bool
            if !repeating, offered == nil, count > 0 {
                let selected = selectedSuggestionIndex?() ?? 0
                applied = applySuggestion?((0..<count).contains(selected) ? selected : 0) == true
            } else {
                applied = !repeating && (offered != nil || prefix.isEmpty) && apply?(offered) == true
            }
            invalidateSuggestion()
            if applied, revision == expected + 1, let offered {
                buffer.append(offered)
                editDraft(with: .text(offered))
            }
            return applied
        case .text(let text):
            buffer.append(text)
        case .backspace:
            buffer.backspace()
        }
        editDraft(with: key)
        suggestAfterEdit(key, repo: repo)
        return false
    }

    private func suggestAfterEdit(_ key: Key, repo: String) {
        let token = LibraryQuery(prefix, startsAtBoundary: startsAtBoundary && !buffer.wrapped)
        if let token {
            let newlyTyped: Bool
            if case .text(let text) = key {
                newlyTyped = token.backspaces <= text.count
            } else {
                newlyTyped = false
            }
            if newlyTyped || library != nil {
                if newlyTyped { dismissLibrary(repo: repo) }
                if library?.query != token {
                    invalidateSuggestion()
                    searchLibrary(token, repo: repo)
                }
                return
            }
        }
        dismissLibrary(repo: repo)
        invalidateSuggestion()
        guard !prefix.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        let expected = revision
        debounce = schedule(180) { [weak self] in
            guard let self, self.isCurrent(expected) else { return }
            self.debounce = nil
            self.request = self.suggest?(self.prefix, repo) { [weak self] reply in
                guard let self, self.isCurrent(expected) else { return }
                self.request = nil
                guard !reply.trimmingCharacters(in: .whitespaces).isEmpty,
                    reply.rangeOfCharacter(from: forbiddenInputCharacters) == nil
                else { return }
                self.setSuffix(reply)
            }
        }
    }

    package func handle(_ type: CGEventType, event: CGEvent) -> CGEvent? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            reset()
            draftInteraction?()
            return event
        }
        if type == .keyUp {
            if event.getIntegerValueField(.keyboardEventKeycode) == 48 {
                clearQuickAcceptRepeat()
            }
            return event
        }
        guard type == .keyDown else {
            clearQuickAcceptRepeat()
            if hudContainsPointer?(event.location) == true { return event }
            _ = dismissHUD?()
            clear(startsAtBoundary: false)
            draftInteraction?()
            return event
        }
        if event.getIntegerValueField(.eventSourceUserData) == TextInjector.eventTag {
            return event
        }
        if consumesKey(event) { return nil }
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        if (code == 36 || code == 76), [.init(), .maskCommand].contains(shortcutFlags(event)),
            event.getIntegerValueField(.keyboardEventAutorepeat) == 0 {
            draftSubmit?()
        }
        draftInteraction?()
        return event
    }

    private func consumesKey(_ event: CGEvent) -> Bool {
        let flags = shortcutFlags(event)
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        let repeating = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
        let plainLayout = isPlainKeyboardLayout()
        if repeating {
            // Modifier keys can be released before a still-held Tab starts
            // repeating. The physical keycode, not the current chord, owns
            // this repeat window.
            if swallowingQuickAcceptRepeat, code == 48,
               let expected = quickAcceptRepeatTarget,
               let current = currentTarget?(), current.acceptsPaste, !current.secureInput,
               current.sameDestination(as: expected) {
                return true
            }
            clearQuickAcceptRepeat()
        } else {
            // A normal key starts a new physical sequence. Do not let a
            // successful quick accept affect a later press.
            clearQuickAcceptRepeat()
        }
        let option = flags == .maskAlternate
        let undoChord = option && code == 6
        if !undoChord || !repeating { swallowingUndoRepeat = false }
        let escape = code == 53 && flags.isEmpty
        let tabShortcut = code == 48 && flags == (mode == .coexist ? .maskAlternate : [])
        let optionNumber = option && (18...20).contains(code)
        let optionTab = option && code == 48
        // Advisor quick accept is considered before the general layout gate,
        // but an exclusive bare Tab is eligible only on a plain layout. An
        // explicit ⌥Tab remains an opt-in shortcut under an input method.
        if (optionTab || (tabShortcut && plainLayout)), !repeating {
            let target = currentTarget?()
            if target?.acceptsPaste == true, target?.secureInput == false,
               quickAccept?() == true {
                armQuickAcceptRepeat(target: target)
                return true
            }
        }
        let optionPage = (flags == .maskAlternate || flags == [.maskAlternate, .maskSecondaryFn]) && (code == 116 || code == 121)
        let optionArrow = option && (123...126).contains(code)
        let verticalArrow = code == 125 || code == 126
        // The session tap sees physical keys before the focused app interprets them through its input method.
        // Only HUD shortcuts may use this path while an input method owns text composition.
        guard plainLayout || escape || undoChord || optionNumber || optionPage
                || (optionTab && tabShortcut) || (optionArrow && verticalArrow) else {
            clear(startsAtBoundary: false)
            return false
        }
        let target = currentTarget?()
        updateTarget(target)
        guard let target, !target.secureInput else { return false }
        if escape, !repeating, libraryVisible?() != true, dismissHUD?() == true { return true }
        guard target.acceptsPaste else { return false }
        if optionPage { return hudVisibleForTarget(target) && pageSuggestion?(code == 116 ? -1 : 1) == true }
        if undoChord {
            if !repeating, hudVisibleForTarget(target), undoSuggestion?() == true {
                swallowingUndoRepeat = true
            }
            if swallowingUndoRepeat { return true }
        }
        if (optionNumber || optionArrow || optionTab), hudVisibleForTarget(target) {
            return consumesHUDChord(code: code, flags: flags, repeating: repeating, plainLayout: plainLayout,
                                    tabShortcut: tabShortcut, repo: target.repo)
        }
        if optionTab || (!plainLayout && !escape) {
            clear(startsAtBoundary: false)
            return false
        }
        let key = key(for: event)
        if case .text(let text) = key, prefix.isEmpty, text.first == "/" || text.first == "$",
            let position = target.textBeforeCursor(utf16Length: 1)
        {
            startsAtBoundary = !position.selecting && (position.text.isEmpty || position.text == " ")
        }
        let handled = receive(key, repo: target.repo, secure: target.secureInput)
        if case .escape = key, handled { _ = dismissHUD?() }
        return handled
    }

    private func consumesHUDChord(
        code: Int64, flags: CGEventFlags, repeating: Bool, plainLayout: Bool, tabShortcut: Bool, repo: String
    ) -> Bool {
        let count = suggestionCount?() ?? 0
        // With an input method selected, only chords that already have a HUD action are owned.
        if (18...20).contains(code) {
            if let index = NumberShortcut.index(code: code, flags: flags, repeating: repeating,
                count: count, enabled: numberShortcuts, targetActive: true) {
                _ = applySuggestion?(index)
                return true
            }
            if plainLayout { return true }
            clear(startsAtBoundary: false)
            return false
        }
        if (123...126).contains(code) {
            if plainLayout || code == 125 || code == 126 {
                let previous = code == 123 || code == 126
                if plainLayout, libraryVisible?() == true {
                    _ = receive(previous ? .up : .down, repo: repo, secure: false)
                    return true
                }
                let moved = moveSuggestionSelection?(previous ? -1 : 1) == true
                if moved || plainLayout { return true }
            }
            clear(startsAtBoundary: false)
            return false
        }
        let libraryShown = libraryVisible?() ?? (library != nil)
        let tabCanAct = libraryShown ? library?.selected != nil : count > 0 || suffix != nil
        if tabShortcut, tabCanAct {
            _ = receive(.shortcut(repeating: repeating), repo: repo, secure: false)
        }
        return plainLayout || (tabShortcut && (tabCanAct || libraryShown))
    }

    private func shortcutFlags(_ event: CGEvent) -> CGEventFlags {
        event.flags.intersection([.maskAlternate, .maskControl, .maskShift, .maskCommand, .maskSecondaryFn])
    }

    private func key(for event: CGEvent) -> Key {
        let flags = shortcutFlags(event)
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        switch code {
        case 48 where flags == (mode == .coexist ? .maskAlternate : []):
            return .shortcut(repeating: event.getIntegerValueField(.keyboardEventAutorepeat) != 0)
        case 51 where flags.isEmpty:
            return .backspace
        case 36 where flags.isEmpty, 76 where flags.isEmpty:
            return .submit
        case 53 where flags.isEmpty:
            return .escape
        case 126 where flags.isEmpty:
            return .up
        case 125 where flags.isEmpty:
            return .down
        case 36, 48, 51, 53, 76, 115...126:
            return .clear
        default:
            guard flags.intersection([.maskControl, .maskCommand, .maskSecondaryFn]).isEmpty else { return .clear }
            var characters = [UniChar](repeating: 0, count: 16)
            var length = 0
            event.keyboardGetUnicodeString(
                maxStringLength: characters.count, actualStringLength: &length,
                unicodeString: &characters)
            guard length > 0, length <= characters.count else { return .clear }
            let text = String(decoding: characters.prefix(length), as: UTF16.self)
            return text.rangeOfCharacter(from: forbiddenInputCharacters) == nil ? .text(text) : .clear
        }
    }
}
