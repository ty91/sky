import Foundation
import XCTest
@testable import SkyKit

private final class MockURLHandlerBox: @unchecked Sendable {
    private let lock = NSLock()
    private var handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?

    func set(_ newHandler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?) {
        lock.lock()
        handler = newHandler
        lock.unlock()
    }

    func get() -> (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))? {
        lock.lock()
        defer { lock.unlock() }
        return handler
    }
}

private final class MockURLProtocol: URLProtocol, @unchecked Sendable {
    private static let box = MockURLHandlerBox()

    static func setHandler(_ newHandler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?) {
        box.set(newHandler)
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard let currentHandler = Self.box.get() else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }

        do {
            let (response, data) = try currentHandler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

private actor MockWebSocketSession: SkyWebSocketSessionProtocol {
    nonisolated let frames: AsyncStream<SkyServerFrame>
    private let continuation: AsyncStream<SkyServerFrame>.Continuation
    private var reason: SkyDisconnectReason?
    private(set) var sentFrames: [SkyClientFrame] = []
    private var commandHandler: (@Sendable (String, [String: JSONValue]) async throws -> JSONValue)?

    var disconnectReason: SkyDisconnectReason? {
        reason
    }

    init(
        commandHandler: (@Sendable (String, [String: JSONValue]) async throws -> JSONValue)? = nil
    ) {
        var cont: AsyncStream<SkyServerFrame>.Continuation!
        self.frames = AsyncStream<SkyServerFrame> { cont = $0 }
        self.continuation = cont
        self.commandHandler = commandHandler
    }

    func yield(_ frame: SkyServerFrame) {
        continuation.yield(frame)
    }

    func finish(reason: SkyDisconnectReason) {
        self.reason = reason
        continuation.finish()
    }

    func send(_ frame: SkyClientFrame) async throws {
        sentFrames.append(frame)
    }

    func sendCommand(_ command: String, payload: [String: JSONValue]) async throws -> JSONValue {
        if let commandHandler {
            return try await commandHandler(command, payload)
        }
        return .object([:])
    }

    func ping(timeout: Duration) async -> Bool {
        reason == nil
    }

    func disconnect() async {
        reason = .explicit
        continuation.finish()
    }
}

private final class MockHostClient: SkyHostClientProtocol, @unchecked Sendable {
    var identityResult: Result<HostIdentity, Error>
    var pairResult: Result<PairResponse, Error>?
    var webSocketFactory: (@Sendable (URL, String, String?) async throws -> any SkyWebSocketSessionProtocol)?

    init(
        identity: HostIdentity = HostIdentity(
            protocolVersion: 1,
            hostId: "host-1",
            hostname: "mini.local",
            productVersion: "0.3.0",
            port: 4815,
            tailscaleIps: ["100.64.0.10"],
            magicDnsName: "mini.tailnet.ts.net"
        )
    ) {
        self.identityResult = .success(identity)
    }

    func fetchIdentity(baseURL: URL) async throws -> HostIdentity {
        try identityResult.get()
    }

    func pair(baseURL: URL, code: String, deviceName: String, platform: String) async throws -> PairResponse {
        guard let pairResult else {
            throw SkyClientError.invalidResponse
        }
        return try pairResult.get()
    }

    func fetchStatus(baseURL: URL, token: String) async throws -> DaemonStatus {
        throw SkyClientError.invalidResponse
    }

    func fetchMessages(
        baseURL: URL,
        token: String,
        conversationId: String,
        beforeSeq: Int?,
        afterSeq: Int?,
        limit: Int?
    ) async throws -> MessagesPage {
        MessagesPage(conversationId: conversationId, messages: [], hasMore: false, oldestSeq: nil, latestSeq: nil)
    }

    func uploadAttachment(
        baseURL: URL,
        token: String,
        conversationId: String,
        filename: String,
        mimeType: String,
        data: Data
    ) async throws -> ConversationAttachment {
        ConversationAttachment(
            id: "att-1",
            conversationId: conversationId,
            messageId: nil,
            filename: filename,
            mimeType: mimeType,
            sizeBytes: Int64(data.count),
            storagePath: nil,
            createdAt: 1_700_000_000_000
        )
    }

    func downloadAttachment(baseURL: URL, token: String, attachmentId: String) async throws -> Data {
        Data("payload".utf8)
    }

    func connectWebSocket(
        baseURL: URL,
        token: String,
        expectedHostId: String?
    ) async throws -> any SkyWebSocketSessionProtocol {
        if let expectedHostId, !expectedHostId.isEmpty {
            let identity = try await fetchIdentity(baseURL: baseURL)
            if identity.hostId != expectedHostId {
                throw SkyClientError.hostIdentityMismatch(expected: expectedHostId, actual: identity.hostId)
            }
        }
        if let webSocketFactory {
            return try await webSocketFactory(baseURL, token, expectedHostId)
        }
        return MockWebSocketSession()
    }
}

final class SkyKitTests: XCTestCase {
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    override func tearDown() {
        MockURLProtocol.setHandler(nil)
        super.tearDown()
    }

    func testDecodeHostIdentityAndDaemonStatus() throws {
        let identityJSON = """
        {
          "protocolVersion": 1,
          "hostId": "host-abc",
          "hostname": "mini.local",
          "productVersion": "0.3.0",
          "port": 4815,
          "tailscaleIps": ["100.64.1.2"],
          "magicDnsName": "mini.tailnet.ts.net"
        }
        """
        let identity = try decoder.decode(HostIdentity.self, from: Data(identityJSON.utf8))
        XCTAssertEqual(identity.protocolVersion, 1)
        XCTAssertEqual(identity.hostId, "host-abc")
        XCTAssertEqual(identity.tailscaleIps, ["100.64.1.2"])
        XCTAssertEqual(identity.magicDnsName, "mini.tailnet.ts.net")

        let statusJSON = """
        {
          "instanceId": "inst-1",
          "supervision": { "mode": "launchd" },
          "process": {
            "pid": 1234,
            "state": "running",
            "startedAt": "2026-12-19T00:00:00.000Z",
            "uptimeMs": 91000
          },
          "runtime": {
            "kind": "standalone",
            "state": "ready"
          },
          "productVersion": "0.3.0",
          "agent": {
            "backend": "claude-agent-sdk",
            "model": "anthropic/claude-sonnet-4-5"
          },
          "host": {
            "state": "listening",
            "hostId": "host-abc",
            "hosts": ["127.0.0.1", "100.64.1.2"],
            "port": 4815,
            "tailscaleIps": ["100.64.1.2"],
            "magicDnsName": "mini.tailnet.ts.net",
            "error": null
          },
          "activeWorkCount": 1,
          "recentErrors": []
        }
        """
        let status = try decoder.decode(DaemonStatus.self, from: Data(statusJSON.utf8))
        XCTAssertEqual(status.supervision.mode, .launchd)
        XCTAssertEqual(status.runtime.kind, .standalone)
        XCTAssertEqual(status.runtime.state, .ready)
        XCTAssertEqual(status.agent.backend, .claudeAgentSDK)
        XCTAssertEqual(status.host?.state, .listening)
        XCTAssertEqual(status.activeWorkCount, 1)
    }

    func testDecodeServerFrames() throws {
        let shellSnapshotJSON = """
        {
          "type": "shell_snapshot",
          "latestSeq": 42,
          "conversations": [
            {
              "id": "conv-1",
              "title": "아침 브리핑",
              "source": "slack_dm",
              "model": "anthropic/claude-sonnet-4-5",
              "lastReadSeq": 10,
              "links": [{ "provider": "slack", "externalId": "D123:1700.1" }],
              "createdAt": 1700000000000,
              "updatedAt": 1700000010000,
              "lastMessageAt": 1700000010000,
              "lastMessagePreview": "완료했습니다",
              "lastMessageRole": "assistant",
              "messageCount": 4,
              "latestSeq": 12,
              "unreadCount": 2,
              "activeTurn": {
                "turnId": "turn-1",
                "assistantMessageId": "msg-2",
                "startedAt": 1700000009000,
                "tools": [
                  {
                    "toolCallId": "tc-1",
                    "toolName": "Bash",
                    "status": "running",
                    "summary": "ls -la"
                  }
                ]
              }
            }
          ],
          "status": {
            "instanceId": "inst-1",
            "supervision": { "mode": "foreground" },
            "process": {
              "pid": 99,
              "state": "running",
              "startedAt": "2026-12-19T00:00:00.000Z",
              "uptimeMs": 5000
            },
            "runtime": { "kind": "node", "state": "ready" },
            "productVersion": "0.3.0",
            "agent": { "backend": "pi", "model": "openai/gpt-5" },
            "activeWorkCount": 0,
            "recentErrors": []
          },
          "scheduledJobs": [
            {
              "id": "job-1",
              "title": "Daily Summary",
              "kind": "cron",
              "nextRunAt": "2026-12-20T09:00:00.000Z",
              "timezone": "Asia/Seoul",
              "target": "app",
              "status": "pending",
              "lastRunAt": null,
              "runCount": 3,
              "errorSummary": null
            }
          ]
        }
        """
        let shellFrame = try decoder.decode(SkyServerFrame.self, from: Data(shellSnapshotJSON.utf8))
        guard case .shellSnapshot(let seq, let convs, let status, let jobs) = shellFrame else {
            return XCTFail("Expected shellSnapshot")
        }
        XCTAssertEqual(seq, 42)
        XCTAssertEqual(convs.count, 1)
        XCTAssertEqual(convs[0].source, .slackDM)
        XCTAssertEqual(convs[0].unreadCount, 2)
        XCTAssertEqual(convs[0].activeTurn?.tools.first?.toolName, "Bash")
        XCTAssertEqual(status.agent.backend, .pi)
        XCTAssertEqual(jobs.first?.kind, .cron)

        let threadSnapshotJSON = """
        {
          "type": "thread_snapshot",
          "conversationId": "conv-1",
          "messages": [
            {
              "seq": 1,
              "id": "msg-1",
              "conversationId": "conv-1",
              "turnId": "turn-1",
              "commandId": "cmd-1",
              "role": "user",
              "status": "completed",
              "content": "안녕",
              "createdAt": 1700000001000,
              "updatedAt": 1700000001000,
              "attachments": []
            }
          ],
          "hasMore": true,
          "oldestSeq": 1,
          "latestSeq": 1,
          "activeTurn": {
            "conversationId": "conv-1",
            "turnId": "turn-1",
            "assistantMessageId": "msg-2",
            "text": "진행 중",
            "startedAt": 1700000002000,
            "tools": []
          }
        }
        """
        let threadFrame = try decoder.decode(SkyServerFrame.self, from: Data(threadSnapshotJSON.utf8))
        guard case .threadSnapshot(let cid, let msgs, let hasMore, let oldest, let latest, let activeTurn, let queuedMessages) = threadFrame else {
            return XCTFail("Expected threadSnapshot")
        }
        XCTAssertEqual(cid, "conv-1")
        XCTAssertEqual(msgs.count, 1)
        XCTAssertTrue(hasMore)
        XCTAssertEqual(oldest, 1)
        XCTAssertEqual(latest, 1)
        XCTAssertEqual(activeTurn?.text, "진행 중")
        XCTAssertTrue(queuedMessages.isEmpty)

        let threadEventJSON = """
        {
          "type": "thread_event",
          "conversationId": "conv-1",
          "event": {
            "type": "text_delta",
            "conversationId": "conv-1",
            "turnId": "turn-1",
            "messageId": "msg-2",
            "delta": "입니다."
          }
        }
        """
        let eventFrame = try decoder.decode(SkyServerFrame.self, from: Data(threadEventJSON.utf8))
        guard case .threadEvent(let eventCid, .textDelta(_, let turnId, let messageId, let delta)) = eventFrame else {
            return XCTFail("Expected threadEvent textDelta")
        }
        XCTAssertEqual(eventCid, "conv-1")
        XCTAssertEqual(turnId, "turn-1")
        XCTAssertEqual(messageId, "msg-2")
        XCTAssertEqual(delta, "입니다.")

        let commandResultJSON = """
        {
          "type": "command_result",
          "requestId": "req-1",
          "ok": true,
          "result": { "aborted": true }
        }
        """
        let commandFrame = try decoder.decode(SkyServerFrame.self, from: Data(commandResultJSON.utf8))
        guard case .commandResult(let reqId, let ok, let result, let err) = commandFrame else {
            return XCTFail("Expected commandResult")
        }
        XCTAssertEqual(reqId, "req-1")
        XCTAssertTrue(ok)
        XCTAssertNil(err)
        let abortResponse = try result?.decode(AbortTurnResponse.self)
        XCTAssertEqual(abortResponse?.aborted, true)
    }

    func testSettingsPatchEncodesEffortClearAsNull() throws {
        let patch = SettingsPatch(
            agentBackend: .pi,
            model: "openai/gpt-5",
            effort: .clear,
            workspace: "/Users/test/workspace"
        )
        let data = try encoder.encode(patch)
        let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        XCTAssertEqual(object?["agentBackend"] as? String, "pi")
        XCTAssertEqual(object?["model"] as? String, "openai/gpt-5")
        XCTAssertTrue(object?["effort"] is NSNull)
    }

    func testPairingQRPayloadRoundTripURLAndJSON() throws {
        let original = PairingQRPayload(
            endpoint: "http://100.64.0.10:4815",
            code: "ABCD-1234",
            hostId: "host-xyz"
        )
        let uri = original.toURI()
        XCTAssertTrue(uri.hasPrefix("sky://pair?"))
        let fromURI = try PairingQRPayload.parse(uri)
        XCTAssertEqual(fromURI, original)

        let json = try original.toJSONString()
        let fromJSON = try PairingQRPayload.parse(json)
        XCTAssertEqual(fromJSON, original)

        let withoutHostJSON = #"{"endpoint":"https://mini.tailnet.ts.net","code":"9999"}"#
        let parsedNoHost = try PairingQRPayload.parse(withoutHostJSON)
        XCTAssertEqual(parsedNoHost.endpoint, "https://mini.tailnet.ts.net")
        XCTAssertEqual(parsedNoHost.code, "9999")
        XCTAssertNil(parsedNoHost.hostId)

        XCTAssertThrowsError(try PairingQRPayload.parse("https://example.com"))
        XCTAssertThrowsError(try PairingQRPayload.parse("sky://pair?endpoint=http://127.0.0.1:4815"))
    }

    func testEndpointNormalizerAndWebSocketDerivation() throws {
        let httpURL = try SkyEndpointNormalizer.normalize("  HTTP://100.64.0.5:4815/// ")
        XCTAssertEqual(httpURL.absoluteString, "http://100.64.0.5:4815")
        XCTAssertFalse(SkyEndpointNormalizer.isLoopback(httpURL))
        XCTAssertTrue(SkyEndpointNormalizer.isPlaintextNonLoopback(httpURL))
        let wsURL = try SkyEndpointNormalizer.webSocketURL(from: httpURL)
        XCTAssertEqual(wsURL.absoluteString, "ws://100.64.0.5:4815/v1/ws")

        let httpsURL = try SkyEndpointNormalizer.normalize("https://mini.tailnet.ts.net/sky/")
        XCTAssertEqual(httpsURL.absoluteString, "https://mini.tailnet.ts.net/sky")
        let wssURL = try SkyEndpointNormalizer.webSocketURL(from: httpsURL)
        XCTAssertEqual(wssURL.absoluteString, "wss://mini.tailnet.ts.net/sky/v1/ws")

        let loopback = try SkyEndpointNormalizer.normalize("http://127.0.0.1:4815/")
        XCTAssertTrue(SkyEndpointNormalizer.isLoopback(loopback))
        XCTAssertFalse(SkyEndpointNormalizer.isPlaintextNonLoopback(loopback))

        XCTAssertThrowsError(try SkyEndpointNormalizer.normalize(""))
        XCTAssertThrowsError(try SkyEndpointNormalizer.normalize("ftp://example.com"))
        XCTAssertThrowsError(try SkyEndpointNormalizer.normalize("127.0.0.1:4815"))
    }

    @MainActor
    func testAppStoreStateTransitions() async throws {
        let client = MockHostClient()
        let suiteName = "dev.ty91.sky.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let profileStore = SkyConnectionProfileStore(
            defaults: defaults,
            secretStore: InMemorySecretStore()
        )
        let store = SkyAppStore(client: client, profileStore: profileStore, localCache: nil)

        var notifiedCompletion: (String, String)?
        store.onTurnCompletedNotification = { conversation, message in
            notifiedCompletion = (conversation.id, message.content)
        }

        let conv = ConversationSummary(
            id: "conv-1",
            title: "테스트 대화",
            source: .app,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000
        )
        let status = DaemonStatus(
            instanceId: "inst-1",
            supervision: DaemonSupervision(mode: .foreground),
            process: DaemonProcess(pid: 1, state: .running, startedAt: "2026-12-19T00:00:00Z", uptimeMs: 100),
            runtime: DaemonRuntime(kind: .standalone, state: .ready),
            productVersion: "0.3.0",
            agent: DaemonAgent(backend: .pi, model: "openai/gpt-5"),
            activeWorkCount: 0
        )

        store.applyServerFrame(.shellSnapshot(latestSeq: 1, conversations: [conv], status: status, scheduledJobs: []))
        XCTAssertEqual(store.conversations.count, 1)
        XCTAssertEqual(store.daemonStatus?.productVersion, "0.3.0")

        store.selectedConversationId = "conv-1"
        let userMsg = ChatMessage(
            seq: 1,
            id: "m-1",
            conversationId: "conv-1",
            turnId: "t-1",
            role: .user,
            status: .completed,
            content: "안녕",
            createdAt: 1_700_000_001_000,
            updatedAt: 1_700_000_001_000
        )
        store.applyServerFrame(
            .threadSnapshot(
                conversationId: "conv-1",
                messages: [userMsg],
                hasMore: false,
                oldestSeq: 1,
                latestSeq: 1,
                activeTurn: nil
            )
        )
        XCTAssertEqual(store.messagesByConversation["conv-1"]?.count, 1)

        store.applyServerFrame(
            .threadEvent(
                conversationId: "conv-1",
                event: .turnStarted(conversationId: "conv-1", turnId: "t-1", assistantMessageId: "m-2")
            )
        )
        XCTAssertEqual(store.activeTurns["conv-1"]?.turnId, "t-1")

        store.applyServerFrame(
            .threadEvent(
                conversationId: "conv-1",
                event: .textDelta(conversationId: "conv-1", turnId: "t-1", messageId: "m-2", delta: "안녕")
            )
        )
        store.applyServerFrame(
            .threadEvent(
                conversationId: "conv-1",
                event: .textDelta(conversationId: "conv-1", turnId: "t-1", messageId: "m-2", delta: "하세요!")
            )
        )
        XCTAssertEqual(store.streamingTextByConversation["conv-1"], "안녕하세요!")

        store.applyServerFrame(
            .threadEvent(
                conversationId: "conv-1",
                event: .toolActivity(
                    conversationId: "conv-1",
                    turnId: "t-1",
                    toolCallId: "tc-1",
                    toolName: "Read",
                    status: .running,
                    summary: "Package.swift"
                )
            )
        )
        XCTAssertEqual(store.activeTurns["conv-1"]?.tools.count, 1)
        XCTAssertEqual(store.activeTurns["conv-1"]?.tools.first?.status, .running)

        store.applyServerFrame(
            .threadEvent(
                conversationId: "conv-1",
                event: .toolActivity(
                    conversationId: "conv-1",
                    turnId: "t-1",
                    toolCallId: "tc-1",
                    toolName: "Read",
                    status: .completed,
                    summary: "Package.swift"
                )
            )
        )
        XCTAssertEqual(store.activeTurns["conv-1"]?.tools.first?.status, .completed)

        let finalAssistant = ChatMessage(
            seq: 2,
            id: "m-2",
            conversationId: "conv-1",
            turnId: "t-1",
            role: .assistant,
            status: .completed,
            content: "안녕하세요!",
            createdAt: 1_700_000_002_000,
            updatedAt: 1_700_000_003_000
        )
        store.applyServerFrame(
            .threadEvent(
                conversationId: "conv-1",
                event: .turnCompleted(conversationId: "conv-1", turnId: "t-1", message: finalAssistant)
            )
        )
        XCTAssertNil(store.activeTurns["conv-1"])
        XCTAssertNil(store.streamingTextByConversation["conv-1"])
        XCTAssertEqual(store.messagesByConversation["conv-1"]?.count, 2)
        XCTAssertEqual(notifiedCompletion?.0, "conv-1")
        XCTAssertEqual(notifiedCompletion?.1, "안녕하세요!")

        store.applyServerFrame(
            .shellEvent(event: .conversationDeleted(conversationId: "conv-1"))
        )
        XCTAssertTrue(store.conversations.isEmpty)
        XCTAssertNil(store.selectedConversationId)
        XCTAssertNil(store.messagesByConversation["conv-1"])

        defaults.removePersistentDomain(forName: suiteName)
    }

    @MainActor
    func testAppStoreRejectsHostIdMismatch() async {
        let wrongHostIdentity = HostIdentity(
            protocolVersion: 1,
            hostId: "host-actual-wrong",
            hostname: "other.local",
            productVersion: "0.3.0",
            port: 4815
        )
        let client = MockHostClient(identity: wrongHostIdentity)
        let suiteName = "dev.ty91.sky.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let profileStore = SkyConnectionProfileStore(
            defaults: defaults,
            secretStore: InMemorySecretStore()
        )
        let store = SkyAppStore(client: client, profileStore: profileStore, localCache: nil)

        await store.connect(
            endpoint: "http://100.64.0.10:4815",
            token: "secret-token",
            expectedHostId: "host-expected"
        )

        if case .error(let message) = store.connectionState {
            XCTAssertTrue(message.contains("host-expected"))
            XCTAssertTrue(message.contains("host-actual-wrong"))
        } else {
            XCTFail("Expected error connection state on hostId mismatch, got \(store.connectionState)")
        }

        defaults.removePersistentDomain(forName: suiteName)
    }

