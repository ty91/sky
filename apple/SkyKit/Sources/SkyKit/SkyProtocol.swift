import Foundation

public enum JSONValue: Codable, Sendable, Equatable, Hashable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let boolValue = try? container.decode(Bool.self) {
            self = .bool(boolValue)
        } else if let intValue = try? container.decode(Int64.self) {
            self = .int(intValue)
        } else if let doubleValue = try? container.decode(Double.self) {
            self = .double(doubleValue)
        } else if let stringValue = try? container.decode(String.self) {
            self = .string(stringValue)
        } else if let arrayValue = try? container.decode([JSONValue].self) {
            self = .array(arrayValue)
        } else if let objectValue = try? container.decode([String: JSONValue].self) {
            self = .object(objectValue)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let value):
            try container.encode(value)
        case .int(let value):
            try container.encode(value)
        case .double(let value):
            try container.encode(value)
        case .string(let value):
            try container.encode(value)
        case .array(let value):
            try container.encode(value)
        case .object(let value):
            try container.encode(value)
        }
    }

    public func decode<T: Decodable>(_ type: T.Type, using decoder: JSONDecoder = JSONDecoder()) throws -> T {
        let data = try JSONEncoder().encode(self)
        return try decoder.decode(type, from: data)
    }

    public static func fromEncodable<T: Encodable>(_ value: T, using encoder: JSONEncoder = JSONEncoder()) throws -> JSONValue {
        let data = try encoder.encode(value)
        return try JSONDecoder().decode(JSONValue.self, from: data)
    }
}

public struct SkyWireError: Codable, Sendable, Equatable, Hashable {
    public let code: String
    public let message: String?
    public let details: [String: JSONValue]?

    public init(code: String, message: String? = nil, details: [String: JSONValue]? = nil) {
        self.code = code
        self.message = message
        self.details = details
    }
}

public struct SkyHTTPErrorEnvelope: Codable, Sendable, Equatable {
    public let error: SkyWireError
}

public enum DevicePlatform: String, Codable, Sendable, Equatable, Hashable, CaseIterable {
    case macos
    case ios
    case cli
    case other
}

public struct HostIdentity: Codable, Sendable, Equatable, Hashable {
    public let protocolVersion: Int
    public let hostId: String
    public let hostname: String
    public let productVersion: String
    public let port: Int
    public let tailscaleIps: [String]
    public let magicDnsName: String?

    public init(
        protocolVersion: Int = 1,
        hostId: String,
        hostname: String,
        productVersion: String,
        port: Int,
        tailscaleIps: [String] = [],
        magicDnsName: String? = nil
    ) {
        self.protocolVersion = protocolVersion
        self.hostId = hostId
        self.hostname = hostname
        self.productVersion = productVersion
        self.port = port
        self.tailscaleIps = tailscaleIps
        self.magicDnsName = magicDnsName
    }
}

public struct PairedDevice: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let platform: DevicePlatform
    public let isLocal: Bool
    public let createdAt: Int64
    public let lastSeenAt: Int64?

    public init(
        id: String,
        name: String,
        platform: DevicePlatform,
        isLocal: Bool,
        createdAt: Int64,
        lastSeenAt: Int64? = nil
    ) {
        self.id = id
        self.name = name
        self.platform = platform
        self.isLocal = isLocal
        self.createdAt = createdAt
        self.lastSeenAt = lastSeenAt
    }
}

public struct PairingCodeGrant: Codable, Sendable, Equatable, Hashable {
    public let code: String
    public let expiresAt: String
    public let hostId: String
    public let hostname: String
    public let port: Int
    public let endpoints: [String]

    public init(
        code: String,
        expiresAt: String,
        hostId: String,
        hostname: String,
        port: Int,
        endpoints: [String]
    ) {
        self.code = code
        self.expiresAt = expiresAt
        self.hostId = hostId
        self.hostname = hostname
        self.port = port
        self.endpoints = endpoints
    }
}

public struct PairResponse: Codable, Sendable, Equatable, Hashable {
    public let device: PairedDevice
    public let token: String
    public let hostId: String
    public let hostname: String

    public init(device: PairedDevice, token: String, hostId: String, hostname: String) {
        self.device = device
        self.token = token
        self.hostId = hostId
        self.hostname = hostname
    }
}

public enum RuntimeState: String, Codable, Sendable, Equatable, Hashable {
    case starting
    case ready
    case needsConfiguration = "needs_configuration"
    case degraded
    case draining
}

public enum RuntimeKind: String, Codable, Sendable, Equatable, Hashable {
    case node
    case standalone
}

public enum AgentBackend: String, Codable, Sendable, Equatable, Hashable, CaseIterable {
    case pi
    case claudeAgentSDK = "claude-agent-sdk"
    case agyAcp = "agy-acp"

    public var defaultModelIds: [String] {
        switch self {
        case .claudeAgentSDK:
            return [
                "anthropic/claude-opus-4-6",
                "anthropic/claude-sonnet-4-6",
                "anthropic/claude-haiku-4-5",
            ]
        case .agyAcp:
            return [
                "antigravity/gemini-4-neon",
            ]
        case .pi:
            return [
                "anthropic/claude-opus-4-6",
                "anthropic/claude-sonnet-4-6",
                "openai/gpt-5",
            ]
        }
    }

    public func isModelCompatible(_ modelId: String) -> Bool {
        let trimmed = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        switch self {
        case .agyAcp:
            return trimmed.hasPrefix("antigravity/")
        case .claudeAgentSDK:
            return trimmed.hasPrefix("anthropic/")
        case .pi:
            return !trimmed.hasPrefix("antigravity/")
        }
    }
}

public enum AgentEffort: String, Codable, Sendable, Equatable, Hashable, CaseIterable {
    case medium
    case high
    case xhigh
}

public enum ModelCatalogSource: String, Codable, Sendable, Equatable, Hashable {
    case live
    case fallback
}

public struct ModelCatalogEntry: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let supportedEfforts: [AgentEffort]?

    public init(
        id: String,
        name: String,
        supportedEfforts: [AgentEffort]? = nil
    ) {
        self.id = id
        self.name = name
        self.supportedEfforts = supportedEfforts
    }
}

public struct ModelCatalogSnapshot: Codable, Sendable, Equatable, Hashable {
    public let backend: AgentBackend
    public let models: [ModelCatalogEntry]
    public let source: ModelCatalogSource
    public let fetchedAt: String

    public init(
        backend: AgentBackend,
        models: [ModelCatalogEntry],
        source: ModelCatalogSource,
        fetchedAt: String
    ) {
        self.backend = backend
        self.models = models
        self.source = source
        self.fetchedAt = fetchedAt
    }
}

public enum HostGatewayState: String, Codable, Sendable, Equatable, Hashable {
    case starting
    case listening
    case failed
    case stopped
}

public struct HostGatewayError: Codable, Sendable, Equatable, Hashable {
    public let code: String

    public init(code: String) {
        self.code = code
    }
}

public struct HostGatewayStatus: Codable, Sendable, Equatable, Hashable {
    public let state: HostGatewayState
    public let hostId: String
    public let hosts: [String]
    public let port: Int
    public let tailscaleIps: [String]
    public let magicDnsName: String?
    public let error: HostGatewayError?

    public init(
        state: HostGatewayState,
        hostId: String,
        hosts: [String],
        port: Int,
        tailscaleIps: [String],
        magicDnsName: String?,
        error: HostGatewayError?
    ) {
        self.state = state
        self.hostId = hostId
        self.hosts = hosts
        self.port = port
        self.tailscaleIps = tailscaleIps
        self.magicDnsName = magicDnsName
        self.error = error
    }
}

public enum SupervisionMode: String, Codable, Sendable, Equatable, Hashable {
    case launchd
    case foreground
}

public enum DaemonProcessState: String, Codable, Sendable, Equatable, Hashable {
    case running
    case stopping
}

public struct DaemonSupervision: Codable, Sendable, Equatable, Hashable {
    public let mode: SupervisionMode

    public init(mode: SupervisionMode) {
        self.mode = mode
    }
}

public struct DaemonProcess: Codable, Sendable, Equatable, Hashable {
    public let pid: Int
    public let state: DaemonProcessState
    public let startedAt: String
    public let uptimeMs: Int64

