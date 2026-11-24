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
    }
}

package final class InputBridge {
    package typealias Cancel = () -> Void
    package typealias Schedule = (Int, @escaping () -> Void) -> Cancel
    package enum Key {
        case text(String), backspace, clear, shortcut(repeating: Bool)
    }

    package var mode: ShortcutMode = .coexist
    package var apply: ((String?) -> Bool)?
    package var suggest: ((String, String, @escaping (String) -> Void) -> Cancel)?
    package var currentTarget: (() -> ActiveTarget?)?
    var suggestionChanged: (() -> Void)?
    package private(set) var suffix: String?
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
            return Unmanaged<InputBridge>.fromOpaque(info).takeUnretainedValue().handle(type, event: event)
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
        let changed = !hasSameDestination(destination)
        trackedTarget = destination
        if changed { reset() }
    }

    func continuation(for target: ActiveTarget) -> String? {
        hasSameDestination(target) ? suffix : nil
    }

    private func hasSameDestination(_ destination: ActiveTarget?) -> Bool {
        guard let trackedTarget, let destination else { return trackedTarget == nil && destination == nil }
        return trackedTarget.sameDestination(as: destination)
    }

    package func reset() {
        buffer.reset()
        invalidateSuggestion()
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
        case .clear:
            reset()
            return false
        case .shortcut(let repeating):
            let offered = suffix
            let canApply = !repeating && (offered != nil || prefix.isEmpty)
            let expected = revision
            let applied = canApply && apply?(offered) == true
            invalidateSuggestion()
            if applied, revision == expected + 1, let offered { buffer.append(offered) }
            return applied
        case .text(let text):
            buffer.append(text)
        case .backspace:
            buffer.backspace()
        }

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

    package func handle(_ type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            reset()
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return Unmanaged.passUnretained(event)
        }
        guard type == .keyDown else {
            reset()
            return Unmanaged.passUnretained(event)
        }
        let target = currentTarget?()
        updateTarget(target)
        guard let target, target.acceptsPaste, !target.secureInput else { return Unmanaged.passUnretained(event) }
        let handled = receive(key(for: event), repo: target.repo, secure: target.secureInput)
        return handled ? nil : Unmanaged.passUnretained(event)
    }

    private func key(for event: CGEvent) -> Key {
        let flags = event.flags.intersection([.maskAlternate, .maskControl, .maskShift, .maskCommand, .maskSecondaryFn])
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        switch code {
        case 48 where flags == (mode == .coexist ? .maskAlternate : []):
            return .shortcut(repeating: event.getIntegerValueField(.keyboardEventAutorepeat) != 0)
        case 51 where flags.isEmpty:
            return .backspace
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
