import Foundation
import Combine

public enum SkyConnectionState: Equatable, Sendable {
    case disconnected
    case connecting
    case connected(HostIdentity)
    case revoked
    case error(String)
}

@MainActor
public final class SkyAppStore: ObservableObject {
    @Published public private(set) var connectionState: SkyConnectionState = .disconnected
    @Published public private(set) var conversations: [ConversationSummary] = []
    @Published public var selectedConversationId: String?
    @Published public var searchQuery: String = ""
    @Published public var showArchived: Bool = false
    @Published public private(set) var daemonStatus: DaemonStatus?
    @Published public private(set) var scheduledJobs: [ScheduledJobSummary] = []

    @Published public private(set) var messagesByConversation: [String: [ChatMessage]] = [:]
    @Published public private(set) var hasMoreByConversation: [String: Bool] = [:]
    @Published public private(set) var oldestSeqByConversation: [String: Int] = [:]
    @Published public private(set) var activeTurns: [String: ActiveTurnSummary] = [:]
    @Published public private(set) var queuedMessagesByConversation: [String: [QueuedMessage]] = [:]
    @Published public private(set) var streamingTextByConversation: [String: String] = [:]
    @Published public private(set) var loadingOlder: Bool = false

    @Published public private(set) var configuration: ConfigurationSnapshot?
    @Published public private(set) var prompts: WorkspacePromptSnapshot?
    @Published public private(set) var diagnostics: DiagnosticsReport?
    @Published public private(set) var devices: [PairedDevice] = []
    @Published public private(set) var logs: [LogRecord] = []
    @Published public private(set) var latestPairingGrant: PairingCodeGrant?
    @Published public var lastError: String?
    @Published public private(set) var currentProfile: SkyConnectionProfile?
    @Published public private(set) var savedProfiles: [SkyConnectionProfile] = []

    public var onTurnCompletedNotification: ((ConversationSummary, ChatMessage) -> Void)?

    private let client: any SkyHostClientProtocol
    private let profileStore: SkyConnectionProfileStore
    private let localCache: SkyLocalCache?

    private var currentBaseURL: URL?
    private var currentToken: String?
    private var currentExpectedHostId: String?
    private var currentHostId: String?
    private var wsSession: (any SkyWebSocketSessionProtocol)?
    private var receiveLoopTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var livenessTask: Task<Void, Never>?
    private var generation: UInt64 = 0
    private var reconnectDelaySeconds: Double = 0.5
    private var logsSubscribed: Bool = false
    private var lastLogCursor: String?
    private var pendingAfterSeqSubscriptions: Set<String> = []

    public init(
        client: any SkyHostClientProtocol = SkyHostClient(),
        profileStore: SkyConnectionProfileStore = SkyConnectionProfileStore(),
        localCache: SkyLocalCache? = SkyLocalCache()
    ) {
        self.client = client
        self.profileStore = profileStore
        self.localCache = localCache
        self.currentProfile = profileStore.loadProfile()
        self.savedProfiles = profileStore.loadAllProfiles()
    }

    public var isConnected: Bool {
        if case .connected = connectionState {
            return true
        }
        return false
    }

    public var selectedConversation: ConversationSummary? {
        guard let selectedConversationId else { return nil }
        return conversations.first(where: { $0.id == selectedConversationId })
    }