    public init(pid: Int, state: DaemonProcessState, startedAt: String, uptimeMs: Int64) {
        self.pid = pid
        self.state = state
        self.startedAt = startedAt
        self.uptimeMs = uptimeMs
    }
}

public struct DaemonRuntime: Codable, Sendable, Equatable, Hashable {
    public let kind: RuntimeKind
    public let state: RuntimeState

    public init(kind: RuntimeKind, state: RuntimeState) {
        self.kind = kind
        self.state = state
    }
}

public struct DaemonAgent: Codable, Sendable, Equatable, Hashable {
    public let backend: AgentBackend?
    public let model: String?

    public init(backend: AgentBackend?, model: String?) {
        self.backend = backend
        self.model = model
    }
}

public struct DaemonRecentError: Codable, Sendable, Equatable, Hashable {
    public let code: String
    public let at: String

    public init(code: String, at: String) {
        self.code = code
        self.at = at
    }
}

public struct DaemonStatus: Codable, Sendable, Equatable, Hashable {
    public let instanceId: String
    public let supervision: DaemonSupervision
    public let process: DaemonProcess
    public let runtime: DaemonRuntime
    public let productVersion: String
    public let agent: DaemonAgent
    public let host: HostGatewayStatus?
    public let activeWorkCount: Int
    public let recentErrors: [DaemonRecentError]

    public init(
        instanceId: String,
        supervision: DaemonSupervision,
        process: DaemonProcess,
        runtime: DaemonRuntime,
        productVersion: String,
        agent: DaemonAgent,
        host: HostGatewayStatus? = nil,
        activeWorkCount: Int,
        recentErrors: [DaemonRecentError] = []
    ) {
        self.instanceId = instanceId
        self.supervision = supervision
        self.process = process
        self.runtime = runtime
        self.productVersion = productVersion
        self.agent = agent
        self.host = host
        self.activeWorkCount = activeWorkCount
        self.recentErrors = recentErrors
    }
}

public enum ConversationSource: String, Codable, Sendable, Equatable, Hashable {
    case app
    case slackDM = "slack_dm"
    case scheduled
}

public enum ConversationKind: String, Codable, Sendable, Equatable, Hashable, CaseIterable {
    case main
    case side
}

public enum MemoryPolicy: String, Codable, Sendable, Equatable, Hashable, CaseIterable {
    case include
    case exclude
}

public enum ChatMessageOrigin: String, Codable, Sendable, Equatable, Hashable, CaseIterable {
    case user
    case assistant
    case proactive
    case promoted
    case system
}

public struct ActiveSegmentSummary: Codable, Sendable, Equatable, Hashable {
    public let id: String
    public let segmentIndex: Int
    public let turnCount: Int
    public let lastInputTokens: Int
    public let lastCacheReadTokens: Int
    public let lastCacheWriteTokens: Int
    public let startedAt: Double
    public let lastTurnAt: Double?

    public var cacheHitRate: Double? {
        lastInputTokens > 0 ? Double(lastCacheReadTokens) / Double(lastInputTokens) : nil
    }

    public init(
        id: String,
        segmentIndex: Int,
        turnCount: Int,
        lastInputTokens: Int,
        lastCacheReadTokens: Int,
        lastCacheWriteTokens: Int,
        startedAt: Double,
        lastTurnAt: Double? = nil
    ) {
        self.id = id
        self.segmentIndex = segmentIndex
        self.turnCount = turnCount
        self.lastInputTokens = lastInputTokens
        self.lastCacheReadTokens = lastCacheReadTokens
        self.lastCacheWriteTokens = lastCacheWriteTokens
        self.startedAt = startedAt
        self.lastTurnAt = lastTurnAt
    }
}

public enum ConversationSegmentStatus: String, Codable, Sendable, Equatable, Hashable {
    case active
    case rolledOver = "rolled_over"
    case closed
}

public struct ConversationSegmentRecord: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let conversationId: String
    public let segmentIndex: Int
    public let backend: String
    public let sessionId: String
    public let resumeRef: String?
    public let model: String
    public let status: ConversationSegmentStatus
    public let startSeq: Int
    public let endSeq: Int?
    public let turnCount: Int
    public let lastInputTokens: Int
    public let lastCacheReadTokens: Int
    public let lastCacheWriteTokens: Int
    public let handoffSummary: String?
    public let lastTurnAt: Double?
    public let createdAt: Double
    public let closedAt: Double?

    public init(
        id: String,
        conversationId: String,
        segmentIndex: Int,
        backend: String,
        sessionId: String,
        resumeRef: String? = nil,
        model: String,
        status: ConversationSegmentStatus,
        startSeq: Int,
        endSeq: Int? = nil,
        turnCount: Int = 0,
        lastInputTokens: Int = 0,
        lastCacheReadTokens: Int = 0,
        lastCacheWriteTokens: Int = 0,
        handoffSummary: String? = nil,
        lastTurnAt: Double? = nil,
        createdAt: Double,
        closedAt: Double? = nil
    ) {
        self.id = id
        self.conversationId = conversationId
        self.segmentIndex = segmentIndex
        self.backend = backend
        self.sessionId = sessionId
        self.resumeRef = resumeRef
        self.model = model
        self.status = status
        self.startSeq = startSeq
        self.endSeq = endSeq
        self.turnCount = turnCount
        self.lastInputTokens = lastInputTokens
        self.lastCacheReadTokens = lastCacheReadTokens
        self.lastCacheWriteTokens = lastCacheWriteTokens
        self.handoffSummary = handoffSummary
        self.lastTurnAt = lastTurnAt
        self.createdAt = createdAt
        self.closedAt = closedAt
    }
}

public enum MainPendingDeltaKind: String, Codable, Sendable, Equatable, Hashable {
    case proactiveDelivered = "proactive_delivered"
    case sideChatPromoted = "side_chat_promoted"
    case taskCompleted = "task_completed"
    case memoryUpdated = "memory_updated"
}

public struct MainPendingDeltaRecord: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let kind: MainPendingDeltaKind
    public let sourceId: String?
    public let summary: String
    public let createdAt: Double
    public let consumedSegmentId: String?
    public let consumedAt: Double?

    public init(
        id: String,
        kind: MainPendingDeltaKind,
        sourceId: String? = nil,
        summary: String,
        createdAt: Double,
        consumedSegmentId: String? = nil,
        consumedAt: Double? = nil
    ) {
        self.id = id
        self.kind = kind
        self.sourceId = sourceId
        self.summary = summary
        self.createdAt = createdAt
        self.consumedSegmentId = consumedSegmentId
        self.consumedAt = consumedAt
    }
}

public enum BackgroundTaskStatus: String, Codable, Sendable, Equatable, Hashable, CaseIterable {
    case running
    case completed
    case failed
    case cancelled
}

public struct BackgroundTaskSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let title: String
    public let status: BackgroundTaskStatus
    public let sourceConversationId: String
    public let startedAt: Double
    public let completedAt: Double?
    public let summary: String?
    public let error: String?
    public let spillPath: String?

    public init(
        id: String,
        title: String,
        status: BackgroundTaskStatus,
        sourceConversationId: String,
        startedAt: Double,
        completedAt: Double? = nil,
        summary: String? = nil,
        error: String? = nil,
        spillPath: String? = nil
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.sourceConversationId = sourceConversationId
        self.startedAt = startedAt
        self.completedAt = completedAt
        self.summary = summary
        self.error = error
        self.spillPath = spillPath
    }
}

public enum MessageSearchScope: String, Codable, Sendable, Equatable, Hashable, CaseIterable {
    case all
    case main
    case side
}

public enum MemoryDocumentStatus: String, Codable, Sendable, Equatable, Hashable {
    case available
    case missing
    case unreadable
    case tooLarge = "too_large"
}

public struct MemoryDocumentSnapshot: Codable, Sendable, Equatable, Hashable {
    public let relativePath: String
    public let status: MemoryDocumentStatus
    public let sizeBytes: Int64?
    public let modifiedAt: String?
    public let content: String?

    public init(
        relativePath: String,
        status: MemoryDocumentStatus,
        sizeBytes: Int64? = nil,
        modifiedAt: String? = nil,
        content: String? = nil
    ) {
        self.relativePath = relativePath
        self.status = status
        self.sizeBytes = sizeBytes
        self.modifiedAt = modifiedAt
        self.content = content
    }
}

