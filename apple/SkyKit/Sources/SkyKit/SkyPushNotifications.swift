import Foundation
import SwiftUI

public enum SkyPushEnvironment: String, Equatable, Sendable {
    case sandbox
    case production

    public init(provisioningProfile: Data?) {
        guard let provisioningProfile,
              let text = String(data: provisioningProfile, encoding: .isoLatin1),
              let key = text.range(of: "<key>aps-environment</key>"),
              let open = text.range(of: "<string>", range: key.upperBound..<text.endIndex),
              let close = text.range(of: "</string>", range: open.upperBound..<text.endIndex)
        else {
            self = .production
            return
        }
        self = text[open.upperBound..<close.lowerBound] == "development" ? .sandbox : .production
    }

    public static var current: SkyPushEnvironment {
        #if targetEnvironment(simulator)
        return .sandbox
        #else
        let profile = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision")
            .flatMap { try? Data(contentsOf: $0) }
        return SkyPushEnvironment(provisioningProfile: profile)
        #endif
    }
}

public struct SkyPushRegistration: Equatable, Sendable {
    public let token: String
    public let environment: SkyPushEnvironment

    public init(deviceToken: Data, environment: SkyPushEnvironment) {
        self.token = deviceToken.map { String(format: "%02x", $0) }.joined()
        self.environment = environment
    }
}

public struct SkyNotificationRoute: Equatable, Sendable {
    public let hostId: String
    public let conversationId: String
    public let isMainConversation: Bool

    public init?(userInfo: [AnyHashable: Any]) {
        guard let hostId = userInfo["hostId"] as? String, !hostId.isEmpty,
              let conversationId = userInfo["conversationId"] as? String, !conversationId.isEmpty
        else {
            return nil
        }
        self.hostId = hostId
        self.conversationId = conversationId
        self.isMainConversation = userInfo["conversationKind"] as? String == "main"
    }
}

private struct ConversationVisibilityModifier: ViewModifier {
    let store: SkyAppStore
    let conversationId: String?

    @State private var isVisible = false
    @State private var reportedId: String?

    func body(content: Content) -> some View {
        content
            .onAppear {
                isVisible = true
                report(conversationId)
            }
            .onDisappear {
                isVisible = false
                report(nil)
            }
            .onChange(of: conversationId) { updated in
                if isVisible {
                    report(updated)
                }
            }
    }

    private func report(_ id: String?) {
        guard reportedId != id else { return }
        if let id {
            store.conversationDidAppear(id)
        }
        if let reportedId {
            store.conversationDidDisappear(reportedId)
        }
        reportedId = id
    }
}

public extension View {
    func tracksConversationVisibility(store: SkyAppStore, conversationId: String?) -> some View {
        modifier(ConversationVisibilityModifier(store: store, conversationId: conversationId))
    }
}
