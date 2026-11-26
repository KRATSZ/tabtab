import AppKit
import ApplicationServices

package enum ShortcutMode: String { case coexist, exclusive }

package protocol InputRingBuffer {
    mutating func append(_ text: String)
    func recentText() -> String
    mutating func reset()
}

package struct RecentInput: InputRingBuffer {
    private var storage: [Character?]
    private var head = 0
    private var count = 0
    private(set) var wrapped = false

    package init(capacity: Int = 512) {
        precondition(capacity > 0)
        storage = Array(repeating: nil, count: capacity)
    }

    package mutating func append(_ text: String) {
        guard text.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil else { return }
        for character in text {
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

package final class InputBridge {
    package typealias Cancel = () -> Void
    package typealias Schedule = (Int, @escaping () -> Void) -> Cancel
    package enum Key {
        case text(String), backspace, clear, submit, escape, up, down, shortcut(repeating: Bool)
    }

    package var mode: ShortcutMode = .coexist
    package var apply: ((String?) -> Bool)?
    package var suggest: ((String, String, @escaping (String) -> Void) -> Cancel)?
    package var search: ((LibraryQuery, String, @escaping ([LibraryPrompt]) -> Void) -> Cancel)?
    package var replacePrefix: ((LibraryPrompt, Int) -> Bool)?
    package var feedback: ((LibraryPrompt, FeedbackEvent, String, String?) -> Void)?
    package var libraryVisible: (() -> Bool)?
    package var currentTarget: (() -> ActiveTarget?)?
    var suggestionChanged: (() -> Void)?
    package private(set) var suffix: String?
    private var library: LibraryList?
    package var selectedLibraryPrompt: LibraryPrompt? { library?.selected }
    private var startsAtBoundary = true
    private var adoptedDraft: (prompt: LibraryPrompt, text: String)?
    package var prefix: String { buffer.recentText() }
    var isListening: Bool { tap != nil }

    private let schedule: Schedule
    private var buffer = RecentInput()
    private var trackedTarget: ActiveTarget?
    private var debounce: Cancel?
    private var request: Cancel?
    private var revision = 0
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?

    package init(schedule: @escaping Schedule) { self.schedule = schedule }

    convenience init() {
        self.init { milliseconds, action in
            let timer = Timer(timeInterval: Double(milliseconds) / 1000, repeats: false) { _ in action() }
            RunLoop.main.add(timer, forMode: .common)
            return { timer.invalidate() }
        }
    }

    func startIfPermitted() {
        guard tap == nil, AXIsProcessTrusted(), CGPreflightListenEventAccess() else { return }
        let events: [CGEventType] = [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]
        let mask = events.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
        guard let port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                                           options: .defaultTap, eventsOfInterest: mask, callback: {
            _, type, event, info in
            guard let info else { return Unmanaged.passUnretained(event) }
            let bridge = Unmanaged<InputBridge>.fromOpaque(info).takeUnretainedValue()
            // Core Graphics keeps the incoming event alive through the callback.
            return bridge.handle(type, event: event).map { Unmanaged.passUnretained($0) }
        }, userInfo: Unmanaged.passUnretained(self).toOpaque()) else { return }
        tap = port
        source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0)
        if let source { CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes) }
        CGEvent.tapEnable(tap: port, enable: true)
    }

    deinit {
        debounce?()
        request?()
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        if let tap { CFMachPortInvalidate(tap) }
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
        invalidateSuggestion()
        setLibrary(nil)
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
            guard draft.text.utf16.count + text.utf16.count <= 65_536 else { adoptedDraft = nil; return }
            draft.text += text
        case .backspace:
            guard !draft.text.isEmpty else { adoptedDraft = nil; return }
            draft.text.removeLast()
        default:
            return
        }
        adoptedDraft = draft
    }

    private func acceptLibrary(repeating: Bool, repo: String) -> Bool {
        guard !repeating, let list = library, libraryVisible?() ?? true, let selected = list.selected,
              LibraryQuery(prefix, startsAtBoundary: startsAtBoundary && !buffer.wrapped) == list.query,
              replacePrefix?(selected, list.query.backspaces) == true else { return false }
        for _ in 0..<list.query.backspaces { buffer.backspace() }
        if let lastLine = selected.text.split(separator: "\n", omittingEmptySubsequences: false).last {
            if selected.text.contains("\n") { buffer.reset(); startsAtBoundary = true }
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
                feedback?(draft.prompt, .edited, repo, draft.text)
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
            let canApply = !repeating && (offered != nil || prefix.isEmpty)
            let expected = revision
            let applied = canApply && apply?(offered) == true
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
                return false
            }
        }
        dismissLibrary(repo: repo)
        invalidateSuggestion()
        guard !prefix.trimmingCharacters(in: .whitespaces).isEmpty else { return false }
        let expected = revision
        debounce = schedule(180) { [weak self] in
            guard let self, self.isCurrent(expected) else { return }
            self.debounce = nil
            self.request = self.suggest?(self.prefix, repo) { [weak self] reply in
                guard let self, self.isCurrent(expected) else { return }
                self.request = nil
                guard !reply.trimmingCharacters(in: .whitespaces).isEmpty,
                      reply.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil else { return }
                self.setSuffix(reply)
            }
        }
        return false
    }

    package func handle(_ type: CGEventType, event: CGEvent) -> CGEvent? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            reset()
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return event
        }
        guard type == .keyDown else {
            clear(startsAtBoundary: false)
            return event
        }
        if event.getIntegerValueField(.eventSourceUserData) == TextInjector.eventTag {
            return event
        }
        let target = currentTarget?()
        updateTarget(target)
        guard let target, target.acceptsPaste, !target.secureInput else { return event }
        let key = key(for: event)
        if case .text(let text) = key, prefix.isEmpty, text.first == "/" || text.first == "$",
           let position = target.textBeforeCursor(utf16Length: 1) {
            startsAtBoundary = !position.selecting && (position.text.isEmpty || position.text == " ")
        }
        let handled = receive(key, repo: target.repo, secure: target.secureInput)
        return handled ? nil : event
    }

    private func key(for event: CGEvent) -> Key {
        let flags = event.flags.intersection([.maskAlternate, .maskControl, .maskShift, .maskCommand, .maskSecondaryFn])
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
            event.keyboardGetUnicodeString(maxStringLength: characters.count, actualStringLength: &length,
                                           unicodeString: &characters)
            guard length > 0, length <= characters.count else { return .clear }
            let text = String(decoding: characters.prefix(length), as: UTF16.self)
            return text.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil ? .text(text) : .clear
        }
    }
}
