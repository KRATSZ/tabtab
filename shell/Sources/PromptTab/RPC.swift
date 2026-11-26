import Darwin
import Foundation

package struct Brief: Codable, Equatable {
    let statusLine: String
    let nextPrompts: [String]
    let compactBrief: String

    package init(statusLine: String, nextPrompts: [String], compactBrief: String) {
        self.statusLine = statusLine
        self.nextPrompts = nextPrompts
        self.compactBrief = compactBrief
    }
}

package struct ContextResult: Codable {
    let state: String
    package let brief: Brief?
}

struct WatchResult: Codable { let watching: Bool }
struct HealthResult: Codable { let ok: Bool }
struct CompletionResult: Decodable { let suffix: String }
struct LibraryResult: Decodable { let entries: [LibraryPrompt] }
private struct FeedbackResult: Decodable { let recorded: Bool }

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

        package init(
            repoPath: String, prefix: String? = nil, query: String? = nil, trigger: String? = nil,
            source: String? = nil, id: String? = nil, event: FeedbackEvent? = nil, text: String? = nil,
            eventId: String? = nil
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
    case malformed, unavailable, pathTooLong, unsafeSocket, insecureSocketMode, bunNotFound, engineNotFound
    var errorDescription: String? {
        switch self {
        case .malformed: return "Invalid engine response"
        case .unavailable: return "Engine connection unavailable"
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

    private func connect() throws {
        var address = sockaddr_un()
        let bytes = Array(path.utf8CString)
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else { throw RPCProblem.pathTooLong }
        var attributes = stat()
        guard lstat(path, &attributes) == 0 else { throw RPCProblem.unavailable }
        guard attributes.st_uid == geteuid(), attributes.st_mode & S_IFMT == S_IFSOCK else {
            throw RPCProblem.unsafeSocket
        }
        guard attributes.st_mode & 0o777 == 0o600 else { throw RPCProblem.insecureSocketMode }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw RPCProblem.unavailable }

        guard fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 else {
            Darwin.close(fd)
            throw RPCProblem.unavailable
        }
        var noSignal: Int32 = 1
        var timeout = timeval(tv_sec: receiveTimeout, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout.size(ofValue: noSignal)))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))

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
            Darwin.close(fd)
            throw RPCProblem.unavailable
        }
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

final class EngineClient {
    private let queue = DispatchQueue(label: "PromptTab.engine")
    private let config: ShellConfig
    private let connection: UnixConnection
    private var child: Process?
    private var identifier = 0
    private var parentPipe: FileHandle?
    private var restart: DispatchWorkItem?
    private var launchedAt = DispatchTime.now()
    private var restartDelay = 0.25
    private var stopped = false
    private let socketPath: String
    private let environment: [String: String]

    init(
        config: ShellConfig, support: URL = ShellConfig.support,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) {
        self.config = config
        self.environment = environment
        socketPath = support.appendingPathComponent("engine.sock").path
        connection = UnixConnection(path: socketPath)
    }

    func stop() {
        queue.sync {
            stopped = true
            restart?.cancel()
            restart = nil
            connection.disconnect()
            try? parentPipe?.close()
            parentPipe = nil
            if let child, child.isRunning { child.terminate() }
        }
    }

    func request<T: Decodable>(
        _ method: String, repo: String? = nil, as type: T.Type,
        completion: @escaping @MainActor (Result<T, Error>) -> Void
    ) {
        queue.async {
            let result = Result { try self.send(method, params: repo.map { .init(repoPath: $0) }, as: T.self) }
            DispatchQueue.main.async { completion(result) }
        }
    }

    func suggest(prefix: String, repo: String, completion: @escaping @MainActor (String) -> Void) -> () -> Void {
        let socket = UnixConnection(path: socketPath, receiveTimeout: 2)
        DispatchQueue.global(qos: .userInitiated).async {
            defer { socket.disconnect() }
            let suffix = (try? Self.fetchSuffix(prefix: prefix, repo: repo, socket: socket)) ?? ""
            DispatchQueue.main.async { completion(suffix) }
        }
        return { socket.cancel() }
    }

