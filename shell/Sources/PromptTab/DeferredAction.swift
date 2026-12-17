import Foundation

@MainActor
final class DeferredAction {
    private var work: DispatchWorkItem?

    func schedule(after delay: TimeInterval, _ action: @escaping () -> Void) {
        cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.work = nil
            action()
        }
        self.work = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    func cancel() {
        work?.cancel()
        work = nil
    }

    deinit { work?.cancel() }
}
