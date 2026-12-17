import AppKit
import Darwin
import Foundation

struct HealthResult: Decodable {
    let ok: Bool
    let cloudEnabled: Bool?
    let configurationIssue: String?
}

struct HealthRequest: Encodable {
    let jsonrpc = "2.0"
    let id: Int
    let method = "health"
}

struct RPCFault: Decodable, Error, Equatable, LocalizedError {
    let code: Int
    let message: String
    var errorDescription: String? { message }

    init(code: Int, message: String) {
        self.code = code
        self.message = message
    }
}

enum RPCProblem: Error, LocalizedError, Equatable {
    case malformed, starting, unavailable, pathTooLong, unsafeSocket, insecureSocketMode, bunNotFound, engineNotFound
    var errorDescription: String? { AppText()(messageKey) }

    private var messageKey: String {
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

enum RPCCodec {
    static func encode(_ request: some Encodable) throws -> Data {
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

    static func decode<T: Decodable>(_ type: T.Type, data: Data, id: Int) throws -> T {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let response = try decoder.decode(Response<T>.self, from: data)
        guard response.id == id, response.jsonrpc == "2.0" else { throw RPCProblem.malformed }
        if let error = response.error, response.result == nil { throw error }
        guard let result = response.result, response.error == nil else { throw RPCProblem.malformed }
        return result
    }
}

struct RPCFramer {
    static let maxLine = 64 * 1024
    private var buffer = Data()
    private let limit: Int

    init(limit: Int = Self.maxLine) { self.limit = limit }

    mutating func append(_ data: Data) { buffer.append(data) }

    mutating func next() throws -> Data? {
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

    func health(completion: @escaping @MainActor (Result<HealthResult, Error>) -> Void) {
        queue.async {
            let result = Result { try self.sendHealth() }
            DispatchQueue.main.async { completion(result) }
        }
    }

    private func sendHealth() throws -> HealthResult {
        guard !supervision.sync(execute: { stopped }) else { throw RPCProblem.unavailable }
        identifier += 1
        let request = try RPCCodec.encode(HealthRequest(id: identifier))
        do {
            return try RPCCodec.decode(HealthResult.self, data: connection.exchange(request), id: identifier)
        } catch let error as RPCFault {
            throw error
        } catch let problem as RPCProblem where problem == .unavailable || problem == .insecureSocketMode {
            connection.disconnect()
            try supervision.sync { try launchIfNeeded() }
            // The next UI poll will connect once startup finishes.
            do {
                return try RPCCodec.decode(HealthResult.self, data: connection.exchange(request), id: identifier)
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
                _ = try? self?.sendHealth()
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

/// A note request carries only its unique conversation ID and, on writes, its content.
enum CardRequest: Encodable {
    case card(CardSession, viewportText: String?, force: Bool, threadId: String? = nil)
    case readNote(sessionId: String)
    case writeNote(sessionId: String, content: String)

    var method: String {
        switch self {
        case .card: return "card.read"
        case .readNote: return "note.read"
        case .writeNote: return "note.write"
        }
    }

    var receiveTimeout: Int {
        switch self {
        case .card: return 18
        case .readNote, .writeNote: return 5
        }
    }

    private enum Key: CodingKey {
        case jsonrpc, id, method, params, repoPath, appBundle, threadId, sessionKey, sessionTitle,
             viewportText, force, sessionId, content
    }

    func encode(to encoder: Encoder) throws {
        var envelope = encoder.container(keyedBy: Key.self)
        try envelope.encode("2.0", forKey: .jsonrpc)
        try envelope.encode(1, forKey: .id)
        try envelope.encode(method, forKey: .method)
        var params = envelope.nestedContainer(keyedBy: Key.self, forKey: .params)
        switch self {
        case let .card(session, viewport, force, threadId):
            try params.encode(session.path, forKey: .repoPath)
            try params.encode(session.app, forKey: .appBundle)
            try params.encodeIfPresent(threadId, forKey: .threadId)
            try params.encodeIfPresent(session.key, forKey: .sessionKey)
            try params.encodeIfPresent(session.title, forKey: .sessionTitle)
            try params.encodeIfPresent(viewport.map(Self.boundedViewport), forKey: .viewportText)
            if force { try params.encode(true, forKey: .force) }
        case let .readNote(id):
            try params.encode(id, forKey: .sessionId)
        case let .writeNote(id, text):
            try params.encode(id, forKey: .sessionId)
            try params.encode(text, forKey: .content)
        }
    }

    // The JavaScript side measures length in UTF-16 units. Keep the most recent visible text.
    static func boundedViewport(_ value: String) -> String {
        if value.utf16.count <= 4000 { return value }
        var count = 0
        let tail = value.reversed().prefix { character in
            count += character.utf16.count
            return count <= 4000
        }
        return String(tail.reversed())
    }
}

@MainActor
protocol CardEngine: AnyObject {
    func consult<T: Decodable>(_ request: CardRequest, completion: @escaping @MainActor (T?) -> Void) -> () -> Void
}

extension EngineClient: CardEngine {
    func consult<T: Decodable>(_ request: CardRequest, completion: @escaping @MainActor (T?) -> Void) -> () -> Void {
        let socket = UnixConnection(path: socketPath, receiveTimeout: request.receiveTimeout, responseLimit: 512 * 1024)
        requestHealthThenConsult(request, socket: socket, retries: 3, completion: completion)
        return { socket.cancel() }
    }

    private func requestHealthThenConsult<T: Decodable>(
        _ payload: CardRequest, socket: UnixConnection, retries: Int,
        completion: @escaping @MainActor (T?) -> Void
    ) {
        // During terminateLater AppKit runs a modal loop. Keep startup and writes independent
        // of the UI queue and deliver the acknowledgement in that loop as well.
        queue.async {
            let result = Result { try self.sendHealth() }
            if case .failure(RPCProblem.starting) = result, retries > 0 {
                self.queue.asyncAfter(deadline: .now() + 0.3) {
                    self.requestHealthThenConsult(payload, socket: socket, retries: retries - 1, completion: completion)
                }
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                defer { socket.disconnect() }
                let report = try? RPCCodec.decode(T.self, data: socket.exchange(RPCCodec.encode(payload)), id: 1)
                RunLoop.main.perform(inModes: [.default, .modalPanel, .eventTracking]) {
                    MainActor.assumeIsolated { completion(report) }
                }
            }
        }
    }
}