public struct MemoryEpisodeSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { relativePath }
    public let key: String
    public let relativePath: String
    public let title: String
    public let date: String
    public let preview: String
    public let sizeBytes: Int64
    public let modifiedAt: String

    public init(
        key: String,
        relativePath: String,
        title: String,
        date: String,
        preview: String,
        sizeBytes: Int64,
        modifiedAt: String
    ) {
        self.key = key
        self.relativePath = relativePath
        self.title = title
        self.date = date
        self.preview = preview
        self.sizeBytes = sizeBytes
        self.modifiedAt = modifiedAt
    }
}

public struct WorkspaceMemoryOverview: Codable, Sendable, Equatable, Hashable {
    public let coreMemory: MemoryDocumentSnapshot
    public let workingState: MemoryDocumentSnapshot
    public let dailyEpisodes: [MemoryEpisodeSummary]
    public let weeklyEpisodes: [MemoryEpisodeSummary]
    public let monthlyEpisodes: [MemoryEpisodeSummary]

    public init(
        coreMemory: MemoryDocumentSnapshot,
        workingState: MemoryDocumentSnapshot,
        dailyEpisodes: [MemoryEpisodeSummary] = [],
        weeklyEpisodes: [MemoryEpisodeSummary] = [],
        monthlyEpisodes: [MemoryEpisodeSummary] = []
    ) {
        self.coreMemory = coreMemory
        self.workingState = workingState
        self.dailyEpisodes = dailyEpisodes
        self.weeklyEpisodes = weeklyEpisodes
        self.monthlyEpisodes = monthlyEpisodes
    }
}

public struct ConversationLink: Codable, Sendable, Equatable, Hashable {
    public let provider: String
    public let externalId: String

    public init(provider: String, externalId: String) {
        self.provider = provider
        self.externalId = externalId
    }
}

public enum ToolActivityStatus: String, Codable, Sendable, Equatable, Hashable {
    case running
    case completed
    case error
}

public struct ActiveToolActivity: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { toolCallId }
    public let toolCallId: String
    public let toolName: String
    public var status: ToolActivityStatus
    public var summary: String?

    public init(
        toolCallId: String,
        toolName: String,
        status: ToolActivityStatus,
        summary: String? = nil
    ) {
        self.toolCallId = toolCallId
        self.toolName = toolName
        self.status = status
        self.summary = summary
    }
}

public struct ActiveTurnSummary: Codable, Sendable, Equatable, Hashable {
    public let turnId: String
    public let assistantMessageId: String
    public let startedAt: Int64
    public var tools: [ActiveToolActivity]
    public var text: String?
    public var conversationId: String?

    public init(
        turnId: String,
        assistantMessageId: String,
        startedAt: Int64,
        tools: [ActiveToolActivity] = [],
        text: String? = nil,
        conversationId: String? = nil
    ) {
        self.turnId = turnId
        self.assistantMessageId = assistantMessageId
        self.startedAt = startedAt
        self.tools = tools
        self.text = text
        self.conversationId = conversationId
    }
}

public enum ChatMessageRole: String, Codable, Sendable, Equatable, Hashable {
    case user
    case assistant
    case system
}

public enum ChatMessageStatus: String, Codable, Sendable, Equatable, Hashable {
    case streaming
    case completed
    case interrupted
    case failed
}

public struct ConversationSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public var title: String?
    public let source: ConversationSource
    public let kind: ConversationKind
    public var memoryPolicy: MemoryPolicy
    public let parentMessageId: String?
    public var pinnedAt: Double?
    public var model: String?
    public var archivedAt: Int64?
    public var lastMessageAt: Int64?
    public var lastReadSeq: Int
    public var links: [ConversationLink]
    public let createdAt: Int64
    public var updatedAt: Int64
    public var lastMessagePreview: String?
    public var lastMessageRole: ChatMessageRole?
    public var messageCount: Int
    public var latestSeq: Int
    public var unreadCount: Int
    public var activeTurn: ActiveTurnSummary?
    public var activeSegment: ActiveSegmentSummary?

    public init(
        id: String,
        title: String? = nil,
        source: ConversationSource = .app,
        kind: ConversationKind = .side,
        memoryPolicy: MemoryPolicy = .exclude,
        parentMessageId: String? = nil,
        pinnedAt: Double? = nil,
        model: String? = nil,
        archivedAt: Int64? = nil,
        lastMessageAt: Int64? = nil,
        lastReadSeq: Int = 0,
        links: [ConversationLink] = [],
        createdAt: Int64,
        updatedAt: Int64,
        lastMessagePreview: String? = nil,
        lastMessageRole: ChatMessageRole? = nil,
        messageCount: Int = 0,
        latestSeq: Int = 0,
        unreadCount: Int = 0,
        activeTurn: ActiveTurnSummary? = nil,
        activeSegment: ActiveSegmentSummary? = nil
    ) {
        self.id = id
        self.title = title
        self.source = source
        self.kind = kind
        self.memoryPolicy = memoryPolicy
        self.parentMessageId = parentMessageId
        self.pinnedAt = pinnedAt
        self.model = model
        self.archivedAt = archivedAt
        self.lastMessageAt = lastMessageAt
        self.lastReadSeq = lastReadSeq
        self.links = links
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.lastMessagePreview = lastMessagePreview
        self.lastMessageRole = lastMessageRole
        self.messageCount = messageCount
        self.latestSeq = latestSeq
        self.unreadCount = unreadCount
        self.activeTurn = activeTurn
        self.activeSegment = activeSegment
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case title
        case source
        case kind
        case memoryPolicy
        case parentMessageId
        case pinnedAt
        case model
        case archivedAt
        case lastMessageAt
        case lastReadSeq
        case links
        case createdAt
        case updatedAt
        case lastMessagePreview
        case lastMessageRole
        case messageCount
        case latestSeq
        case unreadCount
        case activeTurn
        case activeSegment
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(String.self, forKey: .id)
        self.title = try container.decodeIfPresent(String.self, forKey: .title)
        self.source = try container.decodeIfPresent(ConversationSource.self, forKey: .source) ?? .app
        self.kind = try container.decodeIfPresent(ConversationKind.self, forKey: .kind) ?? .side
        self.memoryPolicy = try container.decodeIfPresent(MemoryPolicy.self, forKey: .memoryPolicy) ?? .exclude
        self.parentMessageId = try container.decodeIfPresent(String.self, forKey: .parentMessageId)
        self.pinnedAt = try container.decodeIfPresent(Double.self, forKey: .pinnedAt)
        self.model = try container.decodeIfPresent(String.self, forKey: .model)
        self.archivedAt = try container.decodeIfPresent(Int64.self, forKey: .archivedAt)
        self.lastMessageAt = try container.decodeIfPresent(Int64.self, forKey: .lastMessageAt)
        self.lastReadSeq = try container.decodeIfPresent(Int.self, forKey: .lastReadSeq) ?? 0
        self.links = try container.decodeIfPresent([ConversationLink].self, forKey: .links) ?? []
        self.createdAt = try container.decode(Int64.self, forKey: .createdAt)
        self.updatedAt = try container.decode(Int64.self, forKey: .updatedAt)
        self.lastMessagePreview = try container.decodeIfPresent(String.self, forKey: .lastMessagePreview)
        self.lastMessageRole = try container.decodeIfPresent(ChatMessageRole.self, forKey: .lastMessageRole)
        self.messageCount = try container.decodeIfPresent(Int.self, forKey: .messageCount) ?? 0
        self.latestSeq = try container.decodeIfPresent(Int.self, forKey: .latestSeq) ?? 0
        self.unreadCount = try container.decodeIfPresent(Int.self, forKey: .unreadCount) ?? 0
        self.activeTurn = try container.decodeIfPresent(ActiveTurnSummary.self, forKey: .activeTurn)
        self.activeSegment = try container.decodeIfPresent(ActiveSegmentSummary.self, forKey: .activeSegment)
    }
}