    @MainActor
    func testAppStoreStopsReconnectingOnDeviceRevoked() async {
        let mockSession = MockWebSocketSession()
        let client = MockHostClient()
        client.webSocketFactory = { _, _, _ in mockSession }

        let suiteName = "dev.ty91.sky.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let profileStore = SkyConnectionProfileStore(
            defaults: defaults,
            secretStore: InMemorySecretStore()
        )
        let store = SkyAppStore(client: client, profileStore: profileStore, localCache: nil)

        await store.connect(
            endpoint: "http://127.0.0.1:4815",
            token: "token-1",
            expectedHostId: "host-1"
        )
        await mockSession.yield(
            .hello(
                protocolVersion: 1,
                hostId: "host-1",
                hostname: "mini.local",
                productVersion: "0.3.0",
                deviceId: "dev-1",
                latestSeq: 0
            )
        )
        await Task.yield()
        await mockSession.finish(reason: .deviceRevoked)

        for _ in 0..<20 {
            if store.connectionState == .revoked {
                break
            }
            try? await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(store.connectionState, .revoked)

        defaults.removePersistentDomain(forName: suiteName)
    }

    func testHostClientHTTPIdentityAndPairWithMockURLProtocol() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = SkyHostClient(session: session, webSocketConfiguration: config)

