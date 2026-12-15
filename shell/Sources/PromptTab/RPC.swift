import Darwin
import Foundation

package struct Brief: Codable, Equatable {
    package struct Verification: Codable, Equatable {
        package let type: String
        package let question: String
        package let options: [String]
    }

    let statusLine: String
    let nextPrompts: [String]
    let compactBrief: String
    /// Unix milliseconds from the engine. Nil for older engines, which simply hides the freshness label.
    let updatedAt: Double?
    /// Session the brief was computed for, so a late reply can never paint another session's HUD.
    let sessionKey: String?
    package let recapNote: String?
    package let chain: [ChainStep]?
    package let verificationMode: String?
    package let verification: Verification?

    package init(
        statusLine: String, nextPrompts: [String], compactBrief: String,
        updatedAt: Double? = nil, sessionKey: String? = nil, recapNote: String? = nil, chain: [ChainStep]? = nil,
        verificationMode: String? = "normal", verification: Verification? = nil
    ) {
        self.statusLine = statusLine
        self.nextPrompts = nextPrompts
        self.compactBrief = compactBrief
        self.updatedAt = updatedAt
        self.sessionKey = sessionKey
        self.recapNote = Self.normalizedRecap(recapNote)
        self.chain = ChainStep.usable(chain)
        self.verificationMode = verificationMode
        self.verification = verification
    }

    private enum CodingKeys: String, CodingKey {
        case statusLine, nextPrompts, compactBrief, updatedAt, sessionKey, recapNote, chain, verificationMode, verification
    }

    // The decoder uses `.convertFromSnakeCase`; an unexpected freshness value must not
    // discard an otherwise usable brief, so both numbers and numeric strings are accepted.
    package init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        statusLine = try fields.decode(String.self, forKey: .statusLine)
        nextPrompts = try fields.decode([String].self, forKey: .nextPrompts)
        compactBrief = try fields.decode(String.self, forKey: .compactBrief)
        sessionKey = try fields.decodeIfPresent(String.self, forKey: .sessionKey)
        recapNote = Self.normalizedRecap(try? fields.decode(String.self, forKey: .recapNote))
        let elements = try? fields.decode([ChainStep.WireElement].self, forKey: .chain)
        chain = ChainStep.usable(elements?.compactMap(\.step))
        let choice = try? fields.decode(Verification.self, forKey: .verification)
        if (try? fields.decode(String.self, forKey: .verificationMode)) == "unsure",
            let choice, choice.type == "verification", (2...3).contains(choice.options.count),
            !choice.question.isEmpty, choice.options.allSatisfy({ !$0.isEmpty }) {
            verificationMode = "unsure"
            verification = choice
        } else {
            verificationMode = "normal"
            verification = nil
        }
        if let value = try? fields.decodeIfPresent(Double.self, forKey: .updatedAt) {
            updatedAt = value
        } else if let text = try? fields.decodeIfPresent(String.self, forKey: .updatedAt) {
            updatedAt = Double(text)
        } else {
            updatedAt = nil
        }
    }

    private static func normalizedRecap(_ note: String?) -> String? {
        guard let note, !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return note
    }

    func withChain(_ chain: [ChainStep]) -> Brief {
        return Brief(statusLine: statusLine, nextPrompts: nextPrompts, compactBrief: compactBrief,
                     updatedAt: updatedAt, sessionKey: sessionKey, recapNote: recapNote, chain: chain,
                     verificationMode: verificationMode, verification: verification)
    }

    func withPrompts(_ prompts: [String]) -> Brief {
        Brief(statusLine: statusLine, nextPrompts: prompts, compactBrief: compactBrief,
              updatedAt: updatedAt, sessionKey: sessionKey, recapNote: recapNote, chain: chain,
              verificationMode: verificationMode, verification: verification)
    }

    func resolvingVerification() -> Brief {
        Brief(statusLine: statusLine, nextPrompts: [], compactBrief: compactBrief,
              updatedAt: updatedAt, sessionKey: sessionKey, recapNote: recapNote, chain: chain)
    }
}