public struct ConversationAttachment: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let conversationId: String
    public let messageId: String?
    public let filename: String
    public let mimeType: String
    public let sizeBytes: Int64
    public let storagePath: String?
    public let createdAt: Int64

    public init(
        id: String,
        conversationId: String,
        messageId: String? = nil,
        filename: String,
        mimeType: String,
        sizeBytes: Int64,
        storagePath: String? = nil,
        createdAt: Int64
    ) {
        self.id = id
        self.conversationId = conversationId
        self.messageId = messageId
        self.filename = filename
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.storagePath = storagePath
        self.createdAt = createdAt
    }
}

public struct ChatMessage: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let seq: Int
    public let id: String
    public let conversationId: String
    public let turnId: String?
    public let commandId: String?
    public let role: ChatMessageRole
    public let origin: ChatMessageOrigin?
    public var status: ChatMessageStatus
    public var content: String
    public let externalId: String?
    public let createdAt: Int64
    public var updatedAt: Int64
    public var attachments: [ConversationAttachment]

    public init(
        seq: Int,
        id: String,
        conversationId: String,
        turnId: String? = nil,
        commandId: String? = nil,
        role: ChatMessageRole,
        origin: ChatMessageOrigin? = nil,
        status: ChatMessageStatus,
        content: String,
        externalId: String? = nil,
        createdAt: Int64,
        updatedAt: Int64,
        attachments: [ConversationAttachment] = []
    ) {
        self.seq = seq
        self.id = id
        self.conversationId = conversationId
        self.turnId = turnId
        self.commandId = commandId
        self.role = role
        self.origin = origin
        self.status = status
        self.content = content
        self.externalId = externalId
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.attachments = attachments
    }

    private enum CodingKeys: String, CodingKey {
        case seq
        case id
        case conversationId
        case turnId
        case commandId
        case role
        case origin
        case status
        case content
        case externalId
        case createdAt
        case updatedAt
        case attachments
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.seq = try container.decode(Int.self, forKey: .seq)
        self.id = try container.decode(String.self, forKey: .id)
        self.conversationId = try container.decode(String.self, forKey: .conversationId)
        self.turnId = try container.decodeIfPresent(String.self, forKey: .turnId)
        self.commandId = try container.decodeIfPresent(String.self, forKey: .commandId)
        self.role = try container.decode(ChatMessageRole.self, forKey: .role)
        self.origin = try container.decodeIfPresent(ChatMessageOrigin.self, forKey: .origin)
        self.status = try container.decode(ChatMessageStatus.self, forKey: .status)
        self.content = try container.decode(String.self, forKey: .content)
        self.externalId = try container.decodeIfPresent(String.self, forKey: .externalId)
        self.createdAt = try container.decode(Int64.self, forKey: .createdAt)
        self.updatedAt = try container.decode(Int64.self, forKey: .updatedAt)
        self.attachments = try container.decodeIfPresent([ConversationAttachment].self, forKey: .attachments) ?? []
    }
}

public struct MessageSearchResult: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { message.id }
    public let message: ChatMessage
    public let conversationId: String
    public let conversationKind: ConversationKind
    public let conversationTitle: String?
    public let snippet: String

    public init(
        message: ChatMessage,
        conversationId: String,
        conversationKind: ConversationKind,
        conversationTitle: String? = nil,
        snippet: String
    ) {
        self.message = message
        self.conversationId = conversationId
        self.conversationKind = conversationKind
        self.conversationTitle = conversationTitle
        self.snippet = snippet
    }
}

public struct MessagesPage: Codable, Sendable, Equatable {
    public let conversationId: String
    public let messages: [ChatMessage]
    public let hasMore: Bool
    public let oldestSeq: Int?
    public let latestSeq: Int?

    public init(
        conversationId: String,
        messages: [ChatMessage],
        hasMore: Bool,
        oldestSeq: Int?,
        latestSeq: Int?
    ) {
        self.conversationId = conversationId
        self.messages = messages
        self.hasMore = hasMore
        self.oldestSeq = oldestSeq
        self.latestSeq = latestSeq
    }
}

public struct PublicSettings: Codable, Sendable, Equatable, Hashable {
    public let agentBackend: AgentBackend
    public let model: String?
    public let effort: AgentEffort?
    public let workspace: String

    public init(
        agentBackend: AgentBackend,
        model: String?,
        effort: AgentEffort?,
        workspace: String
    ) {
        self.agentBackend = agentBackend
        self.model = model
        self.effort = effort
        self.workspace = workspace
    }
}

public enum SecretSource: String, Codable, Sendable, Equatable, Hashable {
    case stored
    case environment
}

public struct SecretMetadata: Codable, Sendable, Equatable, Hashable {
    public let configured: Bool
    public let source: SecretSource?
    public let updatedAt: String?
    public let displayHint: String?

    public init(
        configured: Bool,
        source: SecretSource?,
        updatedAt: String?,
        displayHint: String?
    ) {
        self.configured = configured
        self.source = source
        self.updatedAt = updatedAt
        self.displayHint = displayHint
    }
}

public struct ConfigurationSnapshot: Codable, Sendable, Equatable, Hashable {
    public let schemaVersion: Int
    public let revision: Int
    public let settings: PublicSettings
    public let secrets: [String: SecretMetadata]
    public let complete: Bool
    public let activeRevision: Int?
    public let restartRequired: Bool

    public init(
        schemaVersion: Int = 1,
        revision: Int,
        settings: PublicSettings,
        secrets: [String: SecretMetadata],
        complete: Bool,
        activeRevision: Int? = nil,
        restartRequired: Bool = false
    ) {
        self.schemaVersion = schemaVersion
        self.revision = revision
        self.settings = settings
        self.secrets = secrets
        self.complete = complete
        self.activeRevision = activeRevision
        self.restartRequired = restartRequired
    }

    private enum CodingKeys: String, CodingKey {
        case schemaVersion
        case revision
        case settings
        case secrets
        case complete
        case activeRevision
        case restartRequired
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.schemaVersion = try container.decode(Int.self, forKey: .schemaVersion)
        self.revision = try container.decode(Int.self, forKey: .revision)
        self.settings = try container.decode(PublicSettings.self, forKey: .settings)
        self.secrets = try container.decode([String: SecretMetadata].self, forKey: .secrets)
        self.complete = try container.decode(Bool.self, forKey: .complete)
        self.activeRevision = try container.decodeIfPresent(Int.self, forKey: .activeRevision)
        self.restartRequired = try container.decodeIfPresent(Bool.self, forKey: .restartRequired) ?? false
    }
}

public enum PatchField<Value: Codable & Sendable & Equatable>: Sendable, Equatable {
    case unchanged
    case set(Value)
    case clear
}

public struct SettingsPatch: Encodable, Sendable, Equatable {
    public var agentBackend: AgentBackend?
    public var model: String?
    public var effort: PatchField<AgentEffort>
    public var workspace: String?

    public init(
        agentBackend: AgentBackend? = nil,
        model: String? = nil,
        effort: PatchField<AgentEffort> = .unchanged,
        workspace: String? = nil
    ) {
        self.agentBackend = agentBackend
        self.model = model
        self.effort = effort
        self.workspace = workspace
    }

    private enum CodingKeys: String, CodingKey {
        case agentBackend
        case model
        case effort
        case workspace
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        if let agentBackend {
            try container.encode(agentBackend, forKey: .agentBackend)
        }
        if let model {
            try container.encode(model, forKey: .model)
        }
        switch effort {
        case .unchanged:
            break
        case .set(let value):
            try container.encode(value, forKey: .effort)
        case .clear:
            try container.encodeNil(forKey: .effort)
        }
        if let workspace {
            try container.encode(workspace, forKey: .workspace)
        }
    }
}

public enum WorkspacePromptRole: RawRepresentable, Codable, Sendable, Equatable, Hashable, CaseIterable {
    case soul
    case agents
    case user
    case memory
    case working
    case unknown(String)

    public static let allCases: [WorkspacePromptRole] = [
        .soul,
        .agents,
        .user,
        .memory,
        .working,
    ]

    public var rawValue: String {
        switch self {
        case .soul:
            return "soul"
        case .agents:
            return "agents"
        case .user:
            return "user"
        case .memory:
            return "memory"
        case .working:
            return "working"
        case .unknown(let value):
            return value
        }
    }

    public var defaultFilename: String {
        switch self {
        case .soul:
            return "SOUL.md"
        case .agents:
            return "AGENTS.md"
        case .user:
            return "USER.md"
        case .memory:
            return "MEMORY.md"
        case .working:
            return "_working.md"
        case .unknown(let value):
            return value
        }
    }