        MockURLProtocol.setHandler { request in
            let url = try XCTUnwrap(request.url)
            if url.path == "/v1/identity" && request.httpMethod == "GET" {
                let body = """
                {
                  "protocolVersion": 1,
                  "hostId": "host-mock",
                  "hostname": "mini.local",
                  "productVersion": "0.3.0",
                  "port": 4815,
                  "tailscaleIps": ["100.64.0.99"],
                  "magicDnsName": "mini.tailnet.ts.net"
                }
                """
                let response = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: nil,
                    headerFields: ["Content-Type": "application/json"]
                )!
                return (response, Data(body.utf8))
            }

            if url.path == "/v1/pair" && request.httpMethod == "POST" {
                let body = """
                {
                  "device": {
                    "id": "dev-42",
                    "name": "iPhone",
                    "platform": "ios",
                    "isLocal": false,
                    "createdAt": 1700000000000,
                    "lastSeenAt": null
                  },
                  "token": "bearer-xyz",
                  "hostId": "host-mock",
                  "hostname": "mini.local"
                }
                """
                let response = HTTPURLResponse(
                    url: url,
                    statusCode: 201,
                    httpVersion: nil,
                    headerFields: ["Content-Type": "application/json"]
                )!
                return (response, Data(body.utf8))
            }

