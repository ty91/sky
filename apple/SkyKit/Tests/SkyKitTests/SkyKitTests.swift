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
        guard case .shellSnapshot(let seq, let convs, let status, let jobs, let mainConv, let sideChats, let activeTasks) = shellFrame else {
            return XCTFail("Expected shellSnapshot")
        }
        XCTAssertEqual(seq, 42)
        XCTAssertEqual(convs.count, 1)
        XCTAssertEqual(convs[0].source, .slackDM)
        XCTAssertEqual(convs[0].kind, .side)
        XCTAssertEqual(convs[0].memoryPolicy, .exclude)
        XCTAssertNil(convs[0].parentMessageId)
        XCTAssertNil(convs[0].pinnedAt)
        XCTAssertNil(convs[0].activeSegment)
        XCTAssertEqual(convs[0].unreadCount, 2)
        XCTAssertEqual(convs[0].activeTurn?.tools.first?.toolName, "Bash")
        XCTAssertEqual(status.agent.backend, .pi)
        XCTAssertEqual(jobs.first?.kind, .cron)
        XCTAssertNil(mainConv)
        XCTAssertNil(sideChats)
        XCTAssertNil(activeTasks)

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

    func testAgentBackendAgyAcpCodableRoundTrip() throws {
        let encodedBackend = try encoder.encode(AgentBackend.agyAcp)
        XCTAssertEqual(String(data: encodedBackend, encoding: .utf8), "\"agy-acp\"")

        let decodedBackend = try decoder.decode(AgentBackend.self, from: encodedBackend)
        XCTAssertEqual(decodedBackend, .agyAcp)

        let agent = DaemonAgent(backend: .agyAcp, model: "antigravity/gemini-4-neon")
        let encodedAgent = try encoder.encode(agent)
        let decodedAgent = try decoder.decode(DaemonAgent.self, from: encodedAgent)
        XCTAssertEqual(decodedAgent, agent)

        let patch = SettingsPatch(
            agentBackend: .agyAcp,
            model: "antigravity/gemini-4-neon"
        )
        let encodedPatch = try encoder.encode(patch)
        let patchObject = try JSONSerialization.jsonObject(with: encodedPatch) as? [String: Any]
        XCTAssertEqual(patchObject?["agentBackend"] as? String, "agy-acp")
        XCTAssertEqual(patchObject?["model"] as? String, "antigravity/gemini-4-neon")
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

    func testDecodeV7ShellSnapshotAndModels() throws {
        let shellSnapshotJSON = """
        {
          "type": "shell_snapshot",
          "latestSeq": 88,
          "mainConversation": {
            "id": "main",
            "title": "Main",
            "source": "app",
            "kind": "main",
            "memoryPolicy": "include",
            "lastReadSeq": 80,
            "links": [],
            "createdAt": 1700000000000,
            "updatedAt": 1700000088000,
            "lastMessageAt": 1700000088000,
            "messageCount": 40,
            "latestSeq": 88,
            "unreadCount": 1,
            "activeSegment": {
              "id": "seg-3",
              "segmentIndex": 3,
              "turnCount": 14,
              "lastInputTokens": 20000,
              "lastCacheReadTokens": 15000,
              "lastCacheWriteTokens": 1200,
              "startedAt": 1700000010000,
              "lastTurnAt": 1700000088000
            }
          },
          "sideChats": [
            {
              "id": "side-1",
              "title": "SwiftUI Layout",
              "source": "app",
              "kind": "side",
              "memoryPolicy": "exclude",
              "parentMessageId": "msg-55",
              "pinnedAt": 1700000050000,
              "lastReadSeq": 5,
              "links": [],
              "createdAt": 1700000020000,
              "updatedAt": 1700000060000,
              "messageCount": 6,
              "latestSeq": 6,
              "unreadCount": 1
            }
          ],
          "conversations": [
            {
              "id": "main",
              "title": "Main",
              "source": "app",
              "kind": "main",
              "memoryPolicy": "include",
              "lastReadSeq": 80,
              "links": [],
              "createdAt": 1700000000000,
              "updatedAt": 1700000088000,
              "lastMessageAt": 1700000088000,
              "messageCount": 40,
              "latestSeq": 88,
              "unreadCount": 1,
              "activeSegment": {
                "id": "seg-3",
                "segmentIndex": 3,
                "turnCount": 14,
                "lastInputTokens": 20000,
                "lastCacheReadTokens": 15000,
                "lastCacheWriteTokens": 1200,
                "startedAt": 1700000010000,
                "lastTurnAt": 1700000088000
              }
            },
            {
              "id": "side-1",
              "title": "SwiftUI Layout",
              "source": "app",
              "kind": "side",
              "memoryPolicy": "exclude",
              "parentMessageId": "msg-55",
              "pinnedAt": 1700000050000,
              "lastReadSeq": 5,
              "links": [],
              "createdAt": 1700000020000,
              "updatedAt": 1700000060000,
              "messageCount": 6,
              "latestSeq": 6,
              "unreadCount": 1
            }
          ],
          "activeTasks": [
            {
              "id": "task-1",
              "title": "Deep codebase audit",
              "status": "running",
              "sourceConversationId": "main",
              "startedAt": 1700000070000,
              "summary": "Scanning SkyKit"
            }
          ],
          "status": {
            "instanceId": "inst-1",
            "supervision": { "mode": "launchd" },
            "process": {
              "pid": 200,
              "state": "running",
              "startedAt": "2026-12-20T00:00:00.000Z",
              "uptimeMs": 60000
            },
            "runtime": { "kind": "standalone", "state": "ready" },
            "productVersion": "0.7.0",
            "agent": { "backend": "claude-agent-sdk", "model": "anthropic/claude-opus-4-6" },
            "activeWorkCount": 1,
            "recentErrors": []
          },
          "scheduledJobs": []
        }
        """

        let frame = try decoder.decode(SkyServerFrame.self, from: Data(shellSnapshotJSON.utf8))
        guard case .shellSnapshot(
            let seq,
            let conversations,
            _,
            _,
            let mainConversation,
            let sideChats,
            let activeTasks
        ) = frame else {
            return XCTFail("Expected v7 shellSnapshot")
        }

        XCTAssertEqual(seq, 88)
        XCTAssertEqual(conversations.count, 2)
        XCTAssertEqual(mainConversation?.id, "main")
        XCTAssertEqual(mainConversation?.kind, .main)
        XCTAssertEqual(mainConversation?.memoryPolicy, .include)
        XCTAssertEqual(mainConversation?.activeSegment?.id, "seg-3")
        XCTAssertEqual(mainConversation?.activeSegment?.segmentIndex, 3)
        XCTAssertEqual(mainConversation?.activeSegment?.turnCount, 14)
        XCTAssertEqual(mainConversation?.activeSegment?.cacheHitRate ?? -1, 0.75, accuracy: 0.0001)

        let zeroTokenSegment = ActiveSegmentSummary(
            id: "seg-0",
            segmentIndex: 0,
            turnCount: 0,
            lastInputTokens: 0,
            lastCacheReadTokens: 0,
            lastCacheWriteTokens: 0,
            startedAt: 1700000000000
        )
        XCTAssertNil(zeroTokenSegment.cacheHitRate)

        XCTAssertEqual(sideChats?.count, 1)
        XCTAssertEqual(sideChats?.first?.parentMessageId, "msg-55")
        XCTAssertEqual(sideChats?.first?.pinnedAt, 1700000050000)
        XCTAssertEqual(activeTasks?.count, 1)
        XCTAssertEqual(activeTasks?.first?.status, .running)
        XCTAssertEqual(activeTasks?.first?.sourceConversationId, "main")

        let promotedMessageJSON = """
        {
          "seq": 89,
          "id": "msg-promoted",
          "conversationId": "main",
          "role": "assistant",
          "origin": "promoted",
          "status": "completed",
          "content": "[Promoted from side chat]",
          "createdAt": 1700000090000,
          "updatedAt": 1700000090000,
          "attachments": []
        }
        """
        let promotedMessage = try decoder.decode(ChatMessage.self, from: Data(promotedMessageJSON.utf8))
        XCTAssertEqual(promotedMessage.origin, .promoted)

        let taskUpdatedFrameJSON = """
        {
          "type": "shell_event",
          "event": {
            "type": "task_updated",
            "task": {
              "id": "task-1",
              "title": "Deep codebase audit",
              "status": "completed",
              "sourceConversationId": "main",
              "startedAt": 1700000070000,
              "completedAt": 1700000095000,
              "summary": "All checks passed",
              "spillPath": "memory/tasks/task-1.md"
            }
          }
        }
        """
        let taskEventFrame = try decoder.decode(SkyServerFrame.self, from: Data(taskUpdatedFrameJSON.utf8))
        guard case .shellEvent(.taskUpdated(let task)) = taskEventFrame else {
            return XCTFail("Expected taskUpdated shell event")
        }
        XCTAssertEqual(task.status, .completed)
        XCTAssertEqual(task.spillPath, "memory/tasks/task-1.md")
    }

    func testLocalCacheDecodesLegacyV6Snapshot() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sky-cache-legacy-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)

        let legacyJSON = """
        {
          "conversations": [
            {
              "id": "legacy-1",
              "title": "Old Chat",
              "source": "app",
              "lastReadSeq": 2,
              "links": [],
              "createdAt": 1700000000000,
              "updatedAt": 1700000005000,
              "messageCount": 2,
              "latestSeq": 2,
              "unreadCount": 0
            }
          ],
          "messagesByConversation": {
            "legacy-1": [
              {
                "seq": 1,
                "id": "m-1",
                "conversationId": "legacy-1",
                "role": "user",
                "status": "completed",
                "content": "hi",
                "createdAt": 1700000001000,
                "updatedAt": 1700000001000
              }
            ]
          },
          "updatedAt": 1000
        }
        """
        let fileURL = tempDir.appendingPathComponent("host-legacy.json")
        try Data(legacyJSON.utf8).write(to: fileURL)

        let cache = SkyLocalCache(baseDirectory: tempDir)
        let loaded = await cache.load(hostId: "host-legacy")
        XCTAssertEqual(loaded?.conversations.count, 1)
        XCTAssertEqual(loaded?.conversations.first?.kind, .side)
        XCTAssertEqual(loaded?.conversations.first?.memoryPolicy, .exclude)
        XCTAssertNil(loaded?.conversations.first?.activeSegment)
        XCTAssertNil(loaded?.messagesByConversation["legacy-1"]?.first?.origin)
    }

    @MainActor
    func testAppStoreMainThreadAutoSubscribeAndSideChatLifecycle() async throws {
        let session = MockWebSocketSession()
        let client = MockHostClient()
        client.webSocketFactory = { _, _, _ in session }
        let store = SkyAppStore(client: client, localCache: nil)

        await store.connect(endpoint: "http://127.0.0.1:4815", token: "tok-1")
        await session.yield(.hello(
            protocolVersion: 1,
            hostId: "host-1",
            hostname: "mini.local",
            productVersion: "0.7.0",
            deviceId: "dev-1",
            latestSeq: 10
        ))

        let mainConv = ConversationSummary(
            id: "main",
            title: "Main",
            source: .app,
            kind: .main,
            memoryPolicy: .include,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_010_000,
            latestSeq: 10
        )
        let sideConv = ConversationSummary(
            id: "side-1",
            title: "Side Investigation",
            source: .app,
            kind: .side,
            memoryPolicy: .exclude,
            createdAt: 1_700_000_001_000,
            updatedAt: 1_700_000_005_000,
            latestSeq: 2
        )
        let status = DaemonStatus(
            instanceId: "inst-1",
            supervision: DaemonSupervision(mode: .foreground),
            process: DaemonProcess(pid: 1, state: .running, startedAt: "2026-12-20T00:00:00Z", uptimeMs: 100),
            runtime: DaemonRuntime(kind: .standalone, state: .ready),
            productVersion: "0.7.0",
            agent: DaemonAgent(backend: .claudeAgentSDK, model: "anthropic/claude-opus-4-6"),
            activeWorkCount: 0
        )

        await session.yield(.shellSnapshot(
            latestSeq: 10,
            conversations: [mainConv, sideConv],
            status: status,
            scheduledJobs: [],
            mainConversation: mainConv,
            sideChats: [sideConv],
            activeTasks: []
        ))
        try await Task.sleep(for: .milliseconds(40))

        XCTAssertEqual(store.mainConversationId, "main")
        XCTAssertEqual(store.mainConversation?.id, "main")
        XCTAssertEqual(store.selectedConversationId, "main")

        await store.selectConversation("side-1")
        XCTAssertEqual(store.selectedConversationId, "side-1")

        await store.unsubscribeSideChat(conversationId: "main")
        await store.unsubscribeSideChat(conversationId: "side-1")

        let sentFrames = await session.sentFrames
        let subscribedMain = sentFrames.contains { frame in
            if case .subscribeThread(let id, _, _) = frame { return id == "main" }
            return false
        }
        let subscribedSide = sentFrames.contains { frame in
            if case .subscribeThread(let id, _, _) = frame { return id == "side-1" }
            return false
        }
        let unsubscribedMain = sentFrames.contains { frame in
            if case .unsubscribeThread(let id) = frame { return id == "main" }
            return false
        }
        let unsubscribedSide = sentFrames.contains { frame in
            if case .unsubscribeThread(let id) = frame { return id == "side-1" }
            return false
        }

        XCTAssertTrue(subscribedMain)
        XCTAssertTrue(subscribedSide)
        XCTAssertFalse(unsubscribedMain)
        XCTAssertTrue(unsubscribedSide)
    }

    @MainActor
    func testAppStoreV7CommandsAndTaskUpdates() async throws {
        let recorder = MockCommandRecorder()
        let session = MockWebSocketSession { command, payload in
            await recorder.record(command: command, payload: payload)
            switch command {
            case "create_side_chat":
                return .object([
                    "id": .string("side-new"),
                    "title": payload["title"] ?? .string("New Side"),
                    "source": .string("app"),
                    "kind": .string("side"),
                    "memoryPolicy": payload["memoryPolicy"] ?? .string("exclude"),
                    "parentMessageId": payload["parentMessageId"] ?? .null,
                    "pinnedAt": payload["pinned"] == .bool(true) ? .double(1_700_000_100_000) : .null,
                    "lastReadSeq": .int(0),
                    "links": .array([]),
                    "createdAt": .int(1_700_000_100_000),
                    "updatedAt": .int(1_700_000_100_000),
                    "messageCount": .int(0),
                    "latestSeq": .int(0),
                    "unreadCount": .int(0),
                ])
            case "update_conversation":
                let archived = payload["archived"] == .bool(true)
                let pinned = payload["pinned"] == .bool(true)
                let memoryPolicy = payload["memoryPolicy"] ?? .string("exclude")
                return .object([
                    "id": payload["conversationId"] ?? .string("side-new"),
                    "title": .string("New Side"),
                    "source": .string("app"),
                    "kind": .string("side"),
                    "memoryPolicy": memoryPolicy,
                    "pinnedAt": pinned ? .double(1_700_000_200_000) : .null,
                    "archivedAt": archived ? .int(1_700_000_300_000) : .null,
                    "lastReadSeq": .int(0),
                    "links": .array([]),
                    "createdAt": .int(1_700_000_100_000),
                    "updatedAt": .int(1_700_000_300_000),
                    "messageCount": .int(0),
                    "latestSeq": .int(0),
                    "unreadCount": .int(0),
                ])
            case "promote_side_chat":
                return .object([
                    "mainMessage": .object([
                        "seq": .int(15),
                        "id": .string("msg-promoted-1"),
                        "conversationId": .string("main"),
                        "role": .string("assistant"),
                        "origin": .string("promoted"),
                        "status": .string("completed"),
                        "content": .string("[Promoted] Decision locked"),
                        "createdAt": .int(1_700_000_400_000),
                        "updatedAt": .int(1_700_000_400_000),
                        "attachments": .array([]),
                    ]),
                    "delta": .object([
                        "id": .string("delta-1"),
                        "kind": .string("side_chat_promoted"),
                        "sourceId": .string("side-new"),
                        "summary": .string("Decision locked"),
                        "createdAt": .double(1_700_000_400_000),
                    ]),
                ])
            case "rollover_main_segment":
                return .object([
                    "rolledOver": .bool(true),
                    "closedSegment": .object([
                        "id": .string("seg-1"),
                        "conversationId": .string("main"),
                        "segmentIndex": .int(1),
                        "backend": .string("claude-agent-sdk"),
                        "sessionId": .string("sess-1"),
                        "model": .string("anthropic/claude-opus-4-6"),
                        "status": .string("rolled_over"),
                        "startSeq": .int(1),
                        "endSeq": .int(15),
                        "turnCount": .int(8),
                        "lastInputTokens": .int(12000),
                        "lastCacheReadTokens": .int(9000),
                        "lastCacheWriteTokens": .int(500),
                        "createdAt": .double(1_700_000_000_000),
                        "closedAt": .double(1_700_000_500_000),
                    ]),
                ])
            case "get_memory_overview":
                return .object([
                    "coreMemory": .object([
                        "relativePath": .string("MEMORY.md"),
                        "status": .string("available"),
                        "sizeBytes": .int(128),
                        "modifiedAt": .string("2026-12-20T00:00:00.000Z"),
                        "content": .string("# Core Memory"),
                    ]),
                    "workingState": .object([
                        "relativePath": .string("memory/_working.md"),
                        "status": .string("available"),
                        "sizeBytes": .int(64),
                        "modifiedAt": .string("2026-12-20T01:00:00.000Z"),
                        "content": .string("# Working"),
                    ]),
                    "dailyEpisodes": .array([
                        .object([
                            "key": .string("2026-12-20"),
                            "relativePath": .string("memory/episodes/daily/2026-12-20.md"),
                            "title": .string("Sky Redesign"),
                            "date": .string("2026-12-20"),
                            "preview": .string("Shipped v7 protocol"),
                            "sizeBytes": .int(512),
                            "modifiedAt": .string("2026-12-20T02:00:00.000Z"),
                        ]),
                    ]),
                    "weeklyEpisodes": .array([]),
                    "monthlyEpisodes": .array([]),
                ])
            case "get_memory_file":
                return .object([
                    "relativePath": payload["path"] ?? .string("memory/episodes/daily/2026-12-20.md"),
                    "status": .string("available"),
                    "sizeBytes": .int(512),
                    "modifiedAt": .string("2026-12-20T02:00:00.000Z"),
                    "content": .string("# Sky Redesign\nShipped v7 protocol"),
                ])
            case "search_messages":
                return .object([
                    "results": .array([
                        .object([
                            "message": .object([
                                "seq": .int(15),
                                "id": .string("msg-promoted-1"),
                                "conversationId": .string("main"),
                                "role": .string("assistant"),
                                "origin": .string("promoted"),
                                "status": .string("completed"),
                                "content": .string("[Promoted] Decision locked"),
                                "createdAt": .int(1_700_000_400_000),
                                "updatedAt": .int(1_700_000_400_000),
                                "attachments": .array([]),
                            ]),
                            "conversationId": .string("main"),
                            "conversationKind": .string("main"),
                            "conversationTitle": .string("Main"),
                            "snippet": .string("Decision locked"),
                        ]),
                    ]),
                ])
            case "cancel_background_task":
                return .object([
                    "taskId": payload["taskId"] ?? .string("task-1"),
                    "cancelled": .bool(true),
                ])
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
            productVersion: "0.7.0",
            deviceId: "dev-1",
            latestSeq: 10
        ))
        try await Task.sleep(for: .milliseconds(30))

        let created = await store.createSideChat(
            title: "Architecture Side",
            parentMessageId: "msg-10",
            memoryPolicy: .include,
            pinned: true
        )
        XCTAssertEqual(created?.id, "side-new")
        XCTAssertEqual(store.activeSideChats.map(\.id), ["side-new"])

        await store.setConversationPinned("side-new", pinned: true)
        await store.setConversationMemoryPolicy("side-new", policy: .exclude)

        let promoted = await store.promoteSideChatToMain("side-new", summary: "Decision locked")
        XCTAssertEqual(promoted?.id, "msg-promoted-1")
        XCTAssertEqual(promoted?.origin, .promoted)
        XCTAssertEqual(store.messagesByConversation["main"]?.last?.id, "msg-promoted-1")

        await store.settleSideChat("side-new")
        XCTAssertEqual(store.lastSettledSideChat?.id, "side-new")
        XCTAssertTrue(store.activeSideChats.isEmpty)

        await store.undoLastSettleSideChat()
        XCTAssertNil(store.lastSettledSideChat)
        XCTAssertEqual(store.activeSideChats.map(\.id), ["side-new"])

        let rolledOver = await store.rolloverMainSegment()
        XCTAssertTrue(rolledOver)

        await store.refreshMemoryOverview()
        XCTAssertEqual(store.memoryOverview?.coreMemory.relativePath, "MEMORY.md")
        XCTAssertEqual(store.memoryOverview?.dailyEpisodes.count, 1)

        let doc = await store.loadMemoryFile(path: "memory/episodes/daily/2026-12-20.md")
        XCTAssertEqual(doc?.status, .available)
        XCTAssertEqual(store.openedMemoryDocument?.relativePath, "memory/episodes/daily/2026-12-20.md")

        await store.searchMessages(query: "Decision", scope: .main, limit: 10)
        XCTAssertFalse(store.isSearchingMessages)
        XCTAssertEqual(store.messageSearchResults.count, 1)
        XCTAssertEqual(store.messageSearchResults.first?.conversationKind, .main)

        store.clearMessageSearch()
        XCTAssertTrue(store.messageSearchResults.isEmpty)

        for idx in 1...25 {
            store.applyServerFrame(.shellEvent(event: .taskUpdated(BackgroundTaskSummary(
                id: "task-\(idx)",
                title: "Task \(idx)",
                status: idx == 25 ? .running : .completed,
                sourceConversationId: "main",
                startedAt: Double(1_700_000_000_000 + idx * 1000)
            ))))
        }
        XCTAssertEqual(store.activeTasks.count, 20)
        XCTAssertEqual(store.activeTasks.first?.id, "task-25")
        XCTAssertEqual(store.activeTasks.last?.id, "task-6")
        XCTAssertEqual(store.runningBackgroundTasks.map(\.id), ["task-25"])

        let cancelled = await store.cancelBackgroundTask("task-25")
        XCTAssertTrue(cancelled)

        let recorded = await recorder.all()
        XCTAssertEqual(
            recorded.map(\.0),
            [
                "create_side_chat",
                "update_conversation",
                "update_conversation",
                "promote_side_chat",
                "update_conversation",
                "update_conversation",
                "rollover_main_segment",
                "get_memory_overview",
                "get_memory_file",
                "search_messages",
                "cancel_background_task",
            ]
        )
    }

    @MainActor
    func testForegroundWakeupPreservesMainChatMessagesWithoutDuplicateSubscribe() async throws {
        let session = MockWebSocketSession()
        let client = MockHostClient()
        client.webSocketFactory = { _, _, _ in session }
        let store = SkyAppStore(client: client, localCache: nil)

        await store.connect(endpoint: "http://127.0.0.1:4815", token: "tok-1")
        await session.yield(.hello(
            protocolVersion: 1,
            hostId: "host-1",
            hostname: "mini.local",
            productVersion: "0.7.0",
            deviceId: "dev-1",
            latestSeq: 2
        ))

        let mainConv = ConversationSummary(
            id: "main",
            title: "Main",
            source: .app,
            kind: .main,
            memoryPolicy: .include,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_002_000,
            latestSeq: 2
        )
        let status = DaemonStatus(
            instanceId: "inst-1",
            supervision: DaemonSupervision(mode: .foreground),
            process: DaemonProcess(pid: 1, state: .running, startedAt: "2026-12-20T00:00:00Z", uptimeMs: 100),
            runtime: DaemonRuntime(kind: .standalone, state: .ready),
            productVersion: "0.7.0",
            agent: DaemonAgent(backend: .claudeAgentSDK, model: "anthropic/claude-opus-4-6"),
            activeWorkCount: 0
        )

        await session.yield(.shellSnapshot(
            latestSeq: 2,
            conversations: [mainConv],
            status: status,
            scheduledJobs: [],
            mainConversation: mainConv,
            sideChats: [],
            activeTasks: []
        ))
        try await Task.sleep(for: .milliseconds(40))

        let msg1 = ChatMessage(
            seq: 1,
            id: "m-1",
            conversationId: "main",
            role: .user,
            status: .completed,
            content: "안녕",
            createdAt: 1_700_000_001_000,
            updatedAt: 1_700_000_001_000
        )
        let msg2 = ChatMessage(
            seq: 2,
            id: "m-2",
            conversationId: "main",
            role: .assistant,
            status: .completed,
            content: "안녕하세요",
            createdAt: 1_700_000_002_000,
            updatedAt: 1_700_000_002_000
        )
        await session.yield(.threadSnapshot(
            conversationId: "main",
            messages: [msg1, msg2],
            hasMore: true,
            oldestSeq: 1,
            latestSeq: 2,
            activeTurn: nil
        ))
        try await Task.sleep(for: .milliseconds(40))

        XCTAssertEqual(store.messagesByConversation["main"]?.map(\.id), ["m-1", "m-2"])
        XCTAssertEqual(store.hasMoreByConversation["main"], true)
        XCTAssertEqual(store.oldestSeqByConversation["main"], 1)

        let initialSubscribes = await session.sentFrames.filter { frame in
            if case .subscribeThread(let id, _, _) = frame { return id == "main" }
            return false
        }.count
        XCTAssertEqual(initialSubscribes, 1)

        for cycle in 1...3 {
            await store.handleForegroundWakeup()
            await session.yield(.shellSnapshot(
                latestSeq: 2,
                conversations: [mainConv],
                status: status,
                scheduledJobs: [],
                mainConversation: mainConv,
                sideChats: [],
                activeTasks: []
            ))
            await session.yield(.threadSnapshot(
                conversationId: "main",
                messages: [],
                hasMore: false,
                oldestSeq: nil,
                latestSeq: nil,
                activeTurn: nil
            ))
            try await Task.sleep(for: .milliseconds(40))

            XCTAssertEqual(
                store.messagesByConversation["main"]?.map(\.id),
                ["m-1", "m-2"],
                "Cycle \(cycle) should preserve existing messages"
            )
            XCTAssertEqual(store.hasMoreByConversation["main"], true)
            XCTAssertEqual(store.oldestSeqByConversation["main"], 1)

            let totalSubscribes = await session.sentFrames.filter { frame in
                if case .subscribeThread(let id, _, _) = frame { return id == "main" }
                return false
            }.count
            XCTAssertEqual(totalSubscribes, 1 + cycle)
        }
    }

    @MainActor
    func testReconnectingClearsTheConnectionError() async throws {
        let first = MockWebSocketSession()
        let second = MockWebSocketSession()
        let client = MockHostClient()
        client.webSocketFactory = { _, _, _ in first }
        let store = SkyAppStore(client: client, localCache: nil)
        let hello = SkyServerFrame.hello(
            protocolVersion: 1,
            hostId: "host-1",
            hostname: "mini.local",
            productVersion: "0.7.0",
            deviceId: "dev-1",
            latestSeq: 0
        )

        await store.connect(endpoint: "http://127.0.0.1:4815", token: "tok-1")
        await first.yield(hello)
        try await Task.sleep(for: .milliseconds(30))
        client.webSocketFactory = { _, _, _ in second }
        await first.finish(reason: .networkError("offline"))
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(store.lastError, "offline")

        try await Task.sleep(for: .milliseconds(900))
        await second.yield(hello)
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertTrue(store.isConnected)
        XCTAssertNil(store.lastError)
    }

    @MainActor
    func testOverlappingDeltaThreadSubscriptionsPreserveMessages() async throws {
        let session = MockWebSocketSession()
        let client = MockHostClient()
        client.webSocketFactory = { _, _, _ in session }
        let store = SkyAppStore(client: client, localCache: nil)

        await store.connect(endpoint: "http://127.0.0.1:4815", token: "tok-1")
        await session.yield(.hello(
            protocolVersion: 1,
            hostId: "host-1",
            hostname: "mini.local",
            productVersion: "0.7.0",
            deviceId: "dev-1",
            latestSeq: 2
        ))
        try await Task.sleep(for: .milliseconds(30))

        let msg1 = ChatMessage(
            seq: 1,
            id: "m-1",
            conversationId: "main",
            role: .user,
            status: .completed,
            content: "첫 메시지",
            createdAt: 1_700_000_001_000,
            updatedAt: 1_700_000_001_000
        )
        store.applyServerFrame(.threadSnapshot(
            conversationId: "main",
            messages: [msg1],
            hasMore: true,
            oldestSeq: 1,
            latestSeq: 1,
            activeTurn: nil
        ))
        XCTAssertEqual(store.messagesByConversation["main"]?.map(\.id), ["m-1"])

        await store.subscribeThread(conversationId: "main")
        await store.subscribeThread(conversationId: "main")

        store.applyServerFrame(.threadSnapshot(
            conversationId: "main",
            messages: [],
            hasMore: false,
            oldestSeq: nil,
            latestSeq: nil,
            activeTurn: nil
        ))
        store.applyServerFrame(.threadSnapshot(
            conversationId: "main",
            messages: [],
            hasMore: false,
            oldestSeq: nil,
            latestSeq: nil,
            activeTurn: nil
        ))

        XCTAssertEqual(store.messagesByConversation["main"]?.map(\.id), ["m-1"])
        XCTAssertEqual(store.hasMoreByConversation["main"], true)
        XCTAssertEqual(store.oldestSeqByConversation["main"], 1)
    }

    @MainActor
    func testRefreshPromptsDecodesWorkingAndUnknownPromptRoles() async throws {
        let session = MockWebSocketSession { command, _ in
            guard command == "get_prompts" else {
                return .object([:])
            }
            return .object([
                "maxContentBytes": .int(262_144),
                "prompts": .array([
                    .object([
                        "role": .string("soul"),
                        "filename": .string("SOUL.md"),
                        "status": .string("available"),
                        "entry": .object([
                            "exists": .bool(true),
                            "type": .string("file"),
                            "modifiedAt": .string("2026-12-20T00:00:00.000Z"),
                        ]),
                        "target": .object([
                            "state": .string("file"),
                            "sizeBytes": .int(10),
                            "modifiedAt": .string("2026-12-20T00:00:00.000Z"),
                        ]),
                        "content": .string("# Soul"),
                    ]),
                    .object([
                        "role": .string("working"),
                        "filename": .string("memory/_working.md"),
                        "status": .string("available"),
                        "entry": .object([
                            "exists": .bool(true),
                            "type": .string("file"),
                            "modifiedAt": .string("2026-12-20T01:00:00.000Z"),
                        ]),
                        "target": .object([
                            "state": .string("file"),
                            "sizeBytes": .int(14),
                            "modifiedAt": .string("2026-12-20T01:00:00.000Z"),
                        ]),
                        "content": .string("# Working Note"),
                    ]),
                    .object([
                        "role": .string("recent"),
                        "filename": .string("memory/_recent.md"),
                        "status": .string("missing"),
                        "entry": .object([
                            "exists": .bool(false),
                            "type": .string("missing"),
                            "modifiedAt": .null,
                        ]),
                        "target": .object([
                            "state": .string("missing"),
                            "sizeBytes": .null,
                            "modifiedAt": .null,
                        ]),
                        "content": .null,
                    ]),
                ]),
            ])
        }
        let client = MockHostClient()
        client.webSocketFactory = { _, _, _ in session }
        let store = SkyAppStore(client: client, localCache: nil)

        await store.connect(endpoint: "http://127.0.0.1:4815", token: "tok-1")
        await session.yield(.hello(
            protocolVersion: 1,
            hostId: "host-1",
            hostname: "mini.local",
            productVersion: "0.7.0",
            deviceId: "dev-1",
            latestSeq: 1
        ))
        try await Task.sleep(for: .milliseconds(30))

        await store.refreshPrompts()

        XCTAssertNil(store.lastError)
        XCTAssertEqual(store.prompts?.maxContentBytes, 262_144)
        XCTAssertEqual(
            store.prompts?.prompts.map(\.role),
            [.soul, .working, .unknown("recent")]
        )
        XCTAssertEqual(store.prompts?.prompts[1].filename, "memory/_working.md")
        XCTAssertEqual(store.prompts?.prompts[1].content, "# Working Note")

        let encoded = try JSONEncoder().encode(store.prompts)
        let decoded = try JSONDecoder().decode(WorkspacePromptSnapshot.self, from: encoded)
        XCTAssertEqual(decoded, store.prompts)
    }

    func testMarkdownParserSplitsTextAndFencedCodeBlocks() {
        let source = """
        앞쪽 설명입니다.

        ```swift
        let x = 1
        print(x)
        ```

        뒷쪽 마무리입니다.
        """
        let segments = SkyMarkdownParser.parse(source)
        XCTAssertEqual(
            segments,
            [
                .text(id: 0, content: "앞쪽 설명입니다."),
                .code(id: 1, language: "swift", content: "let x = 1\nprint(x)"),
                .text(id: 2, content: "뒷쪽 마무리입니다."),
            ]
        )

        let unclosed = "```python\nprint('hi')"
        XCTAssertEqual(
            SkyMarkdownParser.parse(unclosed),
            [.code(id: 0, language: "python", content: "print('hi')")]
        )
    }

    func testUIFormattersShortModelNameAndTokenCount() {
        XCTAssertEqual(SkyUIFormatters.shortModelName("anthropic/claude-opus-5-5"), "claude-opus-5-5")
        XCTAssertEqual(SkyUIFormatters.shortModelName("gpt-5"), "gpt-5")
        XCTAssertEqual(SkyUIFormatters.shortModelName("   "), "기본 모델")
        XCTAssertEqual(SkyUIFormatters.shortModelName(nil), "기본 모델")

        XCTAssertEqual(SkyUIFormatters.tokenCount(420), "420")
        XCTAssertEqual(SkyUIFormatters.tokenCount(12_500), "12.5K")
        XCTAssertEqual(SkyUIFormatters.tokenCount(1_500_000), "1.5M")
    }

    func testKeyboardScrollMathShiftsBubblesUpWithoutOvershoot() {
        XCTAssertNil(
            SkyKeyboardScrollMath.targetOffsetY(
                currentY: -98,
                previousBottomEdge: 754,
                newBottomEdge: 452,
                topInset: 98,
                contentHeight: 180
            )
        )

        XCTAssertEqual(
            SkyKeyboardScrollMath.targetOffsetY(
                currentY: -98,
                previousBottomEdge: 754,
                newBottomEdge: 452,
                topInset: 98,
                contentHeight: 500
            ) ?? -999,
            48,
            accuracy: 0.01
        )

        XCTAssertEqual(
            SkyKeyboardScrollMath.targetOffsetY(
                currentY: 1646,
                previousBottomEdge: 754,
                newBottomEdge: 452,
                topInset: 98,
                contentHeight: 2400
            ) ?? -999,
            1948,
            accuracy: 0.01
        )

        XCTAssertEqual(
            SkyKeyboardScrollMath.targetOffsetY(
                currentY: 800,
                previousBottomEdge: 754,
                newBottomEdge: 452,
                topInset: 98,
                contentHeight: 2400
            ) ?? -999,
            1102,
            accuracy: 0.01
        )

        XCTAssertEqual(
            SkyKeyboardScrollMath.targetOffsetY(
                currentY: 1948,
                previousBottomEdge: 452,
                newBottomEdge: 408,
                topInset: 98,
                contentHeight: 2400
            ) ?? -999,
            1992,
            accuracy: 0.01
        )

        XCTAssertNil(
            SkyKeyboardScrollMath.targetOffsetY(
                currentY: 1948,
                previousBottomEdge: 452,
                newBottomEdge: 754,
                topInset: 98,
                contentHeight: 2400
            )
        )
    }

    func testAppVariantSeparatesDevelopmentState() {
        XCTAssertEqual(SkyAppVariant(bundleIdentifier: "com.jakdo.sky"), .production)
        XCTAssertEqual(SkyAppVariant(bundleIdentifier: "com.jakdo.sky.ios"), .production)
        XCTAssertEqual(SkyAppVariant(bundleIdentifier: "com.jakdo.sky.dev"), .development)
        XCTAssertEqual(SkyAppVariant(bundleIdentifier: nil), .development)
        XCTAssertTrue(SkyAppVariant.production.supportsLocalHost)
        XCTAssertFalse(SkyAppVariant.development.supportsLocalHost)
        XCTAssertEqual(SkyAppVariant.production.displayName, "Sky")
        XCTAssertEqual(SkyAppVariant.development.displayName, "Sky Dev")
        XCTAssertTrue(SkyAppVariant.production.makeSecretStore() is KeychainSecretStore)
        XCTAssertTrue(SkyAppVariant.development.makeSecretStore() is FileSecretStore)
    }

    func testFileSecretStorePersistsPrivately() throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("sky-secrets-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let fileURL = directory.appendingPathComponent("credentials.json")
        try FileSecretStore(fileURL: fileURL).set(key: "host", value: "token")

        let reopened = FileSecretStore(fileURL: fileURL)
        XCTAssertEqual(try reopened.get(key: "host"), "token")
        let file = try FileManager.default.attributesOfItem(atPath: fileURL.path)
        let parent = try FileManager.default.attributesOfItem(atPath: directory.path)
        XCTAssertEqual((file[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        XCTAssertEqual((parent[.posixPermissions] as? NSNumber)?.intValue, 0o700)

        try reopened.delete(key: "host")
        XCTAssertNil(try reopened.get(key: "host"))
    }

    func testDecodeModelCatalogSnapshotAndCompatibility() throws {
        let liveJSON = """
        {
          "backend": "agy-acp",
          "models": [
            {
              "id": "antigravity/gemini-4-neon",
              "name": "Gemini Neon",
              "supportedEfforts": ["medium", "high", "xhigh"]
            },
            {
              "id": "antigravity/gemini-4-flash",
              "name": "Gemini Flash",
              "supportedEfforts": []
            },
            {
              "id": "antigravity/gemini-4-default",
              "name": "Gemini Default"
            }
          ],
          "source": "live",
          "fetchedAt": "2026-12-21T09:50:00.000Z"
        }
        """
        let snapshot = try decoder.decode(ModelCatalogSnapshot.self, from: Data(liveJSON.utf8))
        XCTAssertEqual(snapshot.backend, .agyAcp)
        XCTAssertEqual(snapshot.source, .live)
        XCTAssertEqual(snapshot.fetchedAt, "2026-12-21T09:50:00.000Z")
        XCTAssertEqual(snapshot.models.count, 3)
        XCTAssertEqual(snapshot.models[0].id, "antigravity/gemini-4-neon")
        XCTAssertEqual(snapshot.models[0].name, "Gemini Neon")
        XCTAssertEqual(snapshot.models[0].supportedEfforts, [.medium, .high, .xhigh])
        XCTAssertEqual(snapshot.models[1].supportedEfforts, [])
        XCTAssertNil(snapshot.models[2].supportedEfforts)

        let roundTripped = try decoder.decode(ModelCatalogSnapshot.self, from: encoder.encode(snapshot))
        XCTAssertEqual(roundTripped, snapshot)

        let fallbackJSON = """
        {
          "backend": "claude-agent-sdk",
          "models": [
            {
              "id": "anthropic/claude-sonnet-4-6",
              "name": "Claude Sonnet 4.6",
              "supportedEfforts": ["medium", "high"]
            }
          ],
          "source": "fallback",
          "fetchedAt": "2026-12-21T09:51:00.000Z"
        }
        """
        let fallback = try decoder.decode(ModelCatalogSnapshot.self, from: Data(fallbackJSON.utf8))
        XCTAssertEqual(fallback.backend, .claudeAgentSDK)
        XCTAssertEqual(fallback.source, .fallback)
        XCTAssertEqual(fallback.models.first?.supportedEfforts, [.medium, .high])

        XCTAssertTrue(AgentBackend.agyAcp.isModelCompatible("antigravity/gemini-4-neon"))
        XCTAssertFalse(AgentBackend.agyAcp.isModelCompatible("anthropic/claude-sonnet-4-6"))
        XCTAssertTrue(AgentBackend.claudeAgentSDK.isModelCompatible("anthropic/claude-sonnet-4-6"))
        XCTAssertFalse(AgentBackend.claudeAgentSDK.isModelCompatible("antigravity/gemini-4-neon"))
        XCTAssertTrue(AgentBackend.pi.isModelCompatible("openai/gpt-5"))
        XCTAssertFalse(AgentBackend.pi.isModelCompatible("antigravity/gemini-4-neon"))
        XCTAssertFalse(AgentBackend.pi.isModelCompatible("   "))
    }

    @MainActor
    func testAppStoreRefreshModelsCachesAndClearsOnDisconnect() async throws {
        let recorder = MockCommandRecorder()
        let session = MockWebSocketSession { command, payload in
            await recorder.record(command: command, payload: payload)
            guard command == "get_models" else {
                return .object([:])
            }
            let backendValue: String
            if case .string(let raw) = payload["backend"] {
                backendValue = raw
            } else {
                backendValue = "pi"
            }
            switch backendValue {
            case "agy-acp":
                return .object([
                    "backend": .string("agy-acp"),
                    "models": .array([
                        .object([
                            "id": .string("antigravity/gemini-4-neon"),
                            "name": .string("Gemini Neon"),
                            "supportedEfforts": .array([.string("medium"), .string("high"), .string("xhigh")]),
                        ]),
                    ]),
                    "source": .string("live"),
                    "fetchedAt": .string("2026-12-21T09:50:00.000Z"),
                ])
            case "claude-agent-sdk":
                return .object([
                    "backend": .string("claude-agent-sdk"),
                    "models": .array([
                        .object([
                            "id": .string("anthropic/claude-opus-4-6"),
                            "name": .string("Claude Opus 4.6"),
                            "supportedEfforts": .array([.string("medium"), .string("high")]),
                        ]),
                    ]),
                    "source": .string("fallback"),
                    "fetchedAt": .string("2026-12-21T09:51:00.000Z"),
                ])
            default:
                return .object([
                    "backend": .string("pi"),
                    "models": .array([
                        .object([
                            "id": .string("openai/gpt-5"),
                            "name": .string("GPT-5"),
                        ]),
                    ]),
                    "source": .string("live"),
                    "fetchedAt": .string("2026-12-21T09:52:00.000Z"),
                ])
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
            productVersion: "0.7.0",
            deviceId: "dev-1",
            latestSeq: 1
        ))
        try await Task.sleep(for: .milliseconds(30))

        await store.refreshModels(backend: .agyAcp)
        XCTAssertEqual(store.modelCatalogs[.agyAcp]?.source, .live)
        XCTAssertEqual(store.models(for: .agyAcp).map(\.id), ["antigravity/gemini-4-neon"])
        XCTAssertEqual(store.models(for: .agyAcp).first?.supportedEfforts, [.medium, .high, .xhigh])
        XCTAssertTrue(store.loadingModelBackends.isEmpty)

        await store.refreshModels(backend: .claudeAgentSDK, refresh: true)
        XCTAssertEqual(store.modelCatalogs[.claudeAgentSDK]?.source, .fallback)
        XCTAssertEqual(store.models(for: .claudeAgentSDK).map(\.id), ["anthropic/claude-opus-4-6"])
        XCTAssertEqual(store.models(for: .agyAcp).map(\.id), ["antigravity/gemini-4-neon"])

        let status = DaemonStatus(
            instanceId: "inst-1",
            supervision: DaemonSupervision(mode: .foreground),
            process: DaemonProcess(pid: 1, state: .running, startedAt: "2026-12-21T00:00:00Z", uptimeMs: 100),
            runtime: DaemonRuntime(kind: .standalone, state: .ready),
            productVersion: "0.7.0",
            agent: DaemonAgent(backend: .pi, model: "openai/gpt-5"),
            activeWorkCount: 0
        )
        await session.yield(.shellSnapshot(
            latestSeq: 1,
            conversations: [],
            status: status,
            scheduledJobs: []
        ))
        for _ in 0..<20 {
            if store.modelCatalogs[.pi] != nil {
                break
            }
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(store.models(for: .pi).map(\.id), ["openai/gpt-5"])

        let recorded = await recorder.all()
        XCTAssertEqual(recorded.count, 3)
        XCTAssertEqual(recorded[0].0, "get_models")
        XCTAssertEqual(recorded[0].1, ["backend": .string("agy-acp")])
        XCTAssertEqual(recorded[1].0, "get_models")
        XCTAssertEqual(recorded[1].1, ["backend": .string("claude-agent-sdk"), "refresh": .bool(true)])
        XCTAssertEqual(recorded[2].0, "get_models")
        XCTAssertEqual(recorded[2].1, ["backend": .string("pi")])

        store.disconnect()
        XCTAssertTrue(store.modelCatalogs.isEmpty)
        XCTAssertTrue(store.loadingModelBackends.isEmpty)
    }

    func testPushEnvironmentReadsProvisioningProfile() {
        func profile(_ value: String) -> Data {
            Data([0xFF, 0x30]) + Data("<key>aps-environment</key>\n\t<string>\(value)</string>".utf8)
        }
        XCTAssertEqual(SkyPushEnvironment(provisioningProfile: profile("development")), .sandbox)
        XCTAssertEqual(SkyPushEnvironment(provisioningProfile: profile("production")), .production)
        XCTAssertEqual(SkyPushEnvironment(provisioningProfile: nil), .production)
    }

    func testNotificationRouteRequiresHostAndConversation() {
        let route = SkyNotificationRoute(userInfo: [
            "aps": ["alert": "hi"],
            "hostId": "host-1",
            "conversationId": "side-1",
            "conversationKind": "side",
        ])
        XCTAssertEqual(route?.hostId, "host-1")
        XCTAssertEqual(route?.conversationId, "side-1")
        XCTAssertEqual(route?.isMainConversation, false)
        XCTAssertNil(SkyNotificationRoute(userInfo: ["hostId": "host-1"]))
    }

    @MainActor
    func testPushRegistrationAndPresenceFollowConnectionAndVisibility() async throws {
        let recorder = MockCommandRecorder()
        let session = MockWebSocketSession { command, payload in
            await recorder.record(command: command, payload: payload)
            return .object([:])
        }
        let client = MockHostClient()
        client.webSocketFactory = { _, _, _ in session }
        let store = SkyAppStore(client: client, localCache: nil)
        var isPresent = true
        store.isUserPresent = { isPresent }
        store.conversationDidAppear("main")
        await store.setPushRegistration(
            SkyPushRegistration(deviceToken: Data([0x0A, 0xFF]), environment: .sandbox)
        )
        let beforeConnection = await recorder.all()
        XCTAssertTrue(beforeConnection.isEmpty)

        await store.connect(endpoint: "http://127.0.0.1:4815", token: "tok-1")
        await session.yield(.hello(
            protocolVersion: 1,
            hostId: "host-1",
            hostname: "mini.local",
            productVersion: "0.7.0",
            deviceId: "dev-1",
            latestSeq: 0
        ))
        try await Task.sleep(for: .milliseconds(40))
        store.conversationDidAppear("side-1")
        try await Task.sleep(for: .milliseconds(20))
        isPresent = false
        store.refreshPresence()
        store.refreshPresence()
        try await Task.sleep(for: .milliseconds(20))
        store.disconnectAndForgetProfile()
        try await Task.sleep(for: .milliseconds(20))

        let commands = await recorder.all()
        let registration = commands.first { $0.0 == "register_push_token" }?.1
        XCTAssertEqual(registration, ["token": .string("0aff"), "environment": .string("sandbox")])
        XCTAssertEqual(
            commands.filter { $0.0 == "set_presence" }.map(\.1),
            [
                ["conversationIds": .array([.string("main")]), "revision": .int(1)],
                [
                    "conversationIds": .array([.string("main"), .string("side-1")]),
                    "revision": .int(2),
                ],
                ["conversationIds": .array([]), "revision": .int(3)],
            ]
        )
        XCTAssertEqual(commands.last?.0, "unregister_push_token")
        XCTAssertTrue(store.isConversationVisible("main"))
        store.conversationDidDisappear("main")
        XCTAssertFalse(store.isConversationVisible("main"))
    }

    @MainActor
    func testPresenceStopsWithoutErrorsWhenHostDoesNotSupportIt() async throws {
        let recorder = MockCommandRecorder()
        let session = MockWebSocketSession { command, payload in
            await recorder.record(command: command, payload: payload)
            throw SkyClientError.remoteError(code: "unknown_command", message: nil)
        }
        let client = MockHostClient()
        client.webSocketFactory = { _, _, _ in session }
        let store = SkyAppStore(client: client, localCache: nil)
        store.isUserPresent = { true }
        await store.setPushRegistration(
            SkyPushRegistration(deviceToken: Data([0x01]), environment: .production)
        )
        store.conversationDidAppear("main")
        await store.connect(endpoint: "http://127.0.0.1:4815", token: "tok-1")
        await session.yield(.hello(
            protocolVersion: 1,
            hostId: "host-1",
            hostname: "mini.local",
            productVersion: "0.6.0",
            deviceId: "dev-1",
            latestSeq: 0
        ))
        try await Task.sleep(for: .milliseconds(40))
        store.refreshPresence()
        try await Task.sleep(for: .milliseconds(20))

        let presenceCommands = await recorder.all().filter { $0.0 == "set_presence" }
        XCTAssertEqual(presenceCommands.count, 1)
        XCTAssertNil(store.lastError)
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
