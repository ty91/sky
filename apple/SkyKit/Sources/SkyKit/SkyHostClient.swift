import Foundation

public enum SkyClientError: Error, LocalizedError, Sendable, Equatable {
    case invalidEndpoint(String)
    case hostIdentityMismatch(expected: String, actual: String)
    case unauthorized
    case deviceRevoked
    case httpError(statusCode: Int, code: String?, message: String?)
    case remoteError(code: String, message: String?)
    case commandTimeout(String)
    case disconnected
    case invalidResponse
    case encodingFailed

    public var errorDescription: String? {
        switch self {
        case .invalidEndpoint(let detail):
            return detail
        case .hostIdentityMismatch(let expected, let actual):
            return "Host identity mismatch (expected \(expected), got \(actual))."
        case .unauthorized:
            return "Authentication failed."
        case .deviceRevoked:
            return "This device has been revoked."
        case .httpError(let statusCode, let code, let message):
            if let message, !message.isEmpty {
                return message
            }
            if let code, !code.isEmpty {
                return "\(code) (\(statusCode))"
            }
            return "HTTP \(statusCode)"
        case .remoteError(let code, let message):
            if let message, !message.isEmpty {
                return message
            }
            return code
        case .commandTimeout(let command):
            return "Command timed out: \(command)"
        case .disconnected:
            return "Connection closed."
        case .invalidResponse:
            return "Invalid server response."
        case .encodingFailed:
            return "Failed to encode request payload."
        }
    }
}

public enum SkyDisconnectReason: Sendable, Equatable {
    case explicit
    case deviceRevoked
    case unauthorized
    case networkError(String)
    case closed(Int)
}

public protocol SkyWebSocketSessionProtocol: Sendable {
    var frames: AsyncStream<SkyServerFrame> { get }
    var disconnectReason: SkyDisconnectReason? { get async }
    func send(_ frame: SkyClientFrame) async throws
    func sendCommand(_ command: String, payload: [String: JSONValue]) async throws -> JSONValue
    func ping(timeout: Duration) async -> Bool
    func disconnect() async
}

public protocol SkyHostClientProtocol: Sendable {
    func fetchIdentity(baseURL: URL) async throws -> HostIdentity
    func pair(baseURL: URL, code: String, deviceName: String, platform: String) async throws -> PairResponse
    func fetchStatus(baseURL: URL, token: String) async throws -> DaemonStatus
    func fetchMessages(
        baseURL: URL,
        token: String,
        conversationId: String,
        beforeSeq: Int?,
        afterSeq: Int?,
        limit: Int?
    ) async throws -> MessagesPage
    func uploadAttachment(
        baseURL: URL,
        token: String,
        conversationId: String,
        filename: String,
        mimeType: String,
        data: Data
    ) async throws -> ConversationAttachment
    func downloadAttachment(
        baseURL: URL,
        token: String,
        attachmentId: String
    ) async throws -> Data
    func connectWebSocket(
        baseURL: URL,
        token: String,
        expectedHostId: String?
    ) async throws -> any SkyWebSocketSessionProtocol
}

private final class WebSocketDelegateBridge: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var closeHandler: (@Sendable (Int, String?) -> Void)?
    private var completionHandler: (@Sendable (Int?, Error?) -> Void)?

    func configure(
        onClose: @escaping @Sendable (Int, String?) -> Void,
        onComplete: @escaping @Sendable (Int?, Error?) -> Void
    ) {
        lock.lock()
        closeHandler = onClose
        completionHandler = onComplete
        lock.unlock()
    }

    func clear() {
        lock.lock()
        closeHandler = nil
        completionHandler = nil
        lock.unlock()
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        lock.lock()
        let handler = closeHandler
        lock.unlock()
        let reasonText = reason.flatMap { String(data: $0, encoding: .utf8) }
        handler?(closeCode.rawValue, reasonText)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let handler = completionHandler
        lock.unlock()
        let statusCode = (task.response as? HTTPURLResponse)?.statusCode
        handler?(statusCode, error)
    }
}

