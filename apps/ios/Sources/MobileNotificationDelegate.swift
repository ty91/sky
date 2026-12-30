import SkyKit
import UIKit
import UserNotifications

@MainActor
final class MobileNotificationDelegate: NSObject, UIApplicationDelegate, ObservableObject {
    @Published private(set) var registration: SkyPushRegistration?
    @Published var pendingRoute: SkyNotificationRoute?

    var isConversationOnScreen: ((SkyNotificationRoute) -> Bool)?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        registration = SkyPushRegistration(deviceToken: deviceToken, environment: .current)
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        NSLog("Push registration failed: %@", error.localizedDescription)
    }

    func registerForNotifications() async {
        let center = UNUserNotificationCenter.current()
        guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }
        UIApplication.shared.registerForRemoteNotifications()
    }

    private func open(_ route: SkyNotificationRoute) {
        pendingRoute = route
        Task {
            try? await Task.sleep(for: .seconds(15))
            if pendingRoute == route {
                pendingRoute = nil
            }
        }
    }
}

extension MobileNotificationDelegate: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let route = SkyNotificationRoute(userInfo: notification.request.content.userInfo)
        let isOnScreen = MainActor.assumeIsolated {
            route.flatMap { isConversationOnScreen?($0) } ?? false
        }
        completionHandler(isOnScreen ? [] : [.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if let route = SkyNotificationRoute(userInfo: response.notification.request.content.userInfo) {
            MainActor.assumeIsolated {
                open(route)
            }
        }
        completionHandler()
    }
}