    public var filteredConversations: [ConversationSummary] {
        let query = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            return conversations
        }
        return conversations.filter { item in
            if let title = item.title, title.localizedCaseInsensitiveContains(query) {
                return true
            }
            if let preview = item.lastMessagePreview, preview.localizedCaseInsensitiveContains(query) {
                return true
            }
            return item.id.localizedCaseInsensitiveContains(query)
        }
    }

    public func connectSavedProfile() async {
        guard let credentials = try? profileStore.loadCredentials() else {
            return
        }
        currentProfile = credentials.profile
        savedProfiles = profileStore.loadAllProfiles()
        await connect(
            endpoint: credentials.profile.endpoint,
            token: credentials.token,
            expectedHostId: credentials.profile.hostId
        )
    }

    public func connectProfile(_ profile: SkyConnectionProfile) async {
        guard let token = try? profileStore.loadToken(for: profile), !token.isEmpty else {
            lastError = SkyClientError.unauthorized.localizedDescription
            connectionState = .error(SkyClientError.unauthorized.localizedDescription)
            return
        }
        try? profileStore.activateProfile(profile)
        resetWorkspaceState()
        currentProfile = profile
        savedProfiles = profileStore.loadAllProfiles()
        await connect(
            endpoint: profile.endpoint,
            token: token,
            expectedHostId: profile.hostId
        )
    }

    public func forgetProfile(_ profile: SkyConnectionProfile) {
        let wasActive = currentProfile?.id == profile.id
        if wasActive {
            disconnect()
            resetWorkspaceState()
        }
        try? profileStore.removeProfile(id: profile.id)
        currentProfile = profileStore.loadProfile()
        savedProfiles = profileStore.loadAllProfiles()
    }

    public func resetWorkspaceState() {
        conversations = []
        selectedConversationId = nil
        messagesByConversation = [:]
        hasMoreByConversation = [:]
        oldestSeqByConversation = [:]
        activeTurns = [:]
        queuedMessagesByConversation = [:]
        streamingTextByConversation = [:]
        daemonStatus = nil
        scheduledJobs = []
        configuration = nil
        prompts = nil
        diagnostics = nil
        devices = []
        logs = []
        latestPairingGrant = nil
    }

    public func connect(endpoint: String, token: String, expectedHostId: String? = nil) async {
        let normalizedURL: URL
        do {
            normalizedURL = try SkyEndpointNormalizer.normalize(endpoint)
        } catch {
            connectionState = .error(error.localizedDescription)
            lastError = error.localizedDescription
            return
        }

        stopTransportTasks()
        generation &+= 1
        let activeGeneration = generation

        currentBaseURL = normalizedURL
        currentToken = token
        currentExpectedHostId = expectedHostId
        reconnectDelaySeconds = 0.5
        lastError = nil

        if let expectedHostId, conversations.isEmpty {
            await hydrateFromCache(hostId: expectedHostId)
        }

        await openConnection(generation: activeGeneration)
    }

    public func pairAndConnect(
        endpoint: String,
        code: String,
        deviceName: String,
        platform: String
    ) async throws {
        let normalizedURL = try SkyEndpointNormalizer.normalize(endpoint)
        let response = try await client.pair(
            baseURL: normalizedURL,
            code: code,
            deviceName: deviceName,
            platform: platform
        )
        let tokenKey = "sky.host.bearerToken.\(response.hostId)"
        let profile = SkyConnectionProfile(
            endpoint: normalizedURL.absoluteString,
            hostId: response.hostId,
            hostname: response.hostname,
            deviceId: response.device.id,
            tokenKey: tokenKey
        )
        try profileStore.saveProfile(profile, token: response.token, makeActive: true)
        resetWorkspaceState()
        currentProfile = profile
        savedProfiles = profileStore.loadAllProfiles()
        await connect(
            endpoint: normalizedURL.absoluteString,
            token: response.token,
            expectedHostId: response.hostId
        )
    }

    public func disconnect() {
        generation &+= 1
        stopTransportTasks()
        let session = wsSession
        wsSession = nil
        if let session {
            Task {
                await session.disconnect()
            }
        }
        currentToken = nil
        currentBaseURL = nil
        currentExpectedHostId = nil
        logsSubscribed = false
        connectionState = .disconnected
    }

    public func disconnectAndForgetProfile() {
        disconnect()
        try? profileStore.clear()
        currentProfile = profileStore.loadProfile()
        savedProfiles = profileStore.loadAllProfiles()
        resetWorkspaceState()
    }

    public func handleForegroundWakeup() async {
        guard currentBaseURL != nil, currentToken != nil else {
            return
        }
        if case .revoked = connectionState {
            return
        }
        if let session = wsSession {
            let alive = await session.ping(timeout: .seconds(3))
            if alive {
                try? await session.send(.subscribeShell(includeArchived: showArchived))
                if let selectedId = selectedConversationId {
                    let latestSeq = messagesByConversation[selectedId]?.last?.seq
                    await sendSubscribeThread(conversationId: selectedId, afterSeq: latestSeq)
                }
                return
            }
        }
        await triggerImmediateReconnect()
    }

    public func selectConversation(_ id: String?) async {
        let previousId = selectedConversationId
        selectedConversationId = id
        if let previousId, previousId != id, let session = wsSession {
            try? await session.send(.unsubscribeThread(conversationId: previousId))
        }
        guard let id else { return }
        let latestSeq = messagesByConversation[id]?.last?.seq
        await sendSubscribeThread(conversationId: id, afterSeq: latestSeq)
        if let summary = conversations.first(where: { $0.id == id }),
           summary.latestSeq > summary.lastReadSeq {
            await markRead(conversationId: id, seq: summary.latestSeq)
        }
    }

    public func setShowArchived(_ show: Bool) async {
        showArchived = show
        if let session = wsSession {
            try? await session.send(.subscribeShell(includeArchived: show))
        }
    }

    public func createConversation(title: String? = nil, model: String? = nil) async -> ConversationSummary? {
        var payload: [String: JSONValue] = [:]
        if let title, !title.isEmpty {
            payload["title"] = .string(title)
        }
        if let model, !model.isEmpty {
            payload["model"] = .string(model)
        }
        guard let created: ConversationSummary = await executeCommand("create_conversation", payload: payload) else {
            return nil
        }
        upsertConversation(created)
        await selectConversation(created.id)
        return created
    }

    public func sendMessage(
        conversationId: String,
        text: String,
        attachments: [(filename: String, mimeType: String, data: Data)] = [],
        mode: MessageDispatchMode = .queue
    ) async {
        let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedText.isEmpty || !attachments.isEmpty else { return }
        guard let baseURL = currentBaseURL, let token = currentToken else { return }

        var uploadedIds: [String] = []
        for attachment in attachments {
            do {
                let record = try await client.uploadAttachment(
                    baseURL: baseURL,
                    token: token,
                    conversationId: conversationId,
                    filename: attachment.filename,
                    mimeType: attachment.mimeType,
                    data: attachment.data
                )
                uploadedIds.append(record.id)
            } catch {
                lastError = error.localizedDescription
                return
            }
        }

        var payload: [String: JSONValue] = [
            "conversationId": .string(conversationId),
            "text": .string(text),
            "commandId": .string(UUID().uuidString),
            "mode": .string(mode.rawValue),
        ]
        if !uploadedIds.isEmpty {
            payload["attachmentIds"] = .array(uploadedIds.map { .string($0) })
        }

        guard let response: SendMessageResponse = await executeCommand("send_message", payload: payload) else {
            return
        }
        if response.queued, let queuedMessage = response.queuedMessage {
            upsertQueuedMessage(queuedMessage, conversationId: conversationId)
        } else if let userMessage = response.userMessage {
            upsertMessage(userMessage, conversationId: conversationId)
            persistCacheAsync()
        }
    }

    public func updateQueuedMessage(
        conversationId: String,
        queuedMessageId: String,
        text: String,
        existingAttachmentIds: [String]? = nil,
        newAttachments: [(filename: String, mimeType: String, data: Data)] = []
    ) async -> QueuedMessage? {
        guard let baseURL = currentBaseURL, let token = currentToken else { return nil }

        var uploadedIds: [String] = []
        for attachment in newAttachments {
            do {
                let record = try await client.uploadAttachment(
                    baseURL: baseURL,
                    token: token,
                    conversationId: conversationId,
                    filename: attachment.filename,
                    mimeType: attachment.mimeType,
                    data: attachment.data
                )
                uploadedIds.append(record.id)
            } catch {
                lastError = error.localizedDescription
                return nil
            }
        }

        var payload: [String: JSONValue] = [
            "conversationId": .string(conversationId),
            "queuedMessageId": .string(queuedMessageId),
            "text": .string(text),
        ]
        if existingAttachmentIds != nil || !uploadedIds.isEmpty {
            let combined = (existingAttachmentIds ?? []) + uploadedIds
            payload["attachmentIds"] = .array(combined.map { .string($0) })
        }

        guard let response: UpdateQueuedMessageResponse = await executeCommand(
            "update_queued_message",
            payload: payload
        ) else {
            return nil
        }
        upsertQueuedMessage(response.queuedMessage, conversationId: conversationId)
        return response.queuedMessage
    }

    public func cancelQueuedMessage(conversationId: String, queuedMessageId: String) async {
        let response: CancelQueuedMessageResponse? = await executeCommand(
            "cancel_queued_message",
            payload: [
                "conversationId": .string(conversationId),
                "queuedMessageId": .string(queuedMessageId),
            ]
        )
        if response?.cancelled == true {
            removeQueuedMessage(id: queuedMessageId, conversationId: conversationId)
        }
    }

    public func promoteQueuedMessage(conversationId: String, queuedMessageId: String) async {
        guard let response: PromoteQueuedMessageResponse = await executeCommand(
            "promote_queued_message",
            payload: [
                "conversationId": .string(conversationId),
                "queuedMessageId": .string(queuedMessageId),
            ]
        ) else {
            return
        }
        removeQueuedMessage(id: queuedMessageId, conversationId: conversationId)
        upsertMessage(response.userMessage, conversationId: conversationId)
        persistCacheAsync()
    }

    public func abortTurn(conversationId: String) async {
        let _: AbortTurnResponse? = await executeCommand(
            "abort_turn",
            payload: ["conversationId": .string(conversationId)]
        )
    }

    public func loadOlderMessages(conversationId: String) async {
        guard !loadingOlder else { return }
        guard hasMoreByConversation[conversationId] == true else { return }
        guard let oldestSeq = oldestSeqByConversation[conversationId] else { return }
        guard let baseURL = currentBaseURL, let token = currentToken else { return }

        loadingOlder = true
        defer { loadingOlder = false }

        do {
            let page = try await client.fetchMessages(
                baseURL: baseURL,
                token: token,
                conversationId: conversationId,
                beforeSeq: oldestSeq,
                afterSeq: nil,
                limit: 50
            )
            mergeMessages(page.messages, conversationId: conversationId)
            hasMoreByConversation[conversationId] = page.hasMore
            if let pageOldest = page.oldestSeq {
                oldestSeqByConversation[conversationId] = min(oldestSeq, pageOldest)
            }
            persistCacheAsync()
        } catch {
            lastError = error.localizedDescription
        }
    }

    public func renameConversation(_ id: String, title: String?) async {
        let trimmed = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        let titleValue: JSONValue = (trimmed == nil || trimmed?.isEmpty == true) ? .null : .string(trimmed!)
        if let updated: ConversationSummary = await executeCommand(
            "update_conversation",
            payload: [
                "conversationId": .string(id),
                "title": titleValue,
            ]
        ) {
            upsertConversation(updated)
        }
    }

    public func setConversationModel(_ id: String, model: String?) async {
        let trimmed = model?.trimmingCharacters(in: .whitespacesAndNewlines)
        let modelValue: JSONValue = (trimmed == nil || trimmed?.isEmpty == true) ? .null : .string(trimmed!)
        if let updated: ConversationSummary = await executeCommand(
            "update_conversation",
            payload: [
                "conversationId": .string(id),
                "model": modelValue,
            ]
        ) {
            upsertConversation(updated)
        }
    }

    public func setConversationArchived(_ id: String, archived: Bool) async {
        if let updated: ConversationSummary = await executeCommand(
            "update_conversation",
            payload: [
                "conversationId": .string(id),
                "archived": .bool(archived),
            ]
        ) {
            upsertConversation(updated)
        }
    }

    public func deleteConversation(_ id: String) async {
        let result: DeleteConversationResponse? = await executeCommand(
            "delete_conversation",
            payload: ["conversationId": .string(id)]
        )
        if result?.deleted == true {
            removeConversation(id: id)
        }
    }

    public func refreshConfiguration() async {
        if let snapshot: ConfigurationSnapshot = await executeCommand("get_configuration") {
            configuration = snapshot
        }
    }

    public func patchConfiguration(expectedRevision: Int, patch: SettingsPatch) async {
        guard let patchJSON = try? JSONValue.fromEncodable(patch) else {
            lastError = SkyClientError.encodingFailed.localizedDescription
            return
        }
        if let snapshot: ConfigurationSnapshot = await executeCommand(
            "patch_configuration",
            payload: [
                "expectedRevision": .int(Int64(expectedRevision)),
                "patch": patchJSON,
            ]
        ) {
            configuration = snapshot
        }
    }

    public func setSecret(name: String, value: String) async {
        if let snapshot: ConfigurationSnapshot = await executeCommand(
            "set_secret",
            payload: [
                "name": .string(name),
                "value": .string(value),
            ]
        ) {
            configuration = snapshot
        }
    }

    public func deleteSecret(name: String) async {
        if let snapshot: ConfigurationSnapshot = await executeCommand(
            "delete_secret",
            payload: ["name": .string(name)]
        ) {
            configuration = snapshot
        }
    }

    public func refreshPrompts() async {
        if let snapshot: WorkspacePromptSnapshot = await executeCommand("get_prompts") {
            prompts = snapshot
        }
    }

    public func refreshDiagnostics() async {
        if let report: DiagnosticsReport = await executeCommand("get_diagnostics") {
            diagnostics = report
        }
    }

    public func refreshDevices() async {
        if let response: PairedDevicesResponse = await executeCommand("list_devices") {
            devices = response.devices
        }
    }

    public func revokeDevice(_ id: String) async {
        let response: RevokeDeviceResponse? = await executeCommand(
            "revoke_device",
            payload: ["deviceId": .string(id)]
        )
        if response?.revoked == true {
            devices.removeAll(where: { $0.id == id })
        }
    }

    public func createPairingCode(label: String? = nil) async {
        var payload: [String: JSONValue] = [:]
        if let label, !label.isEmpty {
            payload["label"] = .string(label)
        }
        if let grant: PairingCodeGrant = await executeCommand("create_pairing_code", payload: payload) {
            latestPairingGrant = grant
        }
    }

    public func refreshScheduledJobs() async {
        if let response: ScheduledJobsResponse = await executeCommand("list_scheduled_jobs") {
            scheduledJobs = response.jobs
        }
    }

    public func cancelScheduledJob(_ id: String) async {
        let response: CancelScheduledJobResponse? = await executeCommand(
            "cancel_scheduled_job",
            payload: ["jobId": .string(id)]
        )
        if response?.cancelled == true {
            await refreshScheduledJobs()
        }
    }

    public func requestRestart() async {
        let _: RestartDaemonResponse? = await executeCommand("request_restart")
    }

    public func startLogsStream() async {
        logsSubscribed = true
        guard let session = wsSession else { return }
        try? await session.send(.subscribeLogs(cursor: lastLogCursor))
    }

    public func stopLogsStream() async {
        logsSubscribed = false
        guard let session = wsSession else { return }
        try? await session.send(.unsubscribeLogs)
    }

    public func downloadAttachment(_ attachment: ConversationAttachment) async throws -> Data {
        guard let baseURL = currentBaseURL, let token = currentToken else {
            throw SkyClientError.disconnected
        }
        return try await client.downloadAttachment(
            baseURL: baseURL,
            token: token,
            attachmentId: attachment.id
        )
    }

    public func applyServerFrame(_ frame: SkyServerFrame) {
        switch frame {
        case .hello(let protocolVersion, let hostId, let hostname, let productVersion, _, _):
            if let expected = currentExpectedHostId, !expected.isEmpty, expected != hostId {
                let error = SkyClientError.hostIdentityMismatch(expected: expected, actual: hostId)
                lastError = error.localizedDescription
                disconnectWithTerminalError(error.localizedDescription)
                return
            }
            currentHostId = hostId
            reconnectDelaySeconds = 0.5
            let defaultPort = currentBaseURL?.port ?? (currentBaseURL?.scheme == "https" ? 443 : 80)
            let identity = HostIdentity(
                protocolVersion: protocolVersion,
                hostId: hostId,
                hostname: hostname,
                productVersion: productVersion,
                port: defaultPort,
                tailscaleIps: daemonStatus?.host?.tailscaleIps ?? [],
                magicDnsName: daemonStatus?.host?.magicDnsName
            )
            connectionState = .connected(identity)
            if conversations.isEmpty {
                Task { [weak self] in
                    await self?.hydrateFromCache(hostId: hostId)
                }
            }
            if let session = wsSession {
                let includeArchived = showArchived
                let selectedId = selectedConversationId
                let afterSeq = selectedId.flatMap { messagesByConversation[$0]?.last?.seq }
                let shouldSubscribeLogs = logsSubscribed
                let cursor = lastLogCursor
                Task { [weak self] in
                    try? await session.send(.subscribeShell(includeArchived: includeArchived))
                    if let selectedId {
                        await self?.sendSubscribeThread(conversationId: selectedId, afterSeq: afterSeq)
                    }
                    if shouldSubscribeLogs {
                        try? await session.send(.subscribeLogs(cursor: cursor))
                    }
                }
            }

        case .pong:
            break

        case .shellSnapshot(_, let snapshotConversations, let status, let jobs):
            daemonStatus = status
            scheduledJobs = jobs
            conversations = sortConversations(snapshotConversations)
            if case .connected(let existingIdentity) = connectionState, let host = status.host {
                connectionState = .connected(
                    HostIdentity(
                        protocolVersion: existingIdentity.protocolVersion,
                        hostId: existingIdentity.hostId,
                        hostname: existingIdentity.hostname,
                        productVersion: status.productVersion,
                        port: host.port,
                        tailscaleIps: host.tailscaleIps,
                        magicDnsName: host.magicDnsName
                    )
                )
            }
            var updatedTurns: [String: ActiveTurnSummary] = [:]
            for conversation in snapshotConversations {
                if let turn = conversation.activeTurn {
                    if let existing = activeTurns[conversation.id], existing.turnId == turn.turnId {
                        var merged = turn
                        if merged.text == nil {
                            merged.text = existing.text
                        }
                        updatedTurns[conversation.id] = merged
                    } else {
                        updatedTurns[conversation.id] = turn
                    }
                }
            }
            activeTurns = updatedTurns
            for conversationId in Array(streamingTextByConversation.keys) where updatedTurns[conversationId] == nil {
                streamingTextByConversation.removeValue(forKey: conversationId)
            }
            persistCacheAsync()

        case .shellEvent(let event):
            applyHostEvent(event)

        case .threadSnapshot(let conversationId, let messages, let hasMore, let oldestSeq, let latestSeq, let activeTurn, let queuedMessages):
            let wasDeltaSync = pendingAfterSeqSubscriptions.remove(conversationId) != nil
            if wasDeltaSync, let existing = messagesByConversation[conversationId], !existing.isEmpty {
                mergeMessages(messages, conversationId: conversationId)
                if oldestSeqByConversation[conversationId] == nil, let oldestSeq {
                    oldestSeqByConversation[conversationId] = oldestSeq
                }
            } else {
                messagesByConversation[conversationId] = messages.sorted { $0.seq < $1.seq }
                hasMoreByConversation[conversationId] = hasMore
                oldestSeqByConversation[conversationId] = oldestSeq
            }

            if let activeTurn {
                activeTurns[conversationId] = activeTurn
                if let text = activeTurn.text {
                    streamingTextByConversation[conversationId] = text
                }
            } else {
                activeTurns.removeValue(forKey: conversationId)
                streamingTextByConversation.removeValue(forKey: conversationId)
            }

            if queuedMessages.isEmpty {
                queuedMessagesByConversation.removeValue(forKey: conversationId)
            } else {
                queuedMessagesByConversation[conversationId] = queuedMessages
            }

            if selectedConversationId == conversationId, let latestSeq {
                if let summary = conversations.first(where: { $0.id == conversationId }),
                   latestSeq > summary.lastReadSeq {
                    Task { [weak self] in
                        await self?.markRead(conversationId: conversationId, seq: latestSeq)
                    }
                }
            }
            persistCacheAsync()

        case .threadEvent(_, let event):
            applyHostEvent(event)

        case .logsSnapshot(let records, let nextCursor, _):
            logs = records
            lastLogCursor = nextCursor

        case .logRecord(let record):
            if !logs.contains(where: { $0.cursor == record.cursor }) {
                logs.append(record)
                if logs.count > 1000 {
                    logs.removeFirst(logs.count - 1000)
                }
            }
            lastLogCursor = record.cursor

        case .commandResult:
            break

        case .error(let wireError):
            lastError = wireError.message ?? wireError.code
        }
    }

    private func applyHostEvent(_ event: SkyHostEvent) {
        switch event {
        case .conversationUpserted(let conversation):
            upsertConversation(conversation)
            persistCacheAsync()

        case .conversationDeleted(let conversationId):
            removeConversation(id: conversationId)
            persistCacheAsync()

        case .messageCreated(let conversationId, let message):
            upsertMessage(message, conversationId: conversationId)
            if selectedConversationId == conversationId {
                Task { [weak self] in
                    await self?.markRead(conversationId: conversationId, seq: message.seq)
                }
            }
            persistCacheAsync()

        case .messageUpdated(let conversationId, let message):
            upsertMessage(message, conversationId: conversationId)
            persistCacheAsync()

        case .queueUpdated(let conversationId, let queuedMessages):
            if queuedMessages.isEmpty {
                queuedMessagesByConversation.removeValue(forKey: conversationId)
            } else {
                queuedMessagesByConversation[conversationId] = queuedMessages
            }

        case .turnStarted(let conversationId, let turnId, let assistantMessageId):
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let isSameTurn = activeTurns[conversationId]?.turnId == turnId
            let summary = ActiveTurnSummary(
                turnId: turnId,
                assistantMessageId: assistantMessageId,
                startedAt: isSameTurn ? (activeTurns[conversationId]?.startedAt ?? nowMs) : nowMs,
                tools: isSameTurn ? (activeTurns[conversationId]?.tools ?? []) : []
            )
            activeTurns[conversationId] = summary
            if !isSameTurn || streamingTextByConversation[conversationId] == nil {
                streamingTextByConversation[conversationId] = ""
            }
            setConversationActiveTurn(conversationId: conversationId, turn: summary)

        case .textDelta(let conversationId, let turnId, let messageId, let delta):
            let isCurrentTurn = activeTurns[conversationId] == nil || activeTurns[conversationId]?.turnId == turnId
            if isCurrentTurn {
                let updated = (streamingTextByConversation[conversationId] ?? "") + delta
                streamingTextByConversation[conversationId] = updated
                if var list = messagesByConversation[conversationId],
                   let index = list.firstIndex(where: { $0.id == messageId && $0.status == .streaming }) {
                    list[index].content = updated
                    messagesByConversation[conversationId] = list
                }
            }

        case .toolActivity(let conversationId, let turnId, let toolCallId, let toolName, let status, let summary):
            if let existingTurn = activeTurns[conversationId], existingTurn.turnId != turnId {
                return
            }
            var turn = activeTurns[conversationId] ?? ActiveTurnSummary(
                turnId: turnId,
                assistantMessageId: "",
                startedAt: Int64(Date().timeIntervalSince1970 * 1000),
                tools: []
            )
            let activity = ActiveToolActivity(
                toolCallId: toolCallId,
                toolName: toolName,
                status: status,
                summary: summary
            )
            if let existingIndex = turn.tools.firstIndex(where: { $0.toolCallId == toolCallId }) {
                turn.tools[existingIndex] = activity
            } else {
                turn.tools.append(activity)
            }
            activeTurns[conversationId] = turn
            setConversationActiveTurn(conversationId: conversationId, turn: turn)

        case .turnCompleted(let conversationId, let turnId, let message):
            upsertMessage(message, conversationId: conversationId)
            if activeTurns[conversationId]?.turnId == turnId || activeTurns[conversationId] == nil {
                activeTurns.removeValue(forKey: conversationId)
                streamingTextByConversation.removeValue(forKey: conversationId)
                setConversationActiveTurn(conversationId: conversationId, turn: nil)
            }
            if let conversation = conversations.first(where: { $0.id == conversationId }) {
                onTurnCompletedNotification?(conversation, message)
            }
            persistCacheAsync()

        case .turnInterrupted(let conversationId, let turnId, _):
            if activeTurns[conversationId]?.turnId == turnId || activeTurns[conversationId] == nil {
                activeTurns.removeValue(forKey: conversationId)
                streamingTextByConversation.removeValue(forKey: conversationId)
                setConversationActiveTurn(conversationId: conversationId, turn: nil)
            }

        case .turnFailed(let conversationId, let turnId, _, let error):
            if activeTurns[conversationId]?.turnId == turnId || activeTurns[conversationId] == nil {
                activeTurns.removeValue(forKey: conversationId)
                streamingTextByConversation.removeValue(forKey: conversationId)
                setConversationActiveTurn(conversationId: conversationId, turn: nil)
            }
            lastError = error

        case .schedulerUpdated:
            Task { [weak self] in
                await self?.refreshScheduledJobs()
            }
        }
    }

    private func openConnection(generation activeGeneration: UInt64) async {
        guard activeGeneration == generation else { return }
        guard let baseURL = currentBaseURL, let token = currentToken else { return }

        connectionState = .connecting
        do {
            let session = try await client.connectWebSocket(
                baseURL: baseURL,
                token: token,
                expectedHostId: currentExpectedHostId
            )
            guard activeGeneration == generation else {
                await session.disconnect()
                return
            }
            wsSession = session
            startLivenessLoop(generation: activeGeneration, session: session)
            receiveLoopTask = Task { [weak self] in
                for await frame in session.frames {
                    guard let self, self.generation == activeGeneration else { break }
                    self.applyServerFrame(frame)
                }
                guard let self, self.generation == activeGeneration else { return }
                let reason = await session.disconnectReason
                self.handleSessionEnded(reason: reason, generation: activeGeneration)
            }
        } catch let error as SkyClientError {
            guard activeGeneration == generation else { return }
            switch error {
            case .hostIdentityMismatch:
                lastError = error.localizedDescription
                connectionState = .error(error.localizedDescription)
            case .deviceRevoked:
                lastError = error.localizedDescription
                connectionState = .revoked
            case .unauthorized:
                lastError = error.localizedDescription
                connectionState = .error(error.localizedDescription)
            default:
                lastError = error.localizedDescription
                connectionState = .error(error.localizedDescription)
                scheduleReconnect(generation: activeGeneration)
            }
        } catch {
            guard activeGeneration == generation else { return }
            lastError = error.localizedDescription
            connectionState = .error(error.localizedDescription)
            scheduleReconnect(generation: activeGeneration)
        }
    }

    private func handleSessionEnded(reason: SkyDisconnectReason?, generation activeGeneration: UInt64) {
        guard activeGeneration == generation else { return }
        livenessTask?.cancel()
        livenessTask = nil
        wsSession = nil

        switch reason {
        case .explicit:
            connectionState = .disconnected
        case .deviceRevoked:
            connectionState = .revoked
            lastError = SkyClientError.deviceRevoked.localizedDescription
        case .unauthorized:
            let message = SkyClientError.unauthorized.localizedDescription
            connectionState = .error(message)
            lastError = message
        case .networkError(let message):
            connectionState = .error(message)
            lastError = message
            scheduleReconnect(generation: activeGeneration)
        case .closed, .none:
            connectionState = .connecting
            scheduleReconnect(generation: activeGeneration)
        }
    }

    private func scheduleReconnect(generation activeGeneration: UInt64) {
        reconnectTask?.cancel()
        let delay = reconnectDelaySeconds
        reconnectDelaySeconds = min(reconnectDelaySeconds * 2, 10.0)
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard let self, !Task.isCancelled, self.generation == activeGeneration else { return }
            await self.openConnection(generation: activeGeneration)
        }
    }

    private func triggerImmediateReconnect() async {
        stopTransportTasks()
        let previous = wsSession
        wsSession = nil
        if let previous {
            await previous.disconnect()
        }
        generation &+= 1
        reconnectDelaySeconds = 0.5
        await openConnection(generation: generation)
    }

    private func startLivenessLoop(generation activeGeneration: UInt64, session: any SkyWebSocketSessionProtocol) {
        livenessTask?.cancel()
        livenessTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(30))
                guard let self, !Task.isCancelled, self.generation == activeGeneration else { return }
                let alive = await session.ping(timeout: .seconds(3))
                if !alive && self.generation == activeGeneration {
                    await self.triggerImmediateReconnect()
                    return
                }
            }
        }
    }

    private func disconnectWithTerminalError(_ message: String) {
        generation &+= 1
        stopTransportTasks()
        let session = wsSession
        wsSession = nil
        if let session {
            Task {
                await session.disconnect()
            }
        }
        connectionState = .error(message)
    }

    private func stopTransportTasks() {
        receiveLoopTask?.cancel()
        receiveLoopTask = nil
        reconnectTask?.cancel()
        reconnectTask = nil
        livenessTask?.cancel()
        livenessTask = nil
    }

    private func sendSubscribeThread(conversationId: String, afterSeq: Int?) async {
        guard let session = wsSession else { return }
        if afterSeq != nil {
            pendingAfterSeqSubscriptions.insert(conversationId)
        } else {
            pendingAfterSeqSubscriptions.remove(conversationId)
        }
        try? await session.send(.subscribeThread(conversationId: conversationId, afterSeq: afterSeq, limit: 50))
    }

    private func markRead(conversationId: String, seq: Int) async {
        let _: JSONValue? = await executeCommand(
            "mark_read",
            payload: [
                "conversationId": .string(conversationId),
                "seq": .int(Int64(seq)),
            ]
        )
    }

    private func executeCommand<T: Decodable>(
        _ command: String,
        payload: [String: JSONValue] = [:]
    ) async -> T? {
        guard let session = wsSession else {
            lastError = SkyClientError.disconnected.localizedDescription
            return nil
        }
        do {
            let value = try await session.sendCommand(command, payload: payload)
            return try value.decode(T.self)
        } catch {
            lastError = error.localizedDescription
            return nil
        }
    }

    private func upsertConversation(_ conversation: ConversationSummary) {
        if !showArchived && conversation.archivedAt != nil {
            conversations.removeAll(where: { $0.id == conversation.id })
            return
        }
        if let index = conversations.firstIndex(where: { $0.id == conversation.id }) {
            conversations[index] = conversation
        } else {
            conversations.append(conversation)
        }
        conversations = sortConversations(conversations)
        if let activeTurn = conversation.activeTurn {
            activeTurns[conversation.id] = activeTurn
        }
    }

    private func setConversationActiveTurn(conversationId: String, turn: ActiveTurnSummary?) {
        guard let index = conversations.firstIndex(where: { $0.id == conversationId }) else {
            return
        }
        conversations[index].activeTurn = turn
    }

    private func removeConversation(id: String) {
        conversations.removeAll(where: { $0.id == id })
        messagesByConversation.removeValue(forKey: id)
        hasMoreByConversation.removeValue(forKey: id)
        oldestSeqByConversation.removeValue(forKey: id)
        activeTurns.removeValue(forKey: id)
        queuedMessagesByConversation.removeValue(forKey: id)
        streamingTextByConversation.removeValue(forKey: id)
        if selectedConversationId == id {
            selectedConversationId = nil
        }
    }

    private func upsertQueuedMessage(_ queued: QueuedMessage, conversationId: String) {
        var list = queuedMessagesByConversation[conversationId] ?? []
        if let index = list.firstIndex(where: { $0.id == queued.id }) {
            list[index] = queued
        } else {
            list.append(queued)
        }
        queuedMessagesByConversation[conversationId] = list
    }

    private func removeQueuedMessage(id: String, conversationId: String) {
        guard var list = queuedMessagesByConversation[conversationId] else { return }
        list.removeAll(where: { $0.id == id })
        if list.isEmpty {
            queuedMessagesByConversation.removeValue(forKey: conversationId)
        } else {
            queuedMessagesByConversation[conversationId] = list
        }
    }

    private func upsertMessage(_ message: ChatMessage, conversationId: String) {
        var list = messagesByConversation[conversationId] ?? []
        if let index = list.firstIndex(where: { $0.id == message.id }) {
            list[index] = message
        } else {
            list.append(message)
        }
        list.sort { $0.seq < $1.seq }
        messagesByConversation[conversationId] = list
        if let firstSeq = list.first?.seq {
            if let existingOldest = oldestSeqByConversation[conversationId] {
                oldestSeqByConversation[conversationId] = min(existingOldest, firstSeq)
            } else {
                oldestSeqByConversation[conversationId] = firstSeq
            }
        }
    }

    private func mergeMessages(_ incoming: [ChatMessage], conversationId: String) {
        var byId: [String: ChatMessage] = [:]
        for message in messagesByConversation[conversationId] ?? [] {
            byId[message.id] = message
        }
        for message in incoming {
            byId[message.id] = message
        }
        messagesByConversation[conversationId] = byId.values.sorted { $0.seq < $1.seq }
    }

    private func sortConversations(_ items: [ConversationSummary]) -> [ConversationSummary] {
        items.sorted { lhs, rhs in
            let lhsTime = lhs.lastMessageAt ?? lhs.updatedAt
            let rhsTime = rhs.lastMessageAt ?? rhs.updatedAt
            if lhsTime != rhsTime {
                return lhsTime > rhsTime
            }
            return lhs.id < rhs.id
        }
    }

    private func hydrateFromCache(hostId: String) async {
        guard let localCache else { return }
        guard let snapshot = await localCache.load(hostId: hostId) else { return }
        if conversations.isEmpty {
            conversations = sortConversations(snapshot.conversations)
        }
        for (conversationId, messages) in snapshot.messagesByConversation {
            if messagesByConversation[conversationId] == nil {
                messagesByConversation[conversationId] = messages
                oldestSeqByConversation[conversationId] = messages.first?.seq
            }
        }
    }

    private func persistCacheAsync() {
        guard let localCache, let hostId = currentHostId ?? currentExpectedHostId else {
            return
        }
        let conversationsSnapshot = conversations
        let messagesSnapshot = messagesByConversation
        Task {
            await localCache.save(
                hostId: hostId,
                conversations: conversationsSnapshot,
                messagesByConversation: messagesSnapshot
            )
        }
    }
}