package struct ContextResult: Codable {
    let state: String
    package let brief: Brief?
}

protocol EngineCloudStatus {
    var cloudEnabled: Bool? { get }
    var configurationIssue: String? { get }
}

struct WatchResult: Codable, EngineCloudStatus {
    let watching: Bool
    let cloudEnabled: Bool?
    let configurationIssue: String?
}

struct HealthResult: Codable, EngineCloudStatus {
    let ok: Bool
    let cloudEnabled: Bool?
    let configurationIssue: String?
}
struct CompletionResult: Decodable { let suffix: String }
struct LibraryResult: Decodable { let entries: [LibraryPrompt] }
private struct FeedbackResult: Decodable { let recorded: Bool }

package struct MainlineResult: Decodable {
    package enum Source: String, Decodable { case files, history, manual }
    package let repoPath: String
    package let steps: [String]
    package let map: ProjectMap?
    package let source: Source
}

package struct MainlineSaveResult: Decodable {
    package let ok: Bool
    package let steps: [String]
}

package struct RPCRequest: Encodable {
    package struct Params: Encodable {
        let repoPath: String
        let prefix: String?
        let query: String?
        let trigger: String?
        let source: String?
        let id: String?
        let event: FeedbackEvent?
        let text: String?
        let eventId: String?
        let adoptionId: String?
        let editedTimes: Int?
        let verificationAnswer: String?
        let supportsVerification: Bool?
        /// Stable fingerprint of the frontmost app plus its current session.
        let sessionKey: String?
        /// Human readable session title, when the host app exposes one.
        let sessionTitle: String?
        /// Bundle identifier of the frontmost app, such as `com.openai.codex`.
        let appBundle: String?
        /// Tail of the focused text region, a fallback for sessions that are not on disk yet.
        let viewportText: String?
        /// Text currently in the validated composer.
        let draftText: String?
        /// Forces `context.refresh` to recompute instead of returning the cached brief.
        let force: Bool?
        let map: ProjectMap?
        let steps: [String]?

        package init(
            repoPath: String, prefix: String? = nil, query: String? = nil, trigger: String? = nil,
            source: String? = nil, id: String? = nil, event: FeedbackEvent? = nil, text: String? = nil,
            eventId: String? = nil, sessionKey: String? = nil, sessionTitle: String? = nil,
            appBundle: String? = nil, viewportText: String? = nil, draftText: String? = nil, force: Bool? = nil,
            steps: [String]? = nil, map: ProjectMap? = nil, adoptionId: String? = nil, editedTimes: Int? = nil,
            verificationAnswer: String? = nil, supportsVerification: Bool? = nil
        ) {
            self.repoPath = repoPath
            self.prefix = prefix
            self.query = query
            self.trigger = trigger
            self.source = source
            self.id = id
            self.event = event
            self.text = text
            self.eventId = eventId
            self.adoptionId = adoptionId
            self.editedTimes = editedTimes
            self.verificationAnswer = verificationAnswer
            self.supportsVerification = supportsVerification
            self.sessionKey = sessionKey
            self.sessionTitle = sessionTitle
            self.appBundle = appBundle
            self.viewportText = viewportText
            self.draftText = draftText.map(DesktopDraft.boundedText)
            self.force = force
            self.map = map
            self.steps = steps
        }
    }
    let jsonrpc = "2.0"
    let id: Int
    let method: String
    let params: Params?

    package init(id: Int, method: String, params: Params?) {
        self.id = id
        self.method = method
        self.params = params
    }
}

