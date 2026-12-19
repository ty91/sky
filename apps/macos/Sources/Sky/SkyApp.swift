import AppKit
import Combine
import SkyKit
import SwiftUI

@MainActor
final class SkyDesktopModel: ObservableObject {
    @Published var role: SkyAppRole?
    @Published var isShowingOperationsSheet = false
    @Published var isShowingHostSheet = false
    @Published private(set) var isConnected = false
    @Published private(set) var localConnectionError: String?

    let store: SkyAppStore
    let hostModel: HostServiceModel
    let notifications: LocalNotificationManager

    private let roleStore = SkyAppRoleStore()
    private let localSecretStore = KeychainSecretStore()
    private static let localTokenKey = "sky.host.localBearerToken"

    private var cancellables: Set<AnyCancellable> = []
    private var isProvisioningLocal = false
    private var usedCachedLocalToken = false

    init() {
        self.store = SkyAppStore()
        self.hostModel = HostServiceModel()
        self.notifications = LocalNotificationManager()
        self.role = roleStore.load()

        store.onTurnCompletedNotification = { [weak notifications] conversation, message in
            notifications?.notifyTurnCompleted(conversation: conversation, message: message)
        }

        store.$connectionState
            .sink { [weak self] state in
                self?.handleConnectionStateChange(state)
            }
            .store(in: &cancellables)

        hostModel.$snapshot
            .sink { [weak self] snapshot in
                self?.handleHostSnapshotChange(snapshot)
            }
            .store(in: &cancellables)

        activateCurrentRole()
    }

    func selectRole(_ newRole: SkyAppRole) {
        if role == newRole {
            return
        }
        store.disconnect()
        if role == .host {
            hostModel.stopMonitoring()
        }
        localConnectionError = nil
        isProvisioningLocal = false
        usedCachedLocalToken = false
        isShowingHostSheet = false
        isShowingOperationsSheet = false
        role = newRole
        roleStore.save(newRole)
        activateCurrentRole()
    }

    func createNewConversation() {
        guard store.isConnected else { return }
        Task {
            _ = await store.createConversation()
        }
    }

    func handleForegroundWakeup() {
        Task {
            await store.handleForegroundWakeup()
        }
    }

    private func activateCurrentRole() {
        switch role {
        case .host:
            hostModel.startMonitoring()
        case .remote:
            hostModel.stopMonitoring()
            Task {
                await store.connectSavedProfile()
            }
        case nil:
            hostModel.stopMonitoring()
        }
    }

    private func handleConnectionStateChange(_ state: SkyConnectionState) {
        switch state {
        case .connected:
            isConnected = true
            usedCachedLocalToken = false
            localConnectionError = nil
            notifications.requestAuthorizationIfNeeded()
        case .revoked:
            isConnected = false
            if role == .host {
                try? localSecretStore.delete(key: Self.localTokenKey)
                usedCachedLocalToken = false
                if let snapshot = hostModel.snapshot, snapshot.hostState == .running {
                    Task {
                        await connectLocalHost(snapshot: snapshot, forceReprovision: true)
                    }
                }
            }
        case .error:
            isConnected = false
            if role == .host && usedCachedLocalToken {
                try? localSecretStore.delete(key: Self.localTokenKey)
                usedCachedLocalToken = false
                if let snapshot = hostModel.snapshot, snapshot.hostState == .running {
                    Task {
                        await connectLocalHost(snapshot: snapshot, forceReprovision: true)
                    }
                }
            }
        case .disconnected, .connecting:
            isConnected = false
        }
    }

    private func handleHostSnapshotChange(_ snapshot: HostSnapshot?) {
        guard role == .host, let snapshot else { return }
        switch snapshot.hostState {
        case .running:
            if !store.isConnected && store.connectionState != .connecting && !isProvisioningLocal {
                Task {
                    await connectLocalHost(snapshot: snapshot, forceReprovision: false)
                }
            }
        case .stopped, .notRegistered, .conflict:
            if store.connectionState != .disconnected {
                store.disconnect()
            }
        case .starting, .stopping, .approvalRequired, .startupFailed, .connectionFailed:
            break
        }
    }

    private func connectLocalHost(snapshot: HostSnapshot, forceReprovision: Bool) async {
        guard role == .host, snapshot.hostState == .running, !isProvisioningLocal else {
            return
        }
        isProvisioningLocal = true
        localConnectionError = nil
        defer { isProvisioningLocal = false }

        let port = snapshot.daemon?.host?.port ?? 4815
        let fallbackEndpoint = "http://127.0.0.1:\(port)"
        let expectedHostId = snapshot.daemon?.host?.hostId

        if !forceReprovision,
           let cachedToken = try? localSecretStore.get(key: Self.localTokenKey),
           !cachedToken.isEmpty {
            usedCachedLocalToken = true
            await store.connect(
                endpoint: fallbackEndpoint,
                token: cachedToken,
                expectedHostId: expectedHostId
            )
            return
        }

        do {
            let grant = try await hostModel.provisionLocalConnection()
            try? localSecretStore.set(key: Self.localTokenKey, value: grant.token)
            usedCachedLocalToken = false
            await store.connect(
                endpoint: grant.endpoint,
                token: grant.token,
                expectedHostId: grant.hostId
            )
        } catch {
            localConnectionError = error.localizedDescription
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    weak var mainWindow: NSWindow?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            let targetWindow = mainWindow ?? sender.windows.first(where: { $0.canBecomeMain })
            targetWindow?.makeKeyAndOrderFront(nil)
        }
        sender.activate(ignoringOtherApps: true)
        return true
    }

    func attach(window: NSWindow) {
        if mainWindow !== window {
            mainWindow = window
            window.isReleasedWhenClosed = false
            window.delegate = self
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }
}

struct WindowBridge: NSViewRepresentable {
    let onResolve: @MainActor (NSWindow) -> Void

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        DispatchQueue.main.async {
            if let window = view.window {
                onResolve(window)
            }
        }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        DispatchQueue.main.async {
            if let window = nsView.window {
                onResolve(window)
            }
        }
    }
}

@main
struct SkyApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var desktopModel = SkyDesktopModel()

    var body: some Scene {
        Window("Sky", id: "main") {
            ContentView(
                model: desktopModel,
                store: desktopModel.store,
                hostModel: desktopModel.hostModel
            )
            .background(
                WindowBridge { window in
                    appDelegate.attach(window: window)
                }
            )
            .frame(minWidth: 720, minHeight: 520)
        }
        .defaultSize(width: 1040, height: 740)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("새 대화") {
                    desktopModel.createNewConversation()
                }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(!desktopModel.isConnected)
            }
            CommandGroup(replacing: .appSettings) {
                Button("설정...") {
                    desktopModel.isShowingOperationsSheet = true
                }
                .keyboardShortcut(",", modifiers: .command)
                .disabled(!desktopModel.isConnected)
            }
        }
    }
}
