import AppKit
import Foundation
import SkyKit
import UserNotifications

@MainActor
final class LocalNotificationManager {
    private var hasRequestedAuthorization = false

    private var supportsUserNotifications: Bool {
        Bundle.main.bundleURL.pathExtension == "app"
    }

    func requestAuthorizationIfNeeded() {
        guard supportsUserNotifications, !hasRequestedAuthorization else { return }
        hasRequestedAuthorization = true
        let center = UNUserNotificationCenter.current()
        Task {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        }
    }

    func notifyTurnCompleted(conversation: ConversationSummary, message: ChatMessage) {
        guard supportsUserNotifications, !NSApp.isActive else { return }
        requestAuthorizationIfNeeded()

        let title = conversation.title?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let body = message.content
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return }

        let content = UNMutableNotificationContent()
        content.title = (title?.isEmpty == false ? title : nil) ?? "Sky"
        content.body = String(body.prefix(160))
        content.sound = .default

        let request = UNNotificationRequest(
            identifier: "sky-turn-\(message.id)",
            content: content,
            trigger: nil
        )
        let center = UNUserNotificationCenter.current()
        Task {
            try? await center.add(request)
        }
    }
}