extension RPCRequest.Params {
    /// The same call with `force: true`, so `context.refresh` cannot return the cached brief.
    package func forced() -> Self {
        .init(
            repoPath: repoPath, prefix: prefix, query: query, trigger: trigger, source: source, id: id,
            event: event, text: text, eventId: eventId, sessionKey: sessionKey, sessionTitle: sessionTitle,
            appBundle: appBundle, viewportText: viewportText, draftText: draftText, force: true, steps: steps, map: map,
            adoptionId: adoptionId, editedTimes: editedTimes, verificationAnswer: verificationAnswer,
            supportsVerification: supportsVerification)
    }
}

package struct RPCFault: Decodable, Error, Equatable, LocalizedError {
    let code: Int
    let message: String
    package var errorDescription: String? { message }

    package init(code: Int, message: String) {
        self.code = code
        self.message = message
    }
}

enum RPCProblem: Error, LocalizedError, Equatable {
    case malformed, starting, unavailable, pathTooLong, unsafeSocket, insecureSocketMode, bunNotFound, engineNotFound
    var errorDescription: String? {
        switch self {
        case .malformed: return "Invalid engine response"
        case .starting: return "Engine starting…"
        case .unavailable: return "Engine unavailable. Check configuration or restart Prompt Tab."
        case .pathTooLong: return "Engine socket path exceeds the macOS limit"
        case .unsafeSocket, .insecureSocketMode: return "Engine socket permissions or owner are invalid"
        case .bunNotFound: return "Bun not found. Install Bun or set bunPath in Prompt Tab config."
        case .engineNotFound: return "Engine script not found. Check engineEntry in Prompt Tab config."
        }
    }
}

package enum RPCCodec {
    package static func encode(_ request: RPCRequest) throws -> Data {
        var data = try JSONEncoder().encode(request)
        data.append(10)
        return data
    }

    private struct Response<T: Decodable>: Decodable {
        let jsonrpc: String
        let id: Int
        let result: T?
        let error: RPCFault?
    }

    package static func decode<T: Decodable>(_ type: T.Type, data: Data, id: Int) throws -> T {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let response = try decoder.decode(Response<T>.self, from: data)
        guard response.id == id, response.jsonrpc == "2.0" else { throw RPCProblem.malformed }
        if let error = response.error, response.result == nil { throw error }
        guard let result = response.result, response.error == nil else { throw RPCProblem.malformed }
        return result
    }
}

package struct RPCFramer {
    package static let maxLine = 64 * 1024
    private var buffer = Data()
    private let limit: Int

    package init(limit: Int = Self.maxLine) { self.limit = limit }

    package mutating func append(_ data: Data) { buffer.append(data) }

    package mutating func next() throws -> Data? {
        guard let newline = buffer.firstIndex(of: 10) else {
            if buffer.count > limit { throw RPCProblem.malformed }
            return nil
        }
        guard buffer.distance(from: buffer.startIndex, to: newline) <= limit else { throw RPCProblem.malformed }
        let line = Data(buffer[..<newline])
        buffer.removeSubrange(...newline)
        return line
    }
}

final class UnixConnection {
    private let path: String
    private let receiveTimeout: Int
    // The exchange queue owns the descriptor. Cancellation only shuts it down to wake the exchange.
    private let lock = NSLock()
    private var descriptor: Int32 = -1
    private var cancelled = false
    private var framer: RPCFramer
    private let responseLimit: Int

    init(path: String, receiveTimeout: Int = 1, responseLimit: Int = RPCFramer.maxLine) {
        self.path = path
        self.receiveTimeout = receiveTimeout
        self.responseLimit = responseLimit
        framer = RPCFramer(limit: responseLimit)
    }
    deinit { disconnect() }

    func cancel() {
        lock.lock()
        defer { lock.unlock() }
        cancelled = true
        if descriptor >= 0 { _ = Darwin.shutdown(descriptor, SHUT_RDWR) }
    }

    func disconnect() {
        lock.lock()
        if descriptor >= 0 { Darwin.close(descriptor) }
        descriptor = -1
        lock.unlock()
        framer = RPCFramer(limit: responseLimit)
    }

