import SkyKit
import SwiftUI

@main
struct SkyiOSApp: App {
    @UIApplicationDelegateAdaptor private var notifications: MobileNotificationDelegate
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var store = SkyAppStore(
        profileStore: SkyConnectionProfileStore(
            secretStore: KeychainSecretStore()
        )
    )

    var body: some Scene {
        WindowGroup {
            MobileRootView(store: store, notifications: notifications)
                .tint(SkyPalette.primaryInk)
                .task {
                    updatePresence(scenePhase)
                    notifications.isConversationOnScreen = { [store] route in
                        store.isConnected
                            && store.currentProfile?.hostId == route.hostId
                            && store.isConversationVisible(route.conversationId)
                    }
                    await store.connectSavedProfile()
                }
                .task(id: store.isConnected) {
                    if store.isConnected {
                        await notifications.registerForNotifications()
                    }
                }
                .onReceive(notifications.$registration) { registration in
                    guard let registration else { return }
                    Task {
                        await store.setPushRegistration(registration)
                    }
                }
                .onChange(of: scenePhase) { newPhase in
                    updatePresence(newPhase)
                    if newPhase == .active {
                        Task {
                            if store.currentProfile != nil, case .disconnected = store.connectionState {
                                await store.connectSavedProfile()
                            } else {
                                await store.handleForegroundWakeup()
                            }
                        }
                    }
                }
        }
    }

    private func updatePresence(_ phase: ScenePhase) {
        let isActive = phase == .active
        store.isUserPresent = { isActive }
        store.refreshPresence()
    }
}
