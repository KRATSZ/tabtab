import AppKit
import ApplicationServices

enum ShortcutMode: String { case coexist, exclusive }

// P1: define the input-history boundary without capturing keystrokes in P0.
package protocol InputRingBuffer {
    mutating func append(_ text: String)
    func recentText() -> String
    mutating func reset()
}

final class InputBridge {
    var mode: ShortcutMode = .coexist
    var apply: (() -> Bool)?
    var isListening: Bool { tap != nil }
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?

    func startIfPermitted() {
        guard tap == nil, AXIsProcessTrusted(), CGPreflightListenEventAccess() else { return }
        let mask = CGEventMask(1) << CGEventType.keyDown.rawValue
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
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        if let tap { CFMachPortInvalidate(tap) }
    }

    private func handle(_ type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return Unmanaged.passUnretained(event)
        }

        let flags = event.flags.intersection([.maskAlternate, .maskControl, .maskShift, .maskCommand, .maskSecondaryFn])
        guard type == .keyDown, event.getIntegerValueField(.keyboardEventKeycode) == 48,
              flags == (mode == .coexist ? .maskAlternate : []) else {
            return Unmanaged.passUnretained(event)
        }
        // Only the initial press inserts a draft. Repeats remain available to the target.
        guard event.getIntegerValueField(.keyboardEventAutorepeat) == 0 else {
            return Unmanaged.passUnretained(event)
        }
        return apply?() == true ? nil : Unmanaged.passUnretained(event)
    }
}