    private static func openSocket(at path: String, nonblocking: Bool, requireSecureMode: Bool = true) throws -> Int32 {
        var address = sockaddr_un()
        let bytes = Array(path.utf8CString)
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { throw RPCProblem.pathTooLong }
        var attributes = stat()
        guard lstat(path, &attributes) == 0 else { throw RPCProblem.unavailable }
        guard attributes.st_uid == geteuid(), attributes.st_mode & S_IFMT == S_IFSOCK else {
            throw RPCProblem.unsafeSocket
        }
        if requireSecureMode, attributes.st_mode & 0o777 != 0o600 { throw RPCProblem.insecureSocketMode }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw RPCProblem.unavailable }

        guard fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 else {
            Darwin.close(fd)
            throw RPCProblem.unavailable
        }
        if nonblocking, fcntl(fd, F_SETFL, O_NONBLOCK) == -1 {
            Darwin.close(fd)
            throw RPCProblem.unavailable
        }

        address.sun_family = sa_family_t(AF_UNIX)
        let length = MemoryLayout<sockaddr_un>.offset(of: \.sun_path)! + bytes.count
        address.sun_len = UInt8(length)
        withUnsafeMutableBytes(of: &address.sun_path) { destination in
            for (index, byte) in bytes.enumerated() { destination[index] = UInt8(bitPattern: byte) }
        }
        let result = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(fd, $0, socklen_t(length))
            }
        }
        guard result == 0 else {
            let error = POSIXErrorCode(rawValue: errno) ?? .EIO
            Darwin.close(fd)
            throw POSIXError(error)
        }
        return fd
    }

    static func removeStaleSocket(at path: String) {
        var original = stat()
        guard lstat(path, &original) == 0 else { return }
        do {
            Darwin.close(try openSocket(at: path, nonblocking: true, requireSecureMode: false))
        } catch let error as POSIXError where error.code == .ECONNREFUSED {
            // Another instance or an independent engine may have replaced the socket.
            var current = stat()
            if lstat(path, &current) == 0, current.st_dev == original.st_dev, current.st_ino == original.st_ino {
                _ = unlink(path)
            }
        } catch {}
    }

    private func connect() throws {
        let fd: Int32
        do {
            fd = try Self.openSocket(at: path, nonblocking: false)
        } catch is POSIXError {
            throw RPCProblem.unavailable
        }
        var noSignal: Int32 = 1
        var timeout = timeval(tv_sec: receiveTimeout, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout.size(ofValue: noSignal)))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
        lock.lock()
        defer { lock.unlock() }
        guard !cancelled else {
            Darwin.close(fd)
            throw RPCProblem.unavailable
        }
        descriptor = fd
    }

    func exchange(_ request: Data) throws -> Data {
        if descriptor < 0 { try connect() }
        try request.withUnsafeBytes { buffer in
            guard let base = buffer.baseAddress else { throw RPCProblem.malformed }
            var offset = 0
            while offset < buffer.count {
                let count = Darwin.send(descriptor, base.advanced(by: offset), buffer.count - offset, 0)
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { throw RPCProblem.unavailable }
                offset += count
            }
        }
        let deadline = DispatchTime.now() + .seconds(receiveTimeout)
        var bytes = [UInt8](repeating: 0, count: 4096)
        while true {
            if let line = try framer.next() { return line }
            let now = DispatchTime.now()
            guard now < deadline else { throw RPCProblem.unavailable }
            let remaining = deadline.uptimeNanoseconds - now.uptimeNanoseconds
            var readiness = pollfd(fd: descriptor, events: Int16(POLLIN), revents: 0)
            let polled = Darwin.poll(&readiness, 1, Int32((remaining + 999_999) / 1_000_000))
            if polled < 0 && errno == EINTR { continue }
            guard polled > 0 else { throw RPCProblem.unavailable }
            let count = bytes.withUnsafeMutableBytes {
                Darwin.recv(descriptor, $0.baseAddress, $0.count, MSG_DONTWAIT)
            }
            if count < 0 && (errno == EINTR || errno == EAGAIN) { continue }
            guard count > 0 else { throw RPCProblem.unavailable }
            framer.append(Data(bytes.prefix(count)))
        }
    }
}