    public init?(rawValue: String) {
        switch rawValue {
        case "soul":
            self = .soul
        case "agents":
            self = .agents
        case "user":
            self = .user
        case "memory":
            self = .memory
        case "working":
            self = .working
        default:
            self = .unknown(rawValue)
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let value = try container.decode(String.self)
        self = Self(rawValue: value) ?? .unknown(value)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public enum WorkspacePromptStatus: String, Codable, Sendable, Equatable, Hashable {
    case available
    case missing
    case unreadable
    case brokenSymlink = "broken_symlink"
    case nonFile = "non_file"
    case tooLarge = "too_large"
}

public enum WorkspacePromptEntryType: String, Codable, Sendable, Equatable, Hashable {
    case missing
    case file
    case symlink
    case other
}

public enum WorkspacePromptTargetState: String, Codable, Sendable, Equatable, Hashable {
    case file
    case missing
    case nonFile = "non_file"
    case unreadable
}

public struct WorkspacePromptEntryMetadata: Codable, Sendable, Equatable, Hashable {
    public let exists: Bool
    public let type: WorkspacePromptEntryType
    public let modifiedAt: String?

    public init(exists: Bool, type: WorkspacePromptEntryType, modifiedAt: String?) {
        self.exists = exists
        self.type = type
        self.modifiedAt = modifiedAt
    }
}

public struct WorkspacePromptTargetMetadata: Codable, Sendable, Equatable, Hashable {
    public let state: WorkspacePromptTargetState
    public let sizeBytes: Int64?
    public let modifiedAt: String?

    public init(state: WorkspacePromptTargetState, sizeBytes: Int64?, modifiedAt: String?) {
        self.state = state
        self.sizeBytes = sizeBytes
        self.modifiedAt = modifiedAt
    }
}

public struct WorkspacePromptEntry: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: WorkspacePromptRole { role }
    public let role: WorkspacePromptRole
    public let filename: String
    public let status: WorkspacePromptStatus
    public let entry: WorkspacePromptEntryMetadata
    public let target: WorkspacePromptTargetMetadata
    public let content: String?

    public init(
        role: WorkspacePromptRole,
        filename: String,
        status: WorkspacePromptStatus,
        entry: WorkspacePromptEntryMetadata,
        target: WorkspacePromptTargetMetadata,
        content: String?
    ) {
        self.role = role
        self.filename = filename
        self.status = status
        self.entry = entry
        self.target = target
        self.content = content
    }
}

public struct WorkspacePromptSnapshot: Codable, Sendable, Equatable, Hashable {
    public let maxContentBytes: Int
    public let prompts: [WorkspacePromptEntry]

    public init(maxContentBytes: Int, prompts: [WorkspacePromptEntry]) {
        self.maxContentBytes = maxContentBytes
        self.prompts = prompts
    }
}

public enum DiagnosticStatus: String, Codable, Sendable, Equatable, Hashable {
    case pass
    case warn
    case fail
}

public enum DiagnosticsMode: String, Codable, Sendable, Equatable, Hashable {
    case daemon
    case localFallback = "local-fallback"
}

public struct DiagnosticCheck: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let status: DiagnosticStatus
    public let summary: String
    public let detail: String?
    public let remediation: String?

    public init(
        id: String,
        status: DiagnosticStatus,
        summary: String,
        detail: String? = nil,
        remediation: String? = nil
    ) {
        self.id = id
        self.status = status
        self.summary = summary
        self.detail = detail
        self.remediation = remediation
    }
}

public struct DiagnosticsReport: Codable, Sendable, Equatable, Hashable {
    public let schemaVersion: Int
    public let mode: DiagnosticsMode
    public let overall: DiagnosticStatus
    public let checks: [DiagnosticCheck]

    public init(
        schemaVersion: Int = 1,
        mode: DiagnosticsMode,
        overall: DiagnosticStatus,
        checks: [DiagnosticCheck]
    ) {
        self.schemaVersion = schemaVersion
        self.mode = mode
        self.overall = overall
        self.checks = checks
    }
}

public enum ScheduledJobKind: String, Codable, Sendable, Equatable, Hashable {
    case once
    case cron
}

public enum ScheduledJobStatus: String, Codable, Sendable, Equatable, Hashable {
    case pending
    case running
    case done
    case cancelled
    case failed
}

public struct ScheduledJobSummary: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let title: String
    public let kind: ScheduledJobKind
    public let nextRunAt: String
    public let timezone: String
    public let target: String
    public let status: ScheduledJobStatus
    public let lastRunAt: String?
    public let runCount: Int
    public let errorSummary: String?

    public init(
        id: String,
        title: String,
        kind: ScheduledJobKind,
        nextRunAt: String,
        timezone: String,
        target: String,
        status: ScheduledJobStatus,
        lastRunAt: String? = nil,
        runCount: Int = 0,
        errorSummary: String? = nil
    ) {
        self.id = id
        self.title = title
        self.kind = kind
        self.nextRunAt = nextRunAt
        self.timezone = timezone
        self.target = target
        self.status = status
        self.lastRunAt = lastRunAt
        self.runCount = runCount
        self.errorSummary = errorSummary
    }
}

public struct ScheduledJobsResponse: Codable, Sendable, Equatable {
    public let jobs: [ScheduledJobSummary]
}

public struct PairedDevicesResponse: Codable, Sendable, Equatable {
    public let devices: [PairedDevice]
}

public enum MessageDispatchMode: String, Codable, Sendable, Equatable, Hashable {
    case queue
    case steer
}

public struct QueuedMessage: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let conversationId: String
    public let commandId: String?
    public var text: String
    public var attachments: [ConversationAttachment]
    public let createdAt: Int64

    public init(
        id: String,
        conversationId: String,
        commandId: String? = nil,
        text: String,
        attachments: [ConversationAttachment] = [],
        createdAt: Int64
    ) {
        self.id = id
        self.conversationId = conversationId
        self.commandId = commandId
        self.text = text
        self.attachments = attachments
        self.createdAt = createdAt
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case conversationId
        case commandId
        case text
        case attachments
        case createdAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(String.self, forKey: .id)
        self.conversationId = try container.decode(String.self, forKey: .conversationId)
        self.commandId = try container.decodeIfPresent(String.self, forKey: .commandId)
        self.text = try container.decode(String.self, forKey: .text)
        self.attachments = try container.decodeIfPresent([ConversationAttachment].self, forKey: .attachments) ?? []
        self.createdAt = try container.decode(Int64.self, forKey: .createdAt)
    }
}

public struct SendMessageResponse: Codable, Sendable, Equatable {
    public let deduplicated: Bool
    public let queued: Bool
    public let userMessage: ChatMessage?
    public let queuedMessage: QueuedMessage?
    public let assistantMessageId: String?
    public let turnId: String?

    public init(
        deduplicated: Bool,
        queued: Bool = false,
        userMessage: ChatMessage? = nil,
        queuedMessage: QueuedMessage? = nil,
        assistantMessageId: String? = nil,
        turnId: String? = nil
    ) {
        self.deduplicated = deduplicated
        self.queued = queued
        self.userMessage = userMessage
        self.queuedMessage = queuedMessage
        self.assistantMessageId = assistantMessageId
        self.turnId = turnId
    }

    private enum CodingKeys: String, CodingKey {
        case deduplicated
        case queued
        case userMessage
        case queuedMessage
        case assistantMessageId
        case turnId
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.deduplicated = try container.decode(Bool.self, forKey: .deduplicated)
        self.queued = try container.decodeIfPresent(Bool.self, forKey: .queued) ?? false
        self.userMessage = try container.decodeIfPresent(ChatMessage.self, forKey: .userMessage)
        self.queuedMessage = try container.decodeIfPresent(QueuedMessage.self, forKey: .queuedMessage)
        self.assistantMessageId = try container.decodeIfPresent(String.self, forKey: .assistantMessageId)
        self.turnId = try container.decodeIfPresent(String.self, forKey: .turnId)
    }
}

public struct UpdateQueuedMessageResponse: Codable, Sendable, Equatable {
    public let queuedMessage: QueuedMessage
}

