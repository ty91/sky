import Foundation

public struct SkyHostCacheSnapshot: Codable, Sendable, Equatable {
    public var conversations: [ConversationSummary]
    public var messagesByConversation: [String: [ChatMessage]]
    public var updatedAt: Date

    public init(
        conversations: [ConversationSummary] = [],
        messagesByConversation: [String: [ChatMessage]] = [:],
        updatedAt: Date = Date()
    ) {
        self.conversations = conversations
        self.messagesByConversation = messagesByConversation
        self.updatedAt = updatedAt
    }
}

public actor SkyLocalCache {
    private let baseDirectory: URL
    private let maxCachedConversations: Int
    private let maxMessagesPerConversation: Int

    public init(
        baseDirectory: URL? = nil,
        maxCachedConversations: Int = 100,
        maxMessagesPerConversation: Int = 100
    ) {
        if let baseDirectory {
            self.baseDirectory = baseDirectory
        } else {
            let appSupport = FileManager.default.urls(
                for: .applicationSupportDirectory,
                in: .userDomainMask
            ).first ?? FileManager.default.temporaryDirectory
            self.baseDirectory = appSupport
                .appendingPathComponent(SkyAppVariant.current.displayName, isDirectory: true)
                .appendingPathComponent("cache", isDirectory: true)
        }
        self.maxCachedConversations = maxCachedConversations
        self.maxMessagesPerConversation = maxMessagesPerConversation
    }

    public func load(hostId: String) -> SkyHostCacheSnapshot? {
        let fileURL = cacheFileURL(for: hostId)
        guard let data = try? Data(contentsOf: fileURL) else {
            return nil
        }
        return try? JSONDecoder().decode(SkyHostCacheSnapshot.self, from: data)
    }

    public func save(
        hostId: String,
        conversations: [ConversationSummary],
        messagesByConversation: [String: [ChatMessage]]
    ) {
        let trimmedConversations = Array(conversations.prefix(maxCachedConversations))
        let validIds = Set(trimmedConversations.map(\.id))
        var trimmedMessages: [String: [ChatMessage]] = [:]
        for (conversationId, messages) in messagesByConversation where validIds.contains(conversationId) {
            if messages.count > maxMessagesPerConversation {
                trimmedMessages[conversationId] = Array(messages.suffix(maxMessagesPerConversation))
            } else {
                trimmedMessages[conversationId] = messages
            }
        }

        let snapshot = SkyHostCacheSnapshot(
            conversations: trimmedConversations,
            messagesByConversation: trimmedMessages,
            updatedAt: Date()
        )
        guard let data = try? JSONEncoder().encode(snapshot) else {
            return
        }
        let fileURL = cacheFileURL(for: hostId)
        do {
            try FileManager.default.createDirectory(
                at: baseDirectory,
                withIntermediateDirectories: true,
                attributes: nil
            )
            try data.write(to: fileURL, options: [.atomic])
        } catch {
            return
        }
    }

    public func clear(hostId: String) {
        let fileURL = cacheFileURL(for: hostId)
        try? FileManager.default.removeItem(at: fileURL)
    }

    private func cacheFileURL(for hostId: String) -> URL {
        let sanitized = hostId.map { character -> Character in
            if character.isLetter || character.isNumber || character == "-" || character == "_" {
                return character
            }
            return "_"
        }
        let filename = String(sanitized) + ".json"
        return baseDirectory.appendingPathComponent(filename, isDirectory: false)
    }
}