// RPC state belongs to queue. Process state belongs to supervision. Socket cancellation uses its own lock.
final class EngineClient: @unchecked Sendable {
    private let queue = DispatchQueue(label: "PromptTab.engine")
    // Process supervision never waits for the RPC queue, which may be blocked in a socket exchange.
    private let supervision = DispatchQueue(label: "PromptTab.engine.supervision")
    private let config: ShellConfig
    private let connection: UnixConnection
    private var child: Process?
    private var identifier = 0
    private var parentPipe: FileHandle?
    private var restart: DispatchWorkItem?
    private var launchedAt = DispatchTime.now()
    private var restartDelay = 0.25
    private var stopped = false
    private var launchedChild = false
    private let socketPath: String
    private let environment: [String: String]

    init(
        config: ShellConfig, support: URL = ShellConfig.support,
        environment: [String: String] = ProcessInfo.processInfo.environment, managed: Bool = false
    ) {
        self.config = config
        socketPath = support.appendingPathComponent(managed ? "app.sock" : "engine.sock").path
        var childEnvironment = environment
        if managed { childEnvironment["PROMPT_TAB_APP_SOCKET"] = "1" }
        self.environment = childEnvironment
        connection = UnixConnection(path: socketPath)
    }

    func stop() {
        let shutdown: (child: Process?, pipe: FileHandle?, launchedChild: Bool)? = supervision.sync {
            guard !stopped else { return nil }
            stopped = true
            restart?.cancel()
            restart = nil
            connection.cancel()
            let pipe = parentPipe
            parentPipe = nil
            return (child, pipe, launchedChild)
        }
        guard let shutdown else { return }
        if let child = shutdown.child, child.isRunning { child.terminate() }
        try? shutdown.pipe?.close()
        if let child = shutdown.child {
            waitForExit(child, until: .now() + .milliseconds(900))
            if child.isRunning {
                _ = kill(child.processIdentifier, SIGKILL)
                waitForExit(child, until: .now() + .milliseconds(350))
            }
        }
        if shutdown.launchedChild { UnixConnection.removeStaleSocket(at: socketPath) }
    }

    private func waitForExit(_ process: Process, until deadline: DispatchTime) {
        while process.isRunning, DispatchTime.now() < deadline {
            Thread.sleep(forTimeInterval: 0.01)
        }
    }

    func request<T: Decodable>(
        _ method: String, repo: String? = nil, as type: T.Type,
        completion: @escaping @MainActor (Result<T, Error>) -> Void
    ) {
        request(method, params: repo.map { .init(repoPath: $0) }, as: type, completion: completion)
    }

    func request<T: Decodable>(
        _ method: String, params: RPCRequest.Params?, as type: T.Type,
        completion: @escaping @MainActor (Result<T, Error>) -> Void
    ) {
        queue.async {
            let result = Result { try self.send(method, params: params, as: T.self) }
            DispatchQueue.main.async { completion(result) }
        }
    }

    /// Fire-and-forget calls such as `context.refresh` and `context.unwatch`.
    /// An engine that does not implement the method reports "Method not found", which is ignored here.
    func notify(_ method: String, params: RPCRequest.Params?, completion: (@MainActor (Error?) -> Void)? = nil) {
        queue.async {
            var failure: Error?
            do { _ = try self.send(method, params: params, as: IgnoredResult.self) } catch { failure = error }
            guard let completion else { return }
            DispatchQueue.main.async { completion(failure) }
        }
    }

    private struct IgnoredResult: Decodable {
        init(from decoder: Decoder) throws {}
    }