public struct CancelQueuedMessageResponse: Codable, Sendable, Equatable {
    public let cancelled: Bool
}

public struct PromoteQueuedMessageResponse: Codable, Sendable, Equatable {
    public let userMessage: ChatMessage
    public let assistantMessageId: String
    public let turnId: String
}

public struct AbortTurnResponse: Codable, Sendable, Equatable {
    public let aborted: Bool
}

public struct DeleteConversationResponse: Codable, Sendable, Equatable {
    public let deleted: Bool
}

public struct RevokeDeviceResponse: Codable, Sendable, Equatable {
    public let revoked: Bool
}

public struct CancelScheduledJobResponse: Codable, Sendable, Equatable {
    public let cancelled: Bool
}

public struct RestartDaemonResponse: Codable, Sendable, Equatable {
    public let accepted: Bool
    public let instanceId: String
}

public struct PromoteSideChatResult: Codable, Sendable, Equatable {
    public let mainMessage: ChatMessage
    public let delta: MainPendingDeltaRecord?

    public init(mainMessage: ChatMessage, delta: MainPendingDeltaRecord? = nil) {
        self.mainMessage = mainMessage
        self.delta = delta
    }
}

public struct RolloverMainSegmentResult: Codable, Sendable, Equatable {
    public let rolledOver: Bool
    public let closedSegment: ConversationSegmentRecord?

    public init(rolledOver: Bool, closedSegment: ConversationSegmentRecord? = nil) {
        self.rolledOver = rolledOver
        self.closedSegment = closedSegment
    }
}

public struct SearchMessagesResult: Codable, Sendable, Equatable {
    public let results: [MessageSearchResult]

    public init(results: [MessageSearchResult]) {
        self.results = results
    }
}

public struct BackgroundTaskListResult: Codable, Sendable, Equatable {
    public let tasks: [BackgroundTaskSummary]

    public init(tasks: [BackgroundTaskSummary]) {
        self.tasks = tasks
    }
}

public struct CancelBackgroundTaskResult: Codable, Sendable, Equatable {
    public let taskId: String
    public let cancelled: Bool

    public init(taskId: String, cancelled: Bool) {
        self.taskId = taskId
        self.cancelled = cancelled
    }
}

public enum LogLevel: String, Codable, Sendable, Equatable, Hashable, CaseIterable {
    case debug
    case info
    case warn
    case error
}

public struct LogRecord: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { cursor }
    public let cursor: String
    public let timestamp: String
    public let level: LogLevel
    public let scope: String
    public let message: String
    public let operationId: String?
    public let sessionId: String?
    public let targetDate: String?
    public let retryAt: String?

    public init(
        cursor: String,
        timestamp: String,
        level: LogLevel,
        scope: String,
        message: String,
        operationId: String? = nil,
        sessionId: String? = nil,
        targetDate: String? = nil,
        retryAt: String? = nil
    ) {
        self.cursor = cursor
        self.timestamp = timestamp
        self.level = level
        self.scope = scope
        self.message = message
        self.operationId = operationId
        self.sessionId = sessionId
        self.targetDate = targetDate
        self.retryAt = retryAt
    }
}

public struct LogHistory: Codable, Sendable, Equatable {
    public let records: [LogRecord]
    public let nextCursor: String?

    public init(records: [LogRecord], nextCursor: String?) {
        self.records = records
        self.nextCursor = nextCursor
    }
}

public enum SkyHostEvent: Codable, Sendable, Equatable {
    case conversationUpserted(ConversationSummary)
    case conversationDeleted(conversationId: String)
    case messageCreated(conversationId: String, message: ChatMessage)
    case messageUpdated(conversationId: String, message: ChatMessage)
    case queueUpdated(conversationId: String, queuedMessages: [QueuedMessage])
    case turnStarted(conversationId: String, turnId: String, assistantMessageId: String)
    case textDelta(conversationId: String, turnId: String, messageId: String, delta: String)
    case toolActivity(
        conversationId: String,
        turnId: String,
        toolCallId: String,
        toolName: String,
        status: ToolActivityStatus,
        summary: String?
    )
    case turnCompleted(conversationId: String, turnId: String, message: ChatMessage)
    case turnInterrupted(conversationId: String, turnId: String, messageId: String)
    case turnFailed(conversationId: String, turnId: String, messageId: String, error: String)
    case schedulerUpdated
    case taskUpdated(BackgroundTaskSummary)

