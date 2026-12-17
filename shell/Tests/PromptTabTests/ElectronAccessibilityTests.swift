import ApplicationServices
import Foundation
#if !SELF_CHECK
import XCTest
#endif

@testable import PromptTab

final class ElectronAccessibilityTests: XCTestCase {
    func testEnhancedAccessibilityTracksLaunchResetExitAndRestore() {
        var flags: [Int32: Bool] = [:]
        var writes: [String] = []
        var mode = ElectronAccessibility(read: { flags[$0] }, write: { pid, enabled in
            writes.append("\(pid):\(enabled)")
            flags[pid] = enabled
        })
        let codex = TargetPolicy.codex
        mode.ensureEnabled(pid: 10, bundle: codex, available: false)
        mode.ensureEnabled(pid: 11, bundle: "invalid.app", available: true)
        XCTAssertTrue(writes.isEmpty)

        mode.ensureEnabled(pid: 10, bundle: codex, available: true)
        mode.ensureEnabled(pid: 10, bundle: codex, available: true)
        flags[10] = nil
        mode.ensureEnabled(pid: 10, bundle: codex, available: true)
        XCTAssertEqual(writes, ["10:true"])
        mode.ensureEnabled(pid: 10, bundle: codex, available: true, retryIfUnreadable: true)
        flags[10] = false
        mode.ensureEnabled(pid: 10, bundle: codex, available: true)
        mode.processExited(10)
        // A new process can reuse the PID, even if its mock readback still says true.
        mode.ensureEnabled(pid: 10, bundle: codex, available: true)
        mode.ensureEnabled(pid: 12, bundle: codex, available: true)
        mode.processExited(12)
        mode.ensureEnabled(pid: 13, bundle: codex, available: true)
        mode.restore { $0 != 13 }
        mode.restore { _ in true }
        XCTAssertEqual(writes, ["10:true", "10:true", "10:true", "10:true", "12:true", "13:true", "10:false"])
        XCTAssertEqual(flags[10], false)
    }

}