    func suggest(
        prefix: String, repo: String, sessionKey: String? = nil,
        completion: @escaping @MainActor (String) -> Void
    ) -> () -> Void {
        let request = RPCRequest(
            id: 1, method: "complete.suggest",
            params: .init(repoPath: repo, prefix: prefix, sessionKey: sessionKey))
        let socket = UnixConnection(path: socketPath, receiveTimeout: 2)
        return requestOnce(request, socket: socket, as: CompletionResult.self) { completion($0?.suffix ?? "") }
    }

    func search(_ query: LibraryQuery, repo: String, completion: @escaping @MainActor ([LibraryPrompt]) -> Void) -> ()
        -> Void
    {
        let request = RPCRequest(
            id: 1, method: "library.search",
            params: .init(repoPath: repo, query: query.query, trigger: query.trigger))
        // Eight templates can each contain up to 64 KiB before JSON escaping.
        let socket = UnixConnection(path: socketPath, responseLimit: 4 * 1024 * 1024)
        return requestOnce(request, socket: socket, as: LibraryResult.self) { completion($0?.entries ?? []) }
    }

    private func requestOnce<T: Decodable>(
        _ request: RPCRequest, socket: UnixConnection, as _: T.Type,
        completion: @escaping @MainActor (T?) -> Void
    ) -> () -> Void {
        DispatchQueue.global(qos: .userInitiated).async {
            defer { socket.disconnect() }
            let result = try? RPCCodec.decode(T.self, data: socket.exchange(RPCCodec.encode(request)), id: request.id)
            DispatchQueue.main.async { completion(result) }
        }
        return { socket.cancel() }
    }

    func record(_ prompt: LibraryPrompt, event: FeedbackEvent, repo: String, text: String?) {
        let params = RPCRequest.Params(
            repoPath: repo, source: prompt.source, id: prompt.id,
            event: event, text: event == .adopted ? text : nil, eventId: UUID().uuidString)
        queue.async {
            _ = try? self.send("feedback.record", params: params, as: FeedbackResult.self)
        }
    }

    func recordSuggestion(_ feedback: SuggestionFeedback.Observation, repo: String) {
        let params = RPCRequest.Params(repoPath: repo, event: feedback.event, text: feedback.text,
            eventId: feedback.eventID ?? UUID().uuidString, adoptionId: feedback.adoptionID,
            editedTimes: feedback.editedTimes)
        queue.async {
            _ = try? self.send("feedback.suggestion", params: params, as: FeedbackResult.self)
        }
    }

    private func send<T: Decodable>(_ method: String, params: RPCRequest.Params?, as type: T.Type) throws -> T {
        guard !supervision.sync(execute: { stopped }) else { throw RPCProblem.unavailable }
        identifier += 1
        let request = try RPCCodec.encode(RPCRequest(id: identifier, method: method, params: params))
        do {
            return try RPCCodec.decode(type, data: connection.exchange(request), id: identifier)
        } catch let error as RPCFault {
            throw error
        } catch let problem as RPCProblem where problem == .unavailable || problem == .insecureSocketMode {
            connection.disconnect()
            try supervision.sync { try launchIfNeeded() }
            // The next UI poll will connect once startup finishes.
            do {
                return try RPCCodec.decode(type, data: connection.exchange(request), id: identifier)
            } catch {
                connection.disconnect()
                if error as? RPCProblem == .unavailable, supervision.sync(execute: {
                    !stopped && child?.isRunning == true && DispatchTime.now() < launchedAt + 2
                }) {
                    throw RPCProblem.starting
                }
                throw error
            }
        } catch {
            connection.disconnect()
            throw error
        }
    }