    private enum CodingKeys: String, CodingKey {
        case type
        case conversation
        case conversationId
        case message
        case queuedMessages
        case turnId
        case assistantMessageId
        case messageId
        case delta
        case toolCallId
        case toolName
        case status
        case summary
        case error
        case task
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "conversation_upserted":
            let conversation = try container.decode(ConversationSummary.self, forKey: .conversation)
            self = .conversationUpserted(conversation)
        case "conversation_deleted":
            let conversationId = try container.decode(String.self, forKey: .conversationId)
            self = .conversationDeleted(conversationId: conversationId)
        case "message_created":
            let conversationId = try container.decode(String.self, forKey: .conversationId)
            let message = try container.decode(ChatMessage.self, forKey: .message)
            self = .messageCreated(conversationId: conversationId, message: message)
        case "message_updated":
            let conversationId = try container.decode(String.self, forKey: .conversationId)
            let message = try container.decode(ChatMessage.self, forKey: .message)
            self = .messageUpdated(conversationId: conversationId, message: message)
        case "queue_updated":
            let conversationId = try container.decode(String.self, forKey: .conversationId)
            let queuedMessages = try container.decodeIfPresent([QueuedMessage].self, forKey: .queuedMessages) ?? []
            self = .queueUpdated(conversationId: conversationId, queuedMessages: queuedMessages)
        case "turn_started":
            let conversationId = try container.decode(String.self, forKey: .conversationId)
            let turnId = try container.decode(String.self, forKey: .turnId)
            let assistantMessageId = try container.decode(String.self, forKey: .assistantMessageId)
            self = .turnStarted(
                conversationId: conversationId,
                turnId: turnId,
                assistantMessageId: assistantMessageId
            )
        case "text_delta":
            let conversationId = try container.decode(String.self, forKey: .conversationId)
            let turnId = try container.decode(String.self, forKey: .turnId)
            let messageId = try container.decode(String.self, forKey: .messageId)
            let delta = try container.decode(String.self, forKey: .delta)
            self = .textDelta(
                conversationId: conversationId,
                turnId: turnId,
                messageId: messageId,
                delta: delta
            )
        case "tool_activity":
            let conversationId = try container.decode(String.self, forKey: .conversationId)
            let turnId = try container.decode(String.self, forKey: .turnId)
            let toolCallId = try container.decode(String.self, forKey: .toolCallId)
            let toolName = try container.decode(String.self, forKey: .toolName)
            let status = try container.decode(ToolActivityStatus.self, forKey: .status)
            let summary = try container.decodeIfPresent(String.self, forKey: .summary)
            self = .toolActivity(
                conversationId: conversationId,
                turnId: turnId,
                toolCallId: toolCallId,
                toolName: toolName,
                status: status,
                summary: summary
            )
        case "turn_completed":
            let conversationId = try container.decode(String.self, forKey: .conversationId)
            let turnId = try container.decode(String.self, forKey: .turnId)
            let message = try container.decode(ChatMessage.self, forKey: .message)
            self = .turnCompleted(conversationId: conversationId, turnId: turnId, message: message)
        case "turn_interrupted":
            let conversationId = try container.decode(String.self, forKey: .conversationId)
            let turnId = try container.decode(String.self, forKey: .turnId)
            let messageId = try container.decode(String.self, forKey: .messageId)
            self = .turnInterrupted(
                conversationId: conversationId,
                turnId: turnId,
                messageId: messageId
            )
        case "turn_failed":
            let conversationId = try container.decode(String.self, forKey: .conversationId)
            let turnId = try container.decode(String.self, forKey: .turnId)
            let messageId = try container.decode(String.self, forKey: .messageId)
            let error = try container.decode(String.self, forKey: .error)
            self = .turnFailed(
                conversationId: conversationId,
                turnId: turnId,
                messageId: messageId,
                error: error
            )
        case "scheduler_updated":
            self = .schedulerUpdated
        case "task_updated":
            let task = try container.decode(BackgroundTaskSummary.self, forKey: .task)
            self = .taskUpdated(task)
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown host event type: \(type)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .conversationUpserted(let conversation):
            try container.encode("conversation_upserted", forKey: .type)
            try container.encode(conversation, forKey: .conversation)
        case .conversationDeleted(let conversationId):
            try container.encode("conversation_deleted", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
        case .messageCreated(let conversationId, let message):
            try container.encode("message_created", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encode(message, forKey: .message)
        case .messageUpdated(let conversationId, let message):
            try container.encode("message_updated", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encode(message, forKey: .message)
        case .queueUpdated(let conversationId, let queuedMessages):
            try container.encode("queue_updated", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encode(queuedMessages, forKey: .queuedMessages)
        case .turnStarted(let conversationId, let turnId, let assistantMessageId):
            try container.encode("turn_started", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encode(turnId, forKey: .turnId)
            try container.encode(assistantMessageId, forKey: .assistantMessageId)
        case .textDelta(let conversationId, let turnId, let messageId, let delta):
            try container.encode("text_delta", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encode(turnId, forKey: .turnId)
            try container.encode(messageId, forKey: .messageId)
            try container.encode(delta, forKey: .delta)
        case .toolActivity(let conversationId, let turnId, let toolCallId, let toolName, let status, let summary):
            try container.encode("tool_activity", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encode(turnId, forKey: .turnId)
            try container.encode(toolCallId, forKey: .toolCallId)
            try container.encode(toolName, forKey: .toolName)
            try container.encode(status, forKey: .status)
            try container.encodeIfPresent(summary, forKey: .summary)
        case .turnCompleted(let conversationId, let turnId, let message):
            try container.encode("turn_completed", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encode(turnId, forKey: .turnId)
            try container.encode(message, forKey: .message)
        case .turnInterrupted(let conversationId, let turnId, let messageId):
            try container.encode("turn_interrupted", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encode(turnId, forKey: .turnId)
            try container.encode(messageId, forKey: .messageId)
        case .turnFailed(let conversationId, let turnId, let messageId, let error):
            try container.encode("turn_failed", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encode(turnId, forKey: .turnId)
            try container.encode(messageId, forKey: .messageId)
            try container.encode(error, forKey: .error)
        case .schedulerUpdated:
            try container.encode("scheduler_updated", forKey: .type)
        case .taskUpdated(let task):
            try container.encode("task_updated", forKey: .type)
            try container.encode(task, forKey: .task)
        }
    }
}

public enum SkyServerFrame: Codable, Sendable, Equatable {
    case hello(
        protocolVersion: Int,
        hostId: String,
        hostname: String,
        productVersion: String,
        deviceId: String,
        latestSeq: Int
    )
    case pong(id: String?, serverTime: String)
    case shellSnapshot(
        latestSeq: Int,
        conversations: [ConversationSummary],
        status: DaemonStatus,
        scheduledJobs: [ScheduledJobSummary],
        mainConversation: ConversationSummary? = nil,
        sideChats: [ConversationSummary]? = nil,
        activeTasks: [BackgroundTaskSummary]? = nil
    )
    case shellEvent(event: SkyHostEvent)
    case threadSnapshot(
        conversationId: String,
        messages: [ChatMessage],
        hasMore: Bool,
        oldestSeq: Int?,
        latestSeq: Int?,
        activeTurn: ActiveTurnSummary?,
        queuedMessages: [QueuedMessage] = []
    )
    case threadEvent(conversationId: String, event: SkyHostEvent)
    case logsSnapshot(records: [LogRecord], nextCursor: String?, expired: Bool)
    case logRecord(record: LogRecord)
    case commandResult(requestId: String, ok: Bool, result: JSONValue?, error: SkyWireError?)
    case error(error: SkyWireError)

    private enum CodingKeys: String, CodingKey {
        case type
        case protocolVersion
        case hostId
        case hostname
        case productVersion
        case deviceId
        case latestSeq
        case id
        case serverTime
        case conversations
        case mainConversation
        case sideChats
        case activeTasks
        case status
        case scheduledJobs
        case event
        case conversationId
        case messages
        case hasMore
        case oldestSeq
        case activeTurn
        case queuedMessages
        case records
        case nextCursor
        case expired
        case record
        case requestId
        case ok
        case result
        case error
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "hello":
            self = .hello(
                protocolVersion: try container.decode(Int.self, forKey: .protocolVersion),
                hostId: try container.decode(String.self, forKey: .hostId),
                hostname: try container.decode(String.self, forKey: .hostname),
                productVersion: try container.decode(String.self, forKey: .productVersion),
                deviceId: try container.decode(String.self, forKey: .deviceId),
                latestSeq: try container.decode(Int.self, forKey: .latestSeq)
            )
        case "pong":
            self = .pong(
                id: try container.decodeIfPresent(String.self, forKey: .id),
                serverTime: try container.decode(String.self, forKey: .serverTime)
            )
        case "shell_snapshot":
            self = .shellSnapshot(
                latestSeq: try container.decode(Int.self, forKey: .latestSeq),
                conversations: try container.decode([ConversationSummary].self, forKey: .conversations),
                status: try container.decode(DaemonStatus.self, forKey: .status),
                scheduledJobs: try container.decodeIfPresent([ScheduledJobSummary].self, forKey: .scheduledJobs) ?? [],
                mainConversation: try container.decodeIfPresent(ConversationSummary.self, forKey: .mainConversation),
                sideChats: try container.decodeIfPresent([ConversationSummary].self, forKey: .sideChats),
                activeTasks: try container.decodeIfPresent([BackgroundTaskSummary].self, forKey: .activeTasks)
            )
        case "shell_event":
            self = .shellEvent(
                event: try container.decode(SkyHostEvent.self, forKey: .event)
            )
        case "thread_snapshot":
            self = .threadSnapshot(
                conversationId: try container.decode(String.self, forKey: .conversationId),
                messages: try container.decode([ChatMessage].self, forKey: .messages),
                hasMore: try container.decode(Bool.self, forKey: .hasMore),
                oldestSeq: try container.decodeIfPresent(Int.self, forKey: .oldestSeq),
                latestSeq: try container.decodeIfPresent(Int.self, forKey: .latestSeq),
                activeTurn: try container.decodeIfPresent(ActiveTurnSummary.self, forKey: .activeTurn),
                queuedMessages: try container.decodeIfPresent([QueuedMessage].self, forKey: .queuedMessages) ?? []
            )
        case "thread_event":
            self = .threadEvent(
                conversationId: try container.decode(String.self, forKey: .conversationId),
                event: try container.decode(SkyHostEvent.self, forKey: .event)
            )
        case "logs_snapshot":
            self = .logsSnapshot(
                records: try container.decode([LogRecord].self, forKey: .records),
                nextCursor: try container.decodeIfPresent(String.self, forKey: .nextCursor),
                expired: try container.decode(Bool.self, forKey: .expired)
            )
        case "log_record":
            self = .logRecord(
                record: try container.decode(LogRecord.self, forKey: .record)
            )
        case "command_result":
            self = .commandResult(
                requestId: try container.decode(String.self, forKey: .requestId),
                ok: try container.decode(Bool.self, forKey: .ok),
                result: try container.decodeIfPresent(JSONValue.self, forKey: .result),
                error: try container.decodeIfPresent(SkyWireError.self, forKey: .error)
            )
        case "error":
            self = .error(
                error: try container.decode(SkyWireError.self, forKey: .error)
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown server frame type: \(type)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .hello(let protocolVersion, let hostId, let hostname, let productVersion, let deviceId, let latestSeq):
            try container.encode("hello", forKey: .type)
            try container.encode(protocolVersion, forKey: .protocolVersion)
            try container.encode(hostId, forKey: .hostId)
            try container.encode(hostname, forKey: .hostname)
            try container.encode(productVersion, forKey: .productVersion)
            try container.encode(deviceId, forKey: .deviceId)
            try container.encode(latestSeq, forKey: .latestSeq)
        case .pong(let id, let serverTime):
            try container.encode("pong", forKey: .type)
            try container.encodeIfPresent(id, forKey: .id)
            try container.encode(serverTime, forKey: .serverTime)
        case .shellSnapshot(let latestSeq, let conversations, let status, let scheduledJobs, let mainConversation, let sideChats, let activeTasks):
            try container.encode("shell_snapshot", forKey: .type)
            try container.encode(latestSeq, forKey: .latestSeq)
            try container.encode(conversations, forKey: .conversations)
            try container.encode(status, forKey: .status)
            try container.encode(scheduledJobs, forKey: .scheduledJobs)
            try container.encodeIfPresent(mainConversation, forKey: .mainConversation)
            try container.encodeIfPresent(sideChats, forKey: .sideChats)
            try container.encodeIfPresent(activeTasks, forKey: .activeTasks)
        case .shellEvent(let event):
            try container.encode("shell_event", forKey: .type)
            try container.encode(event, forKey: .event)
        case .threadSnapshot(let conversationId, let messages, let hasMore, let oldestSeq, let latestSeq, let activeTurn, let queuedMessages):
            try container.encode("thread_snapshot", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encode(messages, forKey: .messages)
            try container.encode(hasMore, forKey: .hasMore)
            try container.encodeIfPresent(oldestSeq, forKey: .oldestSeq)
            try container.encodeIfPresent(latestSeq, forKey: .latestSeq)
            try container.encodeIfPresent(activeTurn, forKey: .activeTurn)
            try container.encode(queuedMessages, forKey: .queuedMessages)
        case .threadEvent(let conversationId, let event):
            try container.encode("thread_event", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encode(event, forKey: .event)
        case .logsSnapshot(let records, let nextCursor, let expired):
            try container.encode("logs_snapshot", forKey: .type)
            try container.encode(records, forKey: .records)
            try container.encodeIfPresent(nextCursor, forKey: .nextCursor)
            try container.encode(expired, forKey: .expired)
        case .logRecord(let record):
            try container.encode("log_record", forKey: .type)
            try container.encode(record, forKey: .record)
        case .commandResult(let requestId, let ok, let result, let error):
            try container.encode("command_result", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(ok, forKey: .ok)
            try container.encodeIfPresent(result, forKey: .result)
            try container.encodeIfPresent(error, forKey: .error)
        case .error(let error):
            try container.encode("error", forKey: .type)
            try container.encode(error, forKey: .error)
        }
    }
}

public enum SkyClientFrame: Codable, Sendable, Equatable {
    case ping(id: String?)
    case subscribeShell(includeArchived: Bool?)
    case subscribeThread(conversationId: String, afterSeq: Int?, limit: Int?)
    case unsubscribeThread(conversationId: String)
    case subscribeLogs(cursor: String?)
    case unsubscribeLogs
    case command(requestId: String, command: String, payload: [String: JSONValue])

    private enum CodingKeys: String, CodingKey {
        case type
        case id
        case includeArchived
        case conversationId
        case afterSeq
        case limit
        case cursor
        case requestId
        case command
        case payload
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let type = try container.decode(String.self, forKey: .type)
        switch type {
        case "ping":
            self = .ping(id: try container.decodeIfPresent(String.self, forKey: .id))
        case "subscribe_shell":
            self = .subscribeShell(includeArchived: try container.decodeIfPresent(Bool.self, forKey: .includeArchived))
        case "subscribe_thread":
            self = .subscribeThread(
                conversationId: try container.decode(String.self, forKey: .conversationId),
                afterSeq: try container.decodeIfPresent(Int.self, forKey: .afterSeq),
                limit: try container.decodeIfPresent(Int.self, forKey: .limit)
            )
        case "unsubscribe_thread":
            self = .unsubscribeThread(
                conversationId: try container.decode(String.self, forKey: .conversationId)
            )
        case "subscribe_logs":
            self = .subscribeLogs(cursor: try container.decodeIfPresent(String.self, forKey: .cursor))
        case "unsubscribe_logs":
            self = .unsubscribeLogs
        case "command":
            self = .command(
                requestId: try container.decode(String.self, forKey: .requestId),
                command: try container.decode(String.self, forKey: .command),
                payload: try container.decodeIfPresent([String: JSONValue].self, forKey: .payload) ?? [:]
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .type,
                in: container,
                debugDescription: "Unknown client frame type: \(type)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .ping(let id):
            try container.encode("ping", forKey: .type)
            try container.encodeIfPresent(id, forKey: .id)
        case .subscribeShell(let includeArchived):
            try container.encode("subscribe_shell", forKey: .type)
            try container.encodeIfPresent(includeArchived, forKey: .includeArchived)
        case .subscribeThread(let conversationId, let afterSeq, let limit):
            try container.encode("subscribe_thread", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
            try container.encodeIfPresent(afterSeq, forKey: .afterSeq)
            try container.encodeIfPresent(limit, forKey: .limit)
        case .unsubscribeThread(let conversationId):
            try container.encode("unsubscribe_thread", forKey: .type)
            try container.encode(conversationId, forKey: .conversationId)
        case .subscribeLogs(let cursor):
            try container.encode("subscribe_logs", forKey: .type)
            try container.encodeIfPresent(cursor, forKey: .cursor)
        case .unsubscribeLogs:
            try container.encode("unsubscribe_logs", forKey: .type)
        case .command(let requestId, let command, let payload):
            try container.encode("command", forKey: .type)
            try container.encode(requestId, forKey: .requestId)
            try container.encode(command, forKey: .command)
            try container.encode(payload, forKey: .payload)
        }
    }
}

public enum PairingQRPayloadError: Error, LocalizedError, Sendable, Equatable {
    case invalidFormat
    case missingField(String)

    public var errorDescription: String? {
        switch self {
        case .invalidFormat:
            return "Invalid pairing payload format."
        case .missingField(let field):
            return "Missing pairing field: \(field)."
        }
    }
}

public struct PairingQRPayload: Codable, Sendable, Equatable, Hashable {
    public let endpoint: String
    public let code: String
    public let hostId: String?

    public init(endpoint: String, code: String, hostId: String? = nil) {
        self.endpoint = endpoint
        self.code = code
        self.hostId = hostId
    }

    public func toURI() -> String {
        var components = URLComponents()
        components.scheme = "sky"
        components.host = "pair"
        var items = [
            URLQueryItem(name: "endpoint", value: endpoint),
            URLQueryItem(name: "code", value: code),
        ]
        if let hostId, !hostId.isEmpty {
            items.append(URLQueryItem(name: "hostId", value: hostId))
        }
        components.queryItems = items
        return components.string ?? ""
    }

    public func toJSONString() throws -> String {
        let data = try JSONEncoder().encode(self)
        guard let text = String(data: data, encoding: .utf8) else {
            throw PairingQRPayloadError.invalidFormat
        }
        return text
    }

    public static func parse(_ raw: String) throws -> PairingQRPayload {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw PairingQRPayloadError.invalidFormat
        }
        if trimmed.hasPrefix("{") {
            guard let data = trimmed.data(using: .utf8),
                  let payload = try? JSONDecoder().decode(PairingQRPayload.self, from: data)
            else {
                throw PairingQRPayloadError.invalidFormat
            }
            let endpoint = payload.endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
            let code = payload.code.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !endpoint.isEmpty else {
                throw PairingQRPayloadError.missingField("endpoint")
            }
            guard !code.isEmpty else {
                throw PairingQRPayloadError.missingField("code")
            }
            let normalizedHostId = payload.hostId?.trimmingCharacters(in: .whitespacesAndNewlines)
            return PairingQRPayload(
                endpoint: endpoint,
                code: code,
                hostId: normalizedHostId?.isEmpty == true ? nil : normalizedHostId
            )
        }

        guard let components = URLComponents(string: trimmed),
              components.scheme?.lowercased() == "sky",
              components.host?.lowercased() == "pair"
        else {
            throw PairingQRPayloadError.invalidFormat
        }
        let queryItems = components.queryItems ?? []
        let endpoint = queryItems.first(where: { $0.name == "endpoint" })?.value?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let code = queryItems.first(where: { $0.name == "code" })?.value?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hostId = queryItems.first(where: { $0.name == "hostId" })?.value?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        guard !endpoint.isEmpty else {
            throw PairingQRPayloadError.missingField("endpoint")
        }
        guard !code.isEmpty else {
            throw PairingQRPayloadError.missingField("code")
        }
        return PairingQRPayload(
            endpoint: endpoint,
            code: code,
            hostId: hostId?.isEmpty == true ? nil : hostId
        )
    }
}
