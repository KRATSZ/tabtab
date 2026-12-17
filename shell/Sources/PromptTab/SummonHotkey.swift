import Carbon
import Foundation

/// Carbon delivers Option-Tab even when an input method owns text composition.
final class SummonHotkey {
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?

    typealias RegisterKey = (UInt32, UInt32, EventHotKeyID, UnsafeMutablePointer<EventHotKeyRef?>) -> OSStatus
    private let registerKey: RegisterKey

    init(registerKey: @escaping RegisterKey = { code, modifiers, identifier, reference in
        RegisterEventHotKey(code, modifiers, identifier, GetApplicationEventTarget(), 0, reference)
    }) {
        self.registerKey = registerKey
    }

    /// Called on the main queue when the user presses the shortcut.
    var action: (() -> Void)?

    var isRegistered: Bool { hotKey != nil }

    func register(keyCode: UInt32 = UInt32(kVK_Tab), modifiers: UInt32 = UInt32(optionKey)) -> Bool {
        guard !isRegistered else { return true }
        var eventType = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let installed = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, userData in
                guard let userData else { return noErr }
                let hotkey = Unmanaged<SummonHotkey>.fromOpaque(userData).takeUnretainedValue()
                DispatchQueue.main.async { hotkey.action?() }
                return noErr
            },
            1, &eventType, Unmanaged.passUnretained(self).toOpaque(), &handler)
        guard installed == noErr else {
            handler = nil
            return false
        }
        let identifier = EventHotKeyID(signature: OSType(0x5054_4142), id: 1)
        let registered = registerKey(keyCode, modifiers, identifier, &hotKey)
        guard registered == noErr else {
            hotKey = nil
            if let handler { RemoveEventHandler(handler) }
            handler = nil
            return false
        }
        return true
    }

    func unregister() {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        hotKey = nil
        if let handler { RemoveEventHandler(handler) }
        handler = nil
    }

    deinit { unregister() }
}