    private func scheduleRestart() {
        guard !stopped, restart == nil else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self, !self.stopped else { return }
            self.restart = nil
            // An independently started engine may now own the socket.
            self.queue.async { [weak self] in
                _ = try? self?.send("health", params: nil, as: HealthResult.self)
            }
        }
        restart = work
        supervision.asyncAfter(deadline: .now() + restartDelay, execute: work)
        restartDelay = min(8, restartDelay * 2)
    }

    private func childExited(_ process: Process) {
        guard child === process else { return }
        try? parentPipe?.close()
        parentPipe = nil
        child = nil
        queue.async { [connection] in connection.disconnect() }
        if DispatchTime.now() >= launchedAt + 10 { restartDelay = 0.25 }
        scheduleRestart()
    }

    private func launchIfNeeded() throws {
        guard !stopped else { throw RPCProblem.unavailable }
        guard child == nil, restart == nil else { return }
        let process = try engineProcess()
        let pipe = Pipe()
        process.environment = environment
        process.standardInput = pipe
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { [weak self] process in
            self?.supervision.async { [weak self] in self?.childExited(process) }
        }
        do {
            try process.run()
        } catch {
            scheduleRestart()
            throw RPCProblem.unavailable
        }
        parentPipe = pipe.fileHandleForWriting
        launchedAt = .now()
        child = process
        launchedChild = true
    }

    private func engineProcess() throws -> Process {
        let packagedEngine = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/PromptTabEngine")
        let entryOverride = config.engineEntry ?? environment["PROMPT_TAB_ENGINE"]
        let bunOverride = config.bunPath ?? environment["PROMPT_TAB_BUN"]
        let process = Process()
        // The packaged engine can start even when the app is stored inside a TCC-protected folder.
        if entryOverride == nil, bunOverride == nil, FileManager.default.isExecutableFile(atPath: packagedEngine.path) {
            process.executableURL = packagedEngine
            process.arguments = ["--parent-stdin"]
            process.currentDirectoryURL = URL(fileURLWithPath: "/", isDirectory: true)
            return process
        }

        let cwd = FileManager.default.currentDirectoryPath
        // A bunPath override can still run the bundled TypeScript entry.
        let resources = Bundle.main.resourceURL
        let entry =
            entryOverride
            ?? [
                resources?.appendingPathComponent("engine/src/index.ts").path,
                cwd + "/engine/src/index.ts", cwd + "/../engine/src/index.ts",
            ].compactMap { $0 }.first(where: FileManager.default.isReadableFile(atPath:))
        let search = (environment["PATH"] ?? "").split(separator: ":").map { String($0) + "/bun" }
        let bun =
            bunOverride
            ?? (search + [
                NSHomeDirectory() + "/.bun/bin/bun", "/opt/homebrew/bin/bun", "/usr/local/bin/bun",
            ]).first(where: FileManager.default.isExecutableFile(atPath:))
        func expand(_ path: String) -> URL { URL(fileURLWithPath: NSString(string: path).expandingTildeInPath) }
        guard let bun, FileManager.default.isExecutableFile(atPath: expand(bun).path) else {
            throw RPCProblem.bunNotFound
        }
        guard let entry, FileManager.default.isReadableFile(atPath: expand(entry).path) else {
            throw RPCProblem.engineNotFound
        }
        let script = expand(entry)
        process.executableURL = expand(bun)
        process.arguments = ["--no-env-file", script.path, "--parent-stdin"]
        process.currentDirectoryURL = script.deletingLastPathComponent().deletingLastPathComponent()
        return process
    }
}

/// Decode optional suggestion metadata while keeping the legacy Brief decoder and RPC shape.
package struct SuggestionContextResult: Decodable {
    package struct Published: Decodable {
        package let brief: Brief
        package let applyMode: SuggestionApplyMode
        package let draftId: String?

        private enum CodingKeys: String, CodingKey { case applyMode, draftId }

        package init(from decoder: Decoder) throws {
            brief = try Brief(from: decoder)
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            applyMode = (try? fields.decode(SuggestionApplyMode.self, forKey: .applyMode)) ?? .append
            draftId = try? fields.decode(String.self, forKey: .draftId)
        }
    }

    package let state: String
    package let brief: Published?
}