    private static func fetchSuffix(prefix: String, repo: String, socket: UnixConnection) throws -> String {
        let request = RPCRequest(id: 1, method: "complete.suggest", params: .init(repoPath: repo, prefix: prefix))
        let reply = try socket.exchange(RPCCodec.encode(request))
        return try RPCCodec.decode(CompletionResult.self, data: reply, id: request.id).suffix
    }

    func search(_ query: LibraryQuery, repo: String, completion: @escaping @MainActor ([LibraryPrompt]) -> Void) -> ()
        -> Void
    {
        // Eight templates can each contain up to 64 KiB before JSON escaping.
        let socket = UnixConnection(path: socketPath, responseLimit: 4 * 1024 * 1024)
        DispatchQueue.global(qos: .userInitiated).async {
            defer { socket.disconnect() }
            let entries = (try? Self.fetchLibrary(query, repo: repo, socket: socket)) ?? []
            DispatchQueue.main.async { completion(entries) }
        }
        return { socket.cancel() }
    }

    private static func fetchLibrary(_ query: LibraryQuery, repo: String, socket: UnixConnection) throws
        -> [LibraryPrompt]
    {
        let request = RPCRequest(
            id: 1, method: "library.search",
            params: .init(repoPath: repo, query: query.query, trigger: query.trigger))
        let reply = try socket.exchange(RPCCodec.encode(request))
        return try RPCCodec.decode(LibraryResult.self, data: reply, id: request.id).entries
    }

    func record(_ prompt: LibraryPrompt, event: FeedbackEvent, repo: String, text: String?) {
        let params = RPCRequest.Params(
            repoPath: repo, source: prompt.source, id: prompt.id,
            event: event, text: event == .adopted ? text : nil, eventId: UUID().uuidString)
        queue.async {
            _ = try? self.send("feedback.record", params: params, as: FeedbackResult.self)
        }
    }

    private func send<T: Decodable>(_ method: String, params: RPCRequest.Params?, as type: T.Type) throws -> T {
        guard !stopped else { throw RPCProblem.unavailable }
        identifier += 1
        let request = try RPCCodec.encode(RPCRequest(id: identifier, method: method, params: params))
        do {
            return try RPCCodec.decode(type, data: connection.exchange(request), id: identifier)
        } catch let error as RPCFault {
            throw error
        } catch let problem as RPCProblem where problem == .unavailable || problem == .insecureSocketMode {
            connection.disconnect()
            try launchIfNeeded()
            // The next UI poll will connect once startup finishes.
            do {
                return try RPCCodec.decode(type, data: connection.exchange(request), id: identifier)
            } catch {
                connection.disconnect()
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
            _ = try? self.send("health", params: nil, as: HealthResult.self)
        }
        restart = work
        queue.asyncAfter(deadline: .now() + restartDelay, execute: work)
        restartDelay = min(8, restartDelay * 2)
    }

    private func childExited(_ process: Process) {
        guard child === process else { return }
        try? parentPipe?.close()
        parentPipe = nil
        child = nil
        connection.disconnect()
        if DispatchTime.now() >= launchedAt + 10 { restartDelay = 0.25 }
        scheduleRestart()
    }

    private func launchIfNeeded() throws {
        guard child == nil, restart == nil, !stopped else { return }
        let cwd = FileManager.default.currentDirectoryPath
        let resources = Bundle.main.resourceURL
        let entry =
            config.engineEntry ?? environment["PROMPT_TAB_ENGINE"]
            ?? [
                resources?.appendingPathComponent("engine/src/index.ts").path,
                cwd + "/engine/src/index.ts", cwd + "/../engine/src/index.ts",
            ].compactMap { $0 }.first(where: FileManager.default.isReadableFile(atPath:))
        let search = (environment["PATH"] ?? "").split(separator: ":").map { String($0) + "/bun" }
        let bun =
            config.bunPath ?? environment["PROMPT_TAB_BUN"]
            ?? ([Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/bun").path] + search + [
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
        let process = Process()
        let pipe = Pipe()
        process.executableURL = expand(bun)
        process.arguments = ["--no-env-file", script.path, "--parent-stdin"]
        process.currentDirectoryURL = script.deletingLastPathComponent().deletingLastPathComponent()
        process.environment = environment
        process.standardInput = pipe
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { [weak self] process in
            self?.queue.async { [weak self] in self?.childExited(process) }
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
    }
}