public actor SkyWebSocketSession: SkyWebSocketSessionProtocol {
    public nonisolated let frames: AsyncStream<SkyServerFrame>
    private let continuation: AsyncStream<SkyServerFrame>.Continuation
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()
    private let session: URLSession
    private let task: URLSessionWebSocketTask
    private let delegate: WebSocketDelegateBridge
    private let commandTimeout: Duration

    private var pendingCommands: [String: CheckedContinuation<JSONValue, Error>] = [:]
    private var commandTimeoutTasks: [String: Task<Void, Never>] = [:]
    private var pendingPings: [String: CheckedContinuation<Bool, Never>] = [:]
    private var pingTimeoutTasks: [String: Task<Void, Never>] = [:]
    private var receiveTask: Task<Void, Never>?
    private var closed = false
    private var recordedDisconnectReason: SkyDisconnectReason?

    public var disconnectReason: SkyDisconnectReason? {
        recordedDisconnectReason
    }

    public init(
        request: URLRequest,
        configuration: URLSessionConfiguration = .default,
        commandTimeout: Duration = .seconds(30)
    ) {
        let delegate = WebSocketDelegateBridge()
        let wsSession = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        let wsTask = wsSession.webSocketTask(with: request)
        var streamContinuation: AsyncStream<SkyServerFrame>.Continuation!
        let stream = AsyncStream<SkyServerFrame> { cont in
            streamContinuation = cont
        }

        self.frames = stream
        self.continuation = streamContinuation
        self.session = wsSession
        self.task = wsTask
        self.delegate = delegate
        self.commandTimeout = commandTimeout
    }

    public func start() {
        delegate.configure(
            onClose: { [weak self] code, _ in
                Task {
                    await self?.handleTransportClose(closeCode: code)
                }
            },
            onComplete: { [weak self] statusCode, error in
                Task {
                    await self?.handleTransportCompletion(statusCode: statusCode, error: error)
                }
            }
        )
        task.resume()
        receiveTask = Task { [weak self] in
            await self?.runReceiveLoop()
        }
    }

    public func send(_ frame: SkyClientFrame) async throws {
        guard !closed else {
            throw SkyClientError.disconnected
        }
        guard let data = try? encoder.encode(frame),
              let text = String(data: data, encoding: .utf8)
        else {
            throw SkyClientError.encodingFailed
        }
        try await task.send(.string(text))
    }

    public func sendCommand(_ command: String, payload: [String: JSONValue] = [:]) async throws -> JSONValue {
        guard !closed else {
            throw SkyClientError.disconnected
        }
        let requestId = UUID().uuidString
        let frame = SkyClientFrame.command(requestId: requestId, command: command, payload: payload)
        guard let data = try? encoder.encode(frame),
              let text = String(data: data, encoding: .utf8)
        else {
            throw SkyClientError.encodingFailed
        }

        return try await withCheckedThrowingContinuation { continuation in
            pendingCommands[requestId] = continuation
            commandTimeoutTasks[requestId] = Task { [weak self] in
                guard let self else { return }
                try? await Task.sleep(for: self.commandTimeout)
                await self.timeoutCommand(requestId: requestId, command: command)
            }
            Task { [weak self] in
                guard let self else { return }
                do {
                    try await self.sendRawText(text)
                } catch {
                    await self.failCommand(requestId: requestId, error: error)
                }
            }
        }
    }

    public func ping(timeout: Duration = .seconds(3)) async -> Bool {
        guard !closed else {
            return false
        }
        let pingId = UUID().uuidString
        let frame = SkyClientFrame.ping(id: pingId)
        guard let data = try? encoder.encode(frame),
              let text = String(data: data, encoding: .utf8)
        else {
            return false
        }

        return await withCheckedContinuation { continuation in
            pendingPings[pingId] = continuation
            pingTimeoutTasks[pingId] = Task { [weak self] in
                try? await Task.sleep(for: timeout)
                await self?.resolvePing(id: pingId, result: false)
            }
            Task { [weak self] in
                guard let self else { return }
                do {
                    try await self.sendRawText(text)
                } catch {
                    await self.resolvePing(id: pingId, result: false)
                }
            }
        }
    }

    public func disconnect() async {
        finish(reason: .explicit)
    }

    private func sendRawText(_ text: String) async throws {
        guard !closed else {
            throw SkyClientError.disconnected
        }
        try await task.send(.string(text))
    }

    private func runReceiveLoop() async {
        while !Task.isCancelled && !closed {
            do {
                let message = try await task.receive()
                let data: Data
                switch message {
                case .string(let text):
                    data = Data(text.utf8)
                case .data(let raw):
                    data = raw
                @unknown default:
                    continue
                }
                guard let frame = try? decoder.decode(SkyServerFrame.self, from: data) else {
                    continue
                }
                handleDecodedFrame(frame)
            } catch {
                let statusCode = (task.response as? HTTPURLResponse)?.statusCode
                let closeCode = task.closeCode.rawValue
                if statusCode == 401 {
                    finish(reason: .unauthorized)
                } else if closeCode == 4001 {
                    finish(reason: .deviceRevoked)
                } else if closeCode != 0 {
                    finish(reason: .closed(closeCode))
                } else {
                    finish(reason: .networkError(error.localizedDescription))
                }
                return
            }
        }
    }

    private func handleDecodedFrame(_ frame: SkyServerFrame) {
        switch frame {
        case .commandResult(let requestId, let ok, let result, let error):
            commandTimeoutTasks.removeValue(forKey: requestId)?.cancel()
            if let continuation = pendingCommands.removeValue(forKey: requestId) {
                if ok {
                    continuation.resume(returning: result ?? .null)
                } else {
                    let wireError = error ?? SkyWireError(code: "command_failed", message: nil)
                    continuation.resume(throwing: SkyClientError.remoteError(
                        code: wireError.code,
                        message: wireError.message
                    ))
                }
            }
        case .pong(let id, _):
            if let id {
                resolvePing(id: id, result: true)
            } else {
                let ids = Array(pendingPings.keys)
                for pingId in ids {
                    resolvePing(id: pingId, result: true)
                }
            }
            continuation.yield(frame)
        default:
            continuation.yield(frame)
        }
    }

    private func timeoutCommand(requestId: String, command: String) {
        commandTimeoutTasks.removeValue(forKey: requestId)
        if let continuation = pendingCommands.removeValue(forKey: requestId) {
            continuation.resume(throwing: SkyClientError.commandTimeout(command))
        }
    }

    private func failCommand(requestId: String, error: Error) {
        commandTimeoutTasks.removeValue(forKey: requestId)?.cancel()
        if let continuation = pendingCommands.removeValue(forKey: requestId) {
            continuation.resume(throwing: error)
        }
    }

    private func resolvePing(id: String, result: Bool) {
        pingTimeoutTasks.removeValue(forKey: id)?.cancel()
        if let continuation = pendingPings.removeValue(forKey: id) {
            continuation.resume(returning: result)
        }
    }

    private func handleTransportClose(closeCode: Int) {
        if closeCode == 4001 {
            finish(reason: .deviceRevoked)
        } else {
            finish(reason: .closed(closeCode))
        }
    }

    private func handleTransportCompletion(statusCode: Int?, error: Error?) {
        if statusCode == 401 {
            finish(reason: .unauthorized)
        } else if let error {
            finish(reason: .networkError(error.localizedDescription))
        }
    }

    private func finish(reason: SkyDisconnectReason) {
        if recordedDisconnectReason == nil {
            recordedDisconnectReason = reason
        } else if case .deviceRevoked = reason {
            recordedDisconnectReason = reason
        } else if case .unauthorized = reason {
            recordedDisconnectReason = reason
        }

        guard !closed else { return }
        closed = true

        receiveTask?.cancel()
        receiveTask = nil
        delegate.clear()
        if reason == .explicit {
            task.cancel(with: .normalClosure, reason: nil)
        } else {
            task.cancel()
        }
        session.invalidateAndCancel()

        let pendingError: SkyClientError
        switch recordedDisconnectReason {
        case .deviceRevoked:
            pendingError = .deviceRevoked
        case .unauthorized:
            pendingError = .unauthorized
        default:
            pendingError = .disconnected
        }

        for (_, timeoutTask) in commandTimeoutTasks {
            timeoutTask.cancel()
        }
        commandTimeoutTasks.removeAll()
        for (_, cont) in pendingCommands {
            cont.resume(throwing: pendingError)
        }
        pendingCommands.removeAll()

        for (_, timeoutTask) in pingTimeoutTasks {
            timeoutTask.cancel()
        }
        pingTimeoutTasks.removeAll()
        for (_, cont) in pendingPings {
            cont.resume(returning: false)
        }
        pendingPings.removeAll()

        continuation.finish()
    }
}

