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
    @Published public private(set) var mainConversationId: String?
    @Published public var selectedConversationId: String?
    @Published public var searchQuery: String = ""
    @Published public var showArchived: Bool = false
    @Published public private(set) var daemonStatus: DaemonStatus?
    @Published public private(set) var scheduledJobs: [ScheduledJobSummary] = []
    @Published public private(set) var activeTasks: [BackgroundTaskSummary] = []
    @Published public private(set) var memoryOverview: WorkspaceMemoryOverview?
    @Published public private(set) var openedMemoryDocument: MemoryDocumentSnapshot?
    @Published public private(set) var messageSearchResults: [MessageSearchResult] = []
    @Published public private(set) var isSearchingMessages: Bool = false
    @Published public private(set) var lastSettledSideChat: ConversationSummary?

    @Published public private(set) var messagesByConversation: [String: [ChatMessage]] = [:]
    @Published public private(set) var hasMoreByConversation: [String: Bool] = [:]
    @Published public private(set) var oldestSeqByConversation: [String: Int] = [:]
    @Published public private(set) var activeTurns: [String: ActiveTurnSummary] = [:]
    @Published public private(set) var queuedMessagesByConversation: [String: [QueuedMessage]] = [:]
    @Published public private(set) var streamingTextByConversation: [String: String] = [:]
    @Published public private(set) var loadingOlder: Bool = false

    @Published public private(set) var configuration: ConfigurationSnapshot?
    @Published public private(set) var modelCatalogs: [AgentBackend: ModelCatalogSnapshot] = [:]
    @Published public private(set) var loadingModelBackends: Set<AgentBackend> = []
    @Published public private(set) var prompts: WorkspacePromptSnapshot?
    @Published public private(set) var diagnostics: DiagnosticsReport?
    @Published public private(set) var devices: [PairedDevice] = []
    @Published public private(set) var logs: [LogRecord] = []
    @Published public private(set) var latestPairingGrant: PairingCodeGrant?
    @Published public var lastError: String?
    @Published public private(set) var currentProfile: SkyConnectionProfile?
    @Published public private(set) var savedProfiles: [SkyConnectionProfile] = []

    public var onTurnCompletedNotification: ((ConversationSummary, ChatMessage) -> Void)?
    public var isUserPresent: (() -> Bool)?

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
    private var reconnectError: String?
    private var reconnectDelaySeconds: Double = 0.5
    private struct PendingThreadSubscription {
        let id: UUID
        let isDelta: Bool
    }

    private var logsSubscribed: Bool = false
    private var lastLogCursor: String?
    private var pendingThreadSubscriptions: [String: [PendingThreadSubscription]] = [:]
    private var subscribedThreadIds: Set<String> = []
    private var loadingModelCounts: [AgentBackend: Int] = [:]
    private var searchRequestGeneration: UInt64 = 0
    private var pushRegistration: SkyPushRegistration?
    private var visibleConversationCounts: [String: Int] = [:]
    private var reportedVisibleIds: [String] = []
    private var presenceRevision: Int64 = 0
    private var hostSupportsPresence = true
    private var presenceTask: Task<Void, Never>?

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

    public var mainConversation: ConversationSummary? {
        if let mainConversationId,
           let found = conversations.first(where: { $0.id == mainConversationId }) {
            return found
        }
        return conversations.first(where: { $0.kind == .main })
    }

    public var sideChats: [ConversationSummary] {
        sortConversations(conversations.filter { $0.kind == .side })
    }

    public var activeSideChats: [ConversationSummary] {
        sideChats.filter { $0.archivedAt == nil }
    }

    public var archivedSideChats: [ConversationSummary] {
        sideChats.filter { $0.archivedAt != nil }
    }

    public var filteredSideChats: [ConversationSummary] {
        let base = showArchived ? sideChats : activeSideChats
        let query = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            return base
        }
        return base.filter { item in
            if let title = item.title, title.localizedCaseInsensitiveContains(query) {
                return true
            }
            if let preview = item.lastMessagePreview, preview.localizedCaseInsensitiveContains(query) {
                return true
            }
            return item.id.localizedCaseInsensitiveContains(query)
        }
    }

    public var runningSideChats: [ConversationSummary] {
        activeSideChats.filter { activeTurns[$0.id] != nil || $0.activeTurn != nil }
    }

    public var runningBackgroundTasks: [BackgroundTaskSummary] {
        activeTasks.filter { $0.status == .running }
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
            closeConnection(unregisteringPush: true)
            resetWorkspaceState()
        }
        try? profileStore.removeProfile(id: profile.id)
        currentProfile = profileStore.loadProfile()
        savedProfiles = profileStore.loadAllProfiles()
    }

    public func resetWorkspaceState() {
        conversations = []
        mainConversationId = nil
        selectedConversationId = nil
        messagesByConversation = [:]
        hasMoreByConversation = [:]
        oldestSeqByConversation = [:]
        activeTurns = [:]
        queuedMessagesByConversation = [:]
        streamingTextByConversation = [:]
        daemonStatus = nil
        scheduledJobs = []
        activeTasks = []
        memoryOverview = nil
        openedMemoryDocument = nil
        messageSearchResults = []
        isSearchingMessages = false
        lastSettledSideChat = nil
        configuration = nil
        modelCatalogs = [:]
        loadingModelBackends = []
        loadingModelCounts = [:]
        prompts = nil
        diagnostics = nil
        devices = []
        logs = []
        latestPairingGrant = nil
        subscribedThreadIds = []
        pendingThreadSubscriptions = [:]
        searchRequestGeneration &+= 1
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
        closeConnection(unregisteringPush: false)
    }

    private func closeConnection(unregisteringPush: Bool) {
        generation &+= 1
        stopTransportTasks()
        let session = wsSession
        let shouldUnregisterPush = unregisteringPush && pushRegistration != nil
        wsSession = nil
        if let session {
            Task {
                if shouldUnregisterPush {
                    _ = try? await session.sendCommand("unregister_push_token", payload: [:])
                }
                await session.disconnect()
            }
        }
        currentToken = nil
        currentBaseURL = nil
        currentExpectedHostId = nil
        logsSubscribed = false
        subscribedThreadIds = []
        pendingThreadSubscriptions = [:]
        modelCatalogs = [:]
        loadingModelBackends = []
        loadingModelCounts = [:]
        connectionState = .disconnected
    }

    public func disconnectAndForgetProfile() {
        closeConnection(unregisteringPush: true)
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
        let activeGeneration = generation
        if let session = wsSession {
            let alive = await session.ping(timeout: .seconds(3))
            guard activeGeneration == generation else {
                return
            }
            if alive {
                var threadIds = subscribedThreadIds
                if let mainConversationId {
                    threadIds.insert(mainConversationId)
                }
                if let selectedId = selectedConversationId {
                    threadIds.insert(selectedId)
                }
                subscribedThreadIds.formUnion(threadIds)
                try? await session.send(.subscribeShell(includeArchived: showArchived))
                guard activeGeneration == generation else {
                    return
                }
                for threadId in threadIds.sorted() {
                    guard activeGeneration == generation else {
                        return
                    }
                    let latestSeq = messagesByConversation[threadId]?.last?.seq
                    await sendSubscribeThread(conversationId: threadId, afterSeq: latestSeq)
                }
                return
            }
        }
        guard activeGeneration == generation else {
            return
        }
        await triggerImmediateReconnect()
    }

    public func setPushRegistration(_ registration: SkyPushRegistration) async {
        pushRegistration = registration
        await sendPushRegistration()
    }

    public func conversationDidAppear(_ conversationId: String) {
        visibleConversationCounts[conversationId, default: 0] += 1
        refreshPresence()
    }

    public func conversationDidDisappear(_ conversationId: String) {
        let remaining = (visibleConversationCounts[conversationId] ?? 0) - 1
        visibleConversationCounts[conversationId] = remaining > 0 ? remaining : nil
        refreshPresence()
    }

    public func isConversationVisible(_ conversationId: String) -> Bool {
        visibleConversationCounts[conversationId] != nil
    }

    public func refreshPresence() {
        guard isConnected, hostSupportsPresence, let session = wsSession else { return }
        let visibleIds = isUserPresent?() == true ? visibleConversationCounts.keys.sorted() : []
        guard !visibleIds.isEmpty || !reportedVisibleIds.isEmpty else { return }
        reportedVisibleIds = visibleIds
        presenceRevision += 1
        let payload: [String: JSONValue] = [
            "conversationIds": .array(visibleIds.map { .string($0) }),
            "revision": .int(presenceRevision),
        ]
        Task { [weak self] in
            do {
                _ = try await session.sendCommand("set_presence", payload: payload)
            } catch SkyClientError.remoteError(code: "unknown_command", message: _) {
                self?.hostSupportsPresence = false
            } catch {
                return
            }
        }
    }

    private func sendPushRegistration() async {
        guard isConnected, let session = wsSession, let pushRegistration else { return }
        _ = try? await session.sendCommand(
            "register_push_token",
            payload: [
                "token": .string(pushRegistration.token),
                "environment": .string(pushRegistration.environment.rawValue),
            ]
        )
    }

    private func startPresenceLoop(generation activeGeneration: UInt64) {
        presenceTask?.cancel()
        reportedVisibleIds = []
        presenceRevision = 0
        hostSupportsPresence = true
        presenceTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.generation == activeGeneration else { return }
                self.refreshPresence()
                try? await Task.sleep(for: .seconds(10))
            }
        }
    }

    public func subscribeThread(conversationId: String) async {
        subscribedThreadIds.insert(conversationId)
        let latestSeq = messagesByConversation[conversationId]?.last?.seq
        await sendSubscribeThread(conversationId: conversationId, afterSeq: latestSeq)
        if let summary = conversations.first(where: { $0.id == conversationId }),
           summary.latestSeq > summary.lastReadSeq {
            await markRead(conversationId: conversationId, seq: summary.latestSeq)
        }
    }

    public func unsubscribeSideChat(conversationId: String) async {
        guard conversationId != mainConversationId else { return }
        if let summary = conversations.first(where: { $0.id == conversationId }),
           summary.kind == .main {
            return
        }
        subscribedThreadIds.remove(conversationId)
        if let session = wsSession {
            try? await session.send(.unsubscribeThread(conversationId: conversationId))
        }
    }

    public func selectConversation(_ id: String?) async {
        let previousId = selectedConversationId
        selectedConversationId = id
        if let previousId, previousId != id {
            await unsubscribeSideChat(conversationId: previousId)
        }
        guard let id else { return }
        await subscribeThread(conversationId: id)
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

    public func createSideChat(
        title: String? = nil,
        model: String? = nil,
        parentMessageId: String? = nil,
        memoryPolicy: MemoryPolicy = .exclude,
        pinned: Bool = false
    ) async -> ConversationSummary? {
        var payload: [String: JSONValue] = [
            "memoryPolicy": .string(memoryPolicy.rawValue),
            "pinned": .bool(pinned),
        ]
        if let title, !title.isEmpty {
            payload["title"] = .string(title)
        }
        if let model, !model.isEmpty {
            payload["model"] = .string(model)
        }
        if let parentMessageId, !parentMessageId.isEmpty {
            payload["parentMessageId"] = .string(parentMessageId)
        }
        guard let created: ConversationSummary = await executeCommand("create_side_chat", payload: payload) else {
            return nil
        }
        upsertConversation(created)
        await subscribeThread(conversationId: created.id)
        persistCacheAsync()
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

    public func setConversationPinned(_ id: String, pinned: Bool) async {
        if let updated: ConversationSummary = await executeCommand(
            "update_conversation",
            payload: [
                "conversationId": .string(id),
                "pinned": .bool(pinned),
            ]
        ) {
            upsertConversation(updated)
            persistCacheAsync()
        }
    }

    public func setConversationMemoryPolicy(_ id: String, policy: MemoryPolicy) async {
        if let updated: ConversationSummary = await executeCommand(
            "update_conversation",
            payload: [
                "conversationId": .string(id),
                "memoryPolicy": .string(policy.rawValue),
            ]
        ) {
            upsertConversation(updated)
            persistCacheAsync()
        }
    }

    public func settleSideChat(_ id: String) async {
        guard id != mainConversationId else { return }
        if let existing = conversations.first(where: { $0.id == id }), existing.kind == .main {
            return
        }
        guard let updated: ConversationSummary = await executeCommand(
            "update_conversation",
            payload: [
                "conversationId": .string(id),
                "archived": .bool(true),
            ]
        ) else {
            return
        }
        lastSettledSideChat = updated
        upsertConversation(updated)
        await unsubscribeSideChat(conversationId: id)
        if selectedConversationId == id {
            selectedConversationId = mainConversationId
        }
        persistCacheAsync()
    }

    public func undoLastSettleSideChat() async {
        guard let target = lastSettledSideChat else { return }
        guard let updated: ConversationSummary = await executeCommand(
            "update_conversation",
            payload: [
                "conversationId": .string(target.id),
                "archived": .bool(false),
            ]
        ) else {
            return
        }
        lastSettledSideChat = nil
        upsertConversation(updated)
        persistCacheAsync()
    }

    public func dismissLastSettledSideChat() {
        lastSettledSideChat = nil
    }

    public func promoteSideChatToMain(_ id: String, summary: String? = nil) async -> ChatMessage? {
        var payload: [String: JSONValue] = [
            "conversationId": .string(id),
        ]
        if let trimmed = summary?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
            payload["summary"] = .string(trimmed)
        }
        guard let result: PromoteSideChatResult = await executeCommand("promote_side_chat", payload: payload) else {
            return nil
        }
        upsertMessage(result.mainMessage, conversationId: result.mainMessage.conversationId)
        persistCacheAsync()
        return result.mainMessage
    }

    public func rolloverMainSegment(reason: String? = nil) async -> Bool {
        var payload: [String: JSONValue] = [:]
        if let reason, !reason.isEmpty {
            payload["reason"] = .string(reason)
        }
        let result: RolloverMainSegmentResult? = await executeCommand("rollover_main_segment", payload: payload)
        return result?.rolledOver ?? false
    }

    public func refreshMemoryOverview() async {
        if let overview: WorkspaceMemoryOverview = await executeCommand("get_memory_overview") {
            memoryOverview = overview
        }
    }

    public func loadMemoryFile(path: String) async -> MemoryDocumentSnapshot? {
        guard let snapshot: MemoryDocumentSnapshot = await executeCommand(
            "get_memory_file",
            payload: ["path": .string(path)]
        ) else {
            return nil
        }
        openedMemoryDocument = snapshot
        return snapshot
    }

    public func searchMessages(
        query: String,
        scope: MessageSearchScope = .all,
        conversationId: String? = nil,
        limit: Int = 30
    ) async {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            clearMessageSearch()
            return
        }
        searchRequestGeneration &+= 1
        let requestGeneration = searchRequestGeneration
        isSearchingMessages = true

        var payload: [String: JSONValue] = [
            "query": .string(trimmed),
            "scope": .string(scope.rawValue),
            "limit": .int(Int64(max(1, limit))),
        ]
        if let conversationId, !conversationId.isEmpty {
            payload["conversationId"] = .string(conversationId)
        }

        let response: SearchMessagesResult? = await executeCommand("search_messages", payload: payload)
        guard requestGeneration == searchRequestGeneration else { return }
        isSearchingMessages = false
        if let response {
            messageSearchResults = response.results
        }
    }

    public func clearMessageSearch() {
        searchRequestGeneration &+= 1
        messageSearchResults = []
        isSearchingMessages = false
    }

    public func refreshBackgroundTasks() async {
        if let response: BackgroundTaskListResult = await executeCommand("list_background_tasks") {
            activeTasks = sortAndCapTasks(response.tasks)
        }
    }

    public func cancelBackgroundTask(_ taskId: String) async -> Bool {
        let response: CancelBackgroundTaskResult? = await executeCommand(
            "cancel_background_task",
            payload: ["taskId": .string(taskId)]
        )
        return response?.cancelled ?? false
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

    public func refreshModels(backend: AgentBackend? = nil, refresh: Bool = false) async {
        var payload: [String: JSONValue] = [:]
        if let backend {
            payload["backend"] = .string(backend.rawValue)
        }
        if refresh {
            payload["refresh"] = .bool(true)
        }
        let trackedBackend = backend ?? daemonStatus?.agent.backend ?? configuration?.settings.agentBackend
        if !refresh, let trackedBackend, loadingModelBackends.contains(trackedBackend) {
            return
        }
        let activeGeneration = generation
        if let trackedBackend {
            loadingModelCounts[trackedBackend, default: 0] += 1
            loadingModelBackends.insert(trackedBackend)
        }
        defer {
            if let trackedBackend {
                let nextCount = (loadingModelCounts[trackedBackend] ?? 1) - 1
                if nextCount <= 0 {
                    loadingModelCounts.removeValue(forKey: trackedBackend)
                    loadingModelBackends.remove(trackedBackend)
                } else {
                    loadingModelCounts[trackedBackend] = nextCount
                }
            }
        }
        if let snapshot: ModelCatalogSnapshot = await executeCommand("get_models", payload: payload),
           activeGeneration == generation {
            modelCatalogs[snapshot.backend] = snapshot
        }
    }

    public func models(for backend: AgentBackend) -> [ModelCatalogEntry] {
        modelCatalogs[backend]?.models ?? []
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
            if let reconnectError, lastError == reconnectError {
                lastError = nil
            }
            reconnectError = nil
            startPresenceLoop(generation: generation)
            Task { [weak self] in
                await self?.sendPushRegistration()
            }
            if conversations.isEmpty {
                Task { [weak self] in
                    await self?.hydrateFromCache(hostId: hostId)
                }
            }
            if let session = wsSession {
                let includeArchived = showArchived
                var threadsToResubscribe = subscribedThreadIds
                if let selectedId = selectedConversationId {
                    threadsToResubscribe.insert(selectedId)
                }
                if let mainConversationId {
                    threadsToResubscribe.insert(mainConversationId)
                }
                subscribedThreadIds.formUnion(threadsToResubscribe)
                let sortedThreads = threadsToResubscribe.sorted()
                var afterSeqByThread: [String: Int] = [:]
                for threadId in sortedThreads {
                    if let seq = messagesByConversation[threadId]?.last?.seq {
                        afterSeqByThread[threadId] = seq
                    }
                }
                let shouldSubscribeLogs = logsSubscribed
                let cursor = lastLogCursor
                let activeGeneration = generation
                Task { [weak self] in
                    guard let self, self.generation == activeGeneration else { return }
                    try? await session.send(.subscribeShell(includeArchived: includeArchived))
                    for threadId in sortedThreads {
                        guard self.generation == activeGeneration else { return }
                        await self.sendSubscribeThread(conversationId: threadId, afterSeq: afterSeqByThread[threadId])
                    }
                    if shouldSubscribeLogs {
                        guard self.generation == activeGeneration else { return }
                        try? await session.send(.subscribeLogs(cursor: cursor))
                    }
                }
            }

        case .pong:
            break

        case .shellSnapshot(_, let snapshotConversations, let status, let jobs, let snapshotMainConversation, let snapshotSideChats, let snapshotActiveTasks):
            daemonStatus = status
            if let activeBackend = status.agent.backend,
               modelCatalogs[activeBackend] == nil,
               !loadingModelBackends.contains(activeBackend),
               wsSession != nil {
                let activeGeneration = generation
                Task { [weak self] in
                    guard let self, self.generation == activeGeneration else { return }
                    await self.refreshModels(backend: activeBackend)
                }
            }
            scheduledJobs = jobs
            var mergedById: [String: ConversationSummary] = [:]
            for item in snapshotConversations {
                mergedById[item.id] = item
            }
            if let snapshotSideChats {
                for item in snapshotSideChats {
                    mergedById[item.id] = item
                }
            }
            if let snapshotMainConversation {
                mergedById[snapshotMainConversation.id] = snapshotMainConversation
            }
            let mergedConversations = Array(mergedById.values)
            conversations = sortConversations(mergedConversations)
            if let snapshotActiveTasks {
                activeTasks = sortAndCapTasks(snapshotActiveTasks)
            }
            let resolvedMain = snapshotMainConversation ?? mergedConversations.first(where: { $0.kind == .main })
            if let resolvedMain {
                mainConversationId = resolvedMain.id
                if selectedConversationId == nil {
                    selectedConversationId = resolvedMain.id
                }
                let wasAlreadySubscribed = subscribedThreadIds.contains(resolvedMain.id)
                subscribedThreadIds.insert(resolvedMain.id)
                if !wasAlreadySubscribed, wsSession != nil {
                    let mainId = resolvedMain.id
                    let afterSeq = messagesByConversation[mainId]?.last?.seq
                    let activeGeneration = generation
                    Task { [weak self] in
                        guard let self, self.generation == activeGeneration else { return }
                        await self.sendSubscribeThread(conversationId: mainId, afterSeq: afterSeq)
                    }
                }
            }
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
            for conversation in mergedConversations {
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
            let wasDeltaSync = consumePendingThreadSubscription(for: conversationId)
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

        case .taskUpdated(let task):
            upsertBackgroundTask(task)
        }
    }

    private func openConnection(generation activeGeneration: UInt64) async {
        guard activeGeneration == generation else { return }
        guard let baseURL = currentBaseURL, let token = currentToken else { return }

        pendingThreadSubscriptions = [:]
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
                reconnectError = error.localizedDescription
                lastError = error.localizedDescription
                connectionState = .error(error.localizedDescription)
                scheduleReconnect(generation: activeGeneration)
            }
        } catch {
            guard activeGeneration == generation else { return }
            reconnectError = error.localizedDescription
            lastError = error.localizedDescription
            connectionState = .error(error.localizedDescription)
            scheduleReconnect(generation: activeGeneration)
        }
    }

    private func handleSessionEnded(reason: SkyDisconnectReason?, generation activeGeneration: UInt64) {
        guard activeGeneration == generation else { return }
        livenessTask?.cancel()
        livenessTask = nil
        presenceTask?.cancel()
        presenceTask = nil
        wsSession = nil
        pendingThreadSubscriptions = [:]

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
            reconnectError = message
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
        pendingThreadSubscriptions = [:]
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
        presenceTask?.cancel()
        presenceTask = nil
    }

    private func sendSubscribeThread(conversationId: String, afterSeq: Int?) async {
        subscribedThreadIds.insert(conversationId)
        guard let session = wsSession else { return }
        let entry = PendingThreadSubscription(id: UUID(), isDelta: afterSeq != nil)
        pendingThreadSubscriptions[conversationId, default: []].append(entry)
        do {
            try await session.send(.subscribeThread(conversationId: conversationId, afterSeq: afterSeq, limit: 50))
        } catch {
            removePendingThreadSubscription(id: entry.id, conversationId: conversationId)
        }
    }

    private func consumePendingThreadSubscription(for conversationId: String) -> Bool {
        guard var queue = pendingThreadSubscriptions[conversationId], !queue.isEmpty else {
            return false
        }
        let first = queue.removeFirst()
        if queue.isEmpty {
            pendingThreadSubscriptions.removeValue(forKey: conversationId)
        } else {
            pendingThreadSubscriptions[conversationId] = queue
        }
        return first.isDelta
    }

    private func removePendingThreadSubscription(id: UUID, conversationId: String) {
        guard var queue = pendingThreadSubscriptions[conversationId] else {
            return
        }
        queue.removeAll { $0.id == id }
        if queue.isEmpty {
            pendingThreadSubscriptions.removeValue(forKey: conversationId)
        } else {
            pendingThreadSubscriptions[conversationId] = queue
        }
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
        if conversation.kind == .main {
            mainConversationId = conversation.id
        } else if !showArchived && conversation.archivedAt != nil {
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

    private func upsertBackgroundTask(_ task: BackgroundTaskSummary) {
        if let index = activeTasks.firstIndex(where: { $0.id == task.id }) {
            activeTasks[index] = task
        } else {
            activeTasks.append(task)
        }
        activeTasks = sortAndCapTasks(activeTasks)
    }

    private func sortAndCapTasks(_ tasks: [BackgroundTaskSummary]) -> [BackgroundTaskSummary] {
        let sorted = tasks.sorted { lhs, rhs in
            if lhs.startedAt != rhs.startedAt {
                return lhs.startedAt > rhs.startedAt
            }
            return lhs.id < rhs.id
        }
        if sorted.count > 20 {
            return Array(sorted.prefix(20))
        }
        return sorted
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
        subscribedThreadIds.remove(id)
        pendingThreadSubscriptions.removeValue(forKey: id)
        if lastSettledSideChat?.id == id {
            lastSettledSideChat = nil
        }
        if mainConversationId == id {
            mainConversationId = nil
        }
        if selectedConversationId == id {
            selectedConversationId = mainConversationId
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
            if lhs.kind != rhs.kind {
                return lhs.kind == .main
            }
            let lhsPinned = lhs.pinnedAt != nil
            let rhsPinned = rhs.pinnedAt != nil
            if lhsPinned != rhsPinned {
                return lhsPinned
            }
            if let lhsPinnedAt = lhs.pinnedAt, let rhsPinnedAt = rhs.pinnedAt, lhsPinnedAt != rhsPinnedAt {
                return lhsPinnedAt > rhsPinnedAt
            }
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
            if mainConversationId == nil {
                mainConversationId = conversations.first(where: { $0.kind == .main })?.id
            }
            if selectedConversationId == nil, let mainConversationId {
                selectedConversationId = mainConversationId
            }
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