            let notFound = HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!
            return (notFound, Data(#"{"error":{"code":"not_found"}}"#.utf8))
        }

        let baseURL = URL(string: "http://100.64.0.99:4815")!
        let identity = try await client.fetchIdentity(baseURL: baseURL)
        XCTAssertEqual(identity.hostId, "host-mock")
        XCTAssertEqual(identity.hostname, "mini.local")

        let paired = try await client.pair(
            baseURL: baseURL,
            code: "CODE-1",
            deviceName: "iPhone",
            platform: "ios"
        )
        XCTAssertEqual(paired.device.id, "dev-42")
        XCTAssertEqual(paired.token, "bearer-xyz")
        XCTAssertEqual(paired.hostId, "host-mock")

        do {
            _ = try await client.connectWebSocket(
                baseURL: baseURL,
                token: "bearer-xyz",
                expectedHostId: "host-different"
            )
            XCTFail("Expected hostIdentityMismatch error")
        } catch let error as SkyClientError {
            XCTAssertEqual(
                error,
                .hostIdentityMismatch(expected: "host-different", actual: "host-mock")
            )
        }
    }

    func testLocalCacheAndConnectionProfileStoreRoundTrip() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sky-cache-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let cache = SkyLocalCache(baseDirectory: tempDir)
        let conv = ConversationSummary(
            id: "c-1",
            title: "Cached",
            source: .app,
            createdAt: 1000,
            updatedAt: 2000
        )
        let msg = ChatMessage(
            seq: 1,
            id: "m-1",
            conversationId: "c-1",
            role: .user,
            status: .completed,
            content: "Hello",
            createdAt: 1500,
            updatedAt: 1500
        )
        await cache.save(hostId: "host/1", conversations: [conv], messagesByConversation: ["c-1": [msg]])
        let loaded = await cache.load(hostId: "host/1")
        XCTAssertEqual(loaded?.conversations, [conv])
        XCTAssertEqual(loaded?.messagesByConversation["c-1"], [msg])