public final class SkyHostClient: SkyHostClientProtocol, SkyHostUpdateClient, Sendable {
    private let session: URLSession
    private let webSocketConfiguration: URLSessionConfiguration
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    public init(
        session: URLSession = .shared,
        webSocketConfiguration: URLSessionConfiguration = .default
    ) {
        self.session = session
        self.webSocketConfiguration = webSocketConfiguration
    }

    public func fetchIdentity(baseURL: URL) async throws -> HostIdentity {
        let normalized = try normalizeBaseURL(baseURL)
        var request = URLRequest(url: normalized.appendingPathComponent("v1/identity"))
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 4
        return try await performJSONRequest(request, as: HostIdentity.self)
    }

    public func pair(
        baseURL: URL,
        code: String,
        deviceName: String,
        platform: String
    ) async throws -> PairResponse {
        struct PairRequestBody: Encodable {
            let code: String
            let deviceName: String
            let platform: String
        }

        let normalized = try normalizeBaseURL(baseURL)
        var request = URLRequest(url: normalized.appendingPathComponent("v1/pair"))
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 10
        request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        request.httpBody = try encoder.encode(
            PairRequestBody(code: code, deviceName: deviceName, platform: platform)
        )
        return try await performJSONRequest(request, as: PairResponse.self)
    }