package enum PhraseRequest {
    case list
    case save(id: String?, name: String, text: String)
    case delete(id: String)
    case suggestions(repo: String)
    case accept(repo: String, candidateId: String, name: String?)
    case dismiss(repo: String, candidateId: String)

    private struct Parameters: Encodable {
        var id: String? = nil
        var name: String? = nil
        var text: String? = nil
        var repoPath: String? = nil
        var candidateId: String? = nil
    }

    private struct Envelope: Encodable {
        let jsonrpc = "2.0"
        let id: Int
        let method: String
        let params: Parameters?
    }

    package func encode(id: Int) throws -> Data {
        let envelope: Envelope
        switch self {
        case .list:
            envelope = .init(id: id, method: "phrases.list", params: nil)
        case .save(let phraseID, let name, let text):
            envelope = .init(id: id, method: "phrases.save", params: .init(id: phraseID, name: name, text: text))
        case .delete(let phraseID):
            envelope = .init(id: id, method: "phrases.delete", params: .init(id: phraseID))
        case .suggestions(let repo):
            envelope = .init(id: id, method: "phrases.suggestions", params: .init(repoPath: repo))
        case .accept(let repo, let candidateID, let name):
            envelope = .init(id: id, method: "phrases.accept", params: .init(name: name, repoPath: repo, candidateId: candidateID))
        case .dismiss(let repo, let candidateID):
            envelope = .init(id: id, method: "phrases.dismiss", params: .init(repoPath: repo, candidateId: candidateID))
        }
        var data = try JSONEncoder().encode(envelope)
        data.append(10)
        return data
    }
}

package struct PhraseRPCResult: Decodable {
    package let entries: [PhraseEntry]?
    package let candidates: [PhraseCandidate]?
    package let entry: PhraseEntry?
    package let ok: Bool?
}

extension EngineClient {
    func requestPhrases(_ request: PhraseRequest, completion: @escaping @MainActor (Result<PhraseRPCResult, Error>) -> Void) {
        queue.async {
            let result = Result {
                // Use the existing supervision path, then allow a larger reply for the full library.
                _ = try self.send("health", params: nil, as: HealthResult.self)
                let socket = UnixConnection(path: self.socketPath, receiveTimeout: 2, responseLimit: 4 * 1024 * 1024)
                defer { socket.disconnect() }
                return try RPCCodec.decode(PhraseRPCResult.self, data: socket.exchange(request.encode(id: 1)), id: 1)
            }
            DispatchQueue.main.async { completion(result) }
        }
    }
}

extension EngineClient {
    // Advice can take much longer than a keystroke. Never hold the suggestion queue while waiting for it.
    func consult<T: Decodable>(_ request: AdvisorRequest, completion: @escaping @MainActor (T?) -> Void) -> () -> Void {
        let socket = UnixConnection(path: socketPath, receiveTimeout: request.method == "card.read" ? 10 : 38, responseLimit: 512 * 1024)
        requestHealthThenConsult(request, socket: socket, retries: 3, completion: completion)
        return { socket.cancel() }
    }

    private func requestHealthThenConsult<T: Decodable>(_ payload: AdvisorRequest, socket: UnixConnection, retries: Int,
                                          completion: @escaping @MainActor (T?) -> Void) {
        request("health", as: HealthResult.self) { result in
            if case .failure(RPCProblem.starting) = result, retries > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                    self.requestHealthThenConsult(payload, socket: socket, retries: retries - 1, completion: completion)
                }
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                defer { socket.disconnect() }
                let report = try? RPCCodec.decode(T.self, data: socket.exchange(JSONEncoder().encode(payload) + Data([10])), id: 1)
                DispatchQueue.main.async { completion(report) }
            }
        }
    }
}