        let suiteName = "dev.ty91.sky.profile.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = SkyConnectionProfileStore(
            defaults: defaults,
            secretStore: InMemorySecretStore()
        )
        let profile = SkyConnectionProfile(
            endpoint: "http://100.64.0.10:4815",
            hostId: "host-1",
            hostname: "mini.local",
            deviceId: "dev-1"
        )
        try store.save(profile: profile, token: "tok-123")
        let credentials = try store.loadCredentials()
        XCTAssertEqual(credentials?.profile, profile)
        XCTAssertEqual(credentials?.token, "tok-123")

        try store.clear()
        XCTAssertNil(try store.loadCredentials())
    }

    func testConnectionProfileStoreMultipleProfiles() throws {
        let suiteName = "dev.ty91.sky.profiles.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = SkyConnectionProfileStore(
            defaults: defaults,
            secretStore: InMemorySecretStore()
        )
        let first = SkyConnectionProfile(
            endpoint: "http://100.64.0.10:4815",
            hostId: "host-1",
            hostname: "mini.local",
            deviceId: "dev-1",
            tokenKey: "sky.host.bearerToken.host-1"
        )
        let second = SkyConnectionProfile(
            endpoint: "http://100.64.0.20:4815",
            hostId: "host-2",
            hostname: "studio.local",
            deviceId: "dev-2",
            tokenKey: "sky.host.bearerToken.host-2"
        )

        try store.saveProfile(first, token: "tok-1", makeActive: true)
        try store.saveProfile(second, token: "tok-2", makeActive: true)

        XCTAssertEqual(store.loadAllProfiles().count, 2)
        XCTAssertEqual(store.loadProfile(), second)
        XCTAssertEqual(try store.loadToken(for: first), "tok-1")
        XCTAssertEqual(try store.loadToken(for: second), "tok-2")

        try store.activateProfile(first)
        XCTAssertEqual(store.loadProfile(), first)

        try store.removeProfile(id: first.id)
        XCTAssertEqual(store.loadAllProfiles(), [second])
        XCTAssertEqual(store.loadProfile(), second)
        XCTAssertNil(try store.loadToken(for: first))
    }

    @MainActor
    func testAppStoreQueueAndSteerTransitions() async throws {
        let recordedCommands = MockCommandRecorder()
        let session = MockWebSocketSession { command, payload in
            await recordedCommands.record(command: command, payload: payload)
            switch command {
            case "send_message":
                let mode = payload["mode"]
                if mode == .string("queue") {
                    return .object([
                        "deduplicated": .bool(false),
                        "queued": .bool(true),
                        "queuedMessage": .object([
                            "id": .string("q-1"),
                            "conversationId": .string("conv-1"),
                            "text": payload["text"] ?? .string(""),
                            "attachments": .array([]),
                            "createdAt": .int(1_700_000_010_000),
                        ]),
                    ])
                }
                return .object([
                    "deduplicated": .bool(false),
                    "queued": .bool(false),
                    "userMessage": .object([
                        "seq": .int(3),
                        "id": .string("msg-3"),
                        "conversationId": .string("conv-1"),
                        "turnId": .string("turn-2"),
                        "role": .string("user"),
                        "status": .string("completed"),
                        "content": payload["text"] ?? .string(""),
                        "createdAt": .int(1_700_000_020_000),
                        "updatedAt": .int(1_700_000_020_000),
                        "attachments": .array([]),
                    ]),
                    "assistantMessageId": .string("msg-4"),
                    "turnId": .string("turn-2"),
                ])
            case "update_queued_message":
                return .object([
                    "queuedMessage": .object([
                        "id": .string("q-1"),
                        "conversationId": .string("conv-1"),
                        "text": payload["text"] ?? .string(""),
                        "attachments": .array([]),
                        "createdAt": .int(1_700_000_010_000),
                    ]),
                ])
            case "cancel_queued_message":
                return .object(["cancelled": .bool(true)])
            default:
                return .object([:])
            }
        }
        let client = MockHostClient()
        client.webSocketFactory = { _, _, _ in session }
        let store = SkyAppStore(client: client, localCache: nil)

        await store.connect(endpoint: "http://127.0.0.1:4815", token: "tok-1")
        await session.yield(.hello(
            protocolVersion: 1,
            hostId: "host-1",
            hostname: "mini.local",
            productVersion: "0.3.0",
            deviceId: "dev-1",
            latestSeq: 2
        ))
        try await Task.sleep(for: .milliseconds(30))

        store.applyServerFrame(.threadEvent(
            conversationId: "conv-1",
            event: .turnStarted(conversationId: "conv-1", turnId: "turn-1", assistantMessageId: "msg-2")
        ))
        store.applyServerFrame(.threadEvent(
            conversationId: "conv-1",
            event: .textDelta(conversationId: "conv-1", turnId: "turn-1", messageId: "msg-2", delta: "이전 응답")
        ))
        XCTAssertEqual(store.streamingTextByConversation["conv-1"], "이전 응답")

        await store.sendMessage(conversationId: "conv-1", text: "대기 메시지", mode: .queue)
        XCTAssertEqual(store.queuedMessagesByConversation["conv-1"]?.map(\.text), ["대기 메시지"])

        _ = await store.updateQueuedMessage(conversationId: "conv-1", queuedMessageId: "q-1", text: "수정된 대기 메시지")
        XCTAssertEqual(store.queuedMessagesByConversation["conv-1"]?.map(\.text), ["수정된 대기 메시지"])

        await store.sendMessage(conversationId: "conv-1", text: "끼어들기", mode: .steer)
        store.applyServerFrame(.threadEvent(
            conversationId: "conv-1",
            event: .turnStarted(conversationId: "conv-1", turnId: "turn-2", assistantMessageId: "msg-4")
        ))
        XCTAssertEqual(store.activeTurns["conv-1"]?.turnId, "turn-2")
        XCTAssertEqual(store.streamingTextByConversation["conv-1"], "")

        store.applyServerFrame(.threadEvent(
            conversationId: "conv-1",
            event: .turnInterrupted(conversationId: "conv-1", turnId: "turn-1", messageId: "msg-2")
        ))
        XCTAssertEqual(store.activeTurns["conv-1"]?.turnId, "turn-2")

        store.applyServerFrame(.threadEvent(
            conversationId: "conv-1",
            event: .textDelta(conversationId: "conv-1", turnId: "turn-2", messageId: "msg-4", delta: "새 응답")
        ))
        XCTAssertEqual(store.streamingTextByConversation["conv-1"], "새 응답")

        await store.cancelQueuedMessage(conversationId: "conv-1", queuedMessageId: "q-1")
        XCTAssertNil(store.queuedMessagesByConversation["conv-1"])

        let commands = await recordedCommands.all()
        XCTAssertEqual(commands.map(\.0), ["send_message", "update_queued_message", "send_message", "cancel_queued_message"])
        XCTAssertEqual(commands[0].1["mode"], .string("queue"))
        XCTAssertEqual(commands[2].1["mode"], .string("steer"))
    }
}

private actor MockCommandRecorder {
    private var entries: [(String, [String: JSONValue])] = []

    func record(command: String, payload: [String: JSONValue]) {
        entries.append((command, payload))
    }

    func all() -> [(String, [String: JSONValue])] {
        entries
    }
}