    public func fetchStatus(baseURL: URL, token: String) async throws -> DaemonStatus {
        let normalized = try normalizeBaseURL(baseURL)
        var request = URLRequest(url: normalized.appendingPathComponent("v1/status"))
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 10
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return try await performJSONRequest(request, as: DaemonStatus.self)
    }

    public func fetchUpdateStatus(baseURL: URL, token: String) async throws -> SkyUpdateStatus {
        let normalized = try normalizeBaseURL(baseURL)
        var request = URLRequest(url: normalized.appendingPathComponent("v1/update"))
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 5
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return try await performJSONRequest(request, as: SkyUpdateStatus.self)
    }

    public func startUpdate(baseURL: URL, token: String, version: String) async throws -> SkyUpdateStatus {
        let normalized = try normalizeBaseURL(baseURL)
        var request = URLRequest(url: normalized.appendingPathComponent("v1/update"))
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 10
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        request.httpBody = try encoder.encode(["version": version])
        return try await performJSONRequest(request, as: SkyUpdateStatus.self)
    }

    public func fetchMessages(
        baseURL: URL,
        token: String,
        conversationId: String,
        beforeSeq: Int? = nil,
        afterSeq: Int? = nil,
        limit: Int? = nil
    ) async throws -> MessagesPage {
        let normalized = try normalizeBaseURL(baseURL)
        guard var components = URLComponents(
            url: normalized
                .appendingPathComponent("v1")
                .appendingPathComponent("conversations")
                .appendingPathComponent(conversationId)
                .appendingPathComponent("messages"),
            resolvingAgainstBaseURL: false
        ) else {
            throw SkyClientError.invalidEndpoint(normalized.absoluteString)
        }
        var items: [URLQueryItem] = []
        if let beforeSeq {
            items.append(URLQueryItem(name: "beforeSeq", value: String(beforeSeq)))
        }
        if let afterSeq {
            items.append(URLQueryItem(name: "afterSeq", value: String(afterSeq)))
        }
        if let limit {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        if !items.isEmpty {
            components.queryItems = items
        }
        guard let url = components.url else {
            throw SkyClientError.invalidEndpoint(normalized.absoluteString)
        }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 15
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return try await performJSONRequest(request, as: MessagesPage.self)
    }

    public func uploadAttachment(
        baseURL: URL,
        token: String,
        conversationId: String,
        filename: String,
        mimeType: String,
        data: Data
    ) async throws -> ConversationAttachment {
        let normalized = try normalizeBaseURL(baseURL)
        var request = URLRequest(url: normalized.appendingPathComponent("v1/attachments"))
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 60
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(mimeType, forHTTPHeaderField: "Content-Type")
        request.setValue(conversationId, forHTTPHeaderField: "x-sky-conversation-id")
        request.setValue(filename, forHTTPHeaderField: "x-sky-filename")
        request.httpBody = data
        return try await performJSONRequest(request, as: ConversationAttachment.self)
    }

    public func downloadAttachment(
        baseURL: URL,
        token: String,
        attachmentId: String
    ) async throws -> Data {
        let normalized = try normalizeBaseURL(baseURL)
        var request = URLRequest(
            url: normalized
                .appendingPathComponent("v1")
                .appendingPathComponent("attachments")
                .appendingPathComponent(attachmentId)
        )
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 60
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw SkyClientError.invalidResponse
        }
        if (200..<300).contains(http.statusCode) {
            return data
        }
        throw parseHTTPError(statusCode: http.statusCode, data: data)
    }

