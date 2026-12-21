import SkyKit
import SwiftUI

@main
struct SkyiOSApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var store = SkyAppStore(
        profileStore: SkyConnectionProfileStore(
            secretStore: KeychainSecretStore()
        )
    )

    var body: some Scene {
        WindowGroup {
            MobileRootView(store: store)
                .tint(SkyPalette.primaryInk)
                .task {
                    await store.connectSavedProfile()
                }
                .onChange(of: scenePhase) { newPhase in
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
}