    public func connectWebSocket(
        baseURL: URL,
        token: String,
        expectedHostId: String?
    ) async throws -> any SkyWebSocketSessionProtocol {
        let normalized = try normalizeBaseURL(baseURL)
        if let expectedHostId, !expectedHostId.isEmpty {
            let identity = try await fetchIdentity(baseURL: normalized)
            if identity.hostId != expectedHostId {
                throw SkyClientError.hostIdentityMismatch(
                    expected: expectedHostId,
                    actual: identity.hostId
                )
            }
        }

        let wsURL = try SkyEndpointNormalizer.webSocketURL(from: normalized)
        var request = URLRequest(url: wsURL)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let wsSession = SkyWebSocketSession(
            request: request,
            configuration: webSocketConfiguration
        )
        await wsSession.start()
        return wsSession
    }

    private func normalizeBaseURL(_ url: URL) throws -> URL {
        do {
            return try SkyEndpointNormalizer.normalize(url.absoluteString)
        } catch {
            throw SkyClientError.invalidEndpoint(error.localizedDescription)
        }
    }

    private func performJSONRequest<T: Decodable>(_ request: URLRequest, as type: T.Type) async throws -> T {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw SkyClientError.invalidResponse
        }
        guard (200..<300).contains(http.statusCode) else {
            throw parseHTTPError(statusCode: http.statusCode, data: data)
        }
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw SkyClientError.invalidResponse
        }
    }

    private func parseHTTPError(statusCode: Int, data: Data) -> SkyClientError {
        let envelope = try? decoder.decode(SkyHTTPErrorEnvelope.self, from: data)
        if statusCode == 401 && envelope?.error.code == "unauthorized" {
            return .unauthorized
        }
        return .httpError(
            statusCode: statusCode,
            code: envelope?.error.code,
            message: envelope?.error.message
        )
    }
}
