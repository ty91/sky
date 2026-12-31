import AppKit
import Combine
import SkyKit
import SwiftUI

enum DesktopDestination: Equatable, Sendable {
    case mainChat
    case sideChat(String)
    case sideChatDraft
    case memory
    case routines
    case settings(DesktopSettingsSection)
}

enum DesktopRightPanelMode: Equatable, Sendable {
    case sideChat(String)
    case sideChatDraft
    case inspector
}

@MainActor
final class SkyDesktopModel: ObservableObject {
    @Published var role: SkyAppRole?
    @Published var destination: DesktopDestination = .mainChat
    @Published var rightPanelMode: DesktopRightPanelMode? = nil
    @Published var isSidebarVisible = true
    @Published var isShowingAddHostSheet = false
    @Published var isShowingSearchSheet = false
    @Published var draftModelOverride: String?
    @Published var splitDraftModelOverride: String?
    @Published private(set) var isConnected = false
    @Published private(set) var hasUndoableSettle = false
    @Published private(set) var localConnectionError: String?

    let store: SkyAppStore
    let hostModel: HostServiceModel
    let notifications: LocalNotificationManager
    private(set) lazy var updater = makeUpdater()

    private let roleStore = SkyAppRoleStore()
    private let localSecretStore = SkyAppVariant.current.makeSecretStore()
    private static let localTokenKey = "sky.host.localBearerToken"

    private var cancellables: Set<AnyCancellable> = []
    private var isProvisioningLocal = false
    private var usedCachedLocalToken = false
    private var hasRestartedOutdatedHost = false
    private var updateCheckTask: Task<Void, Never>?

    init() {
        self.store = SkyAppStore()
        self.hostModel = HostServiceModel()
        self.notifications = LocalNotificationManager()
        self.role = SkyAppVariant.current.supportsLocalHost ? roleStore.load() : .remote

        store.onTurnCompletedNotification = { [weak notifications] conversation, message in
            notifications?.notifyTurnCompleted(conversation: conversation, message: message)
        }
        store.isUserPresent = {
            guard NSApp.isActive, let anyInput = CGEventType(rawValue: ~0) else { return false }
            return CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyInput) < 60
        }

        store.$connectionState
            .sink { [weak self] state in
                self?.handleConnectionStateChange(state)
            }
            .store(in: &cancellables)

        store.$mainConversationId
            .sink { [weak self] mainId in
                guard let self, let mainId else { return }
                if self.destination == .mainChat {
                    self.store.selectedConversationId = mainId
                }
            }
            .store(in: &cancellables)

        store.$lastSettledSideChat
            .sink { [weak self] settled in
                self?.hasUndoableSettle = settled != nil
            }
            .store(in: &cancellables)

        hostModel.$snapshot
            .sink { [weak self] snapshot in
                self?.handleHostSnapshotChange(snapshot)
            }
            .store(in: &cancellables)

        activateCurrentRole()
        startUpdateChecks()
    }

    var isInSettings: Bool {
        if case .settings = destination {
            return true
        }
        return false
    }

    var isSideChatSplitOpen: Bool {
        switch rightPanelMode {
        case .sideChat, .sideChatDraft:
            return true
        case .inspector, nil:
            return false
        }
    }

    var activeHostDisplayName: String {
        switch store.connectionState {
        case .connected(let identity):
            return identity.hostname
        default:
            switch role {
            case .host:
                return Host.current().localizedName ?? "로컬 호스트"
            case .remote:
                return store.currentProfile?.hostname ?? store.currentProfile?.endpoint ?? "원격 호스트"
            case nil:
                return "연결 안 됨"
            }
        }
    }

    var connectionStatusColor: Color {
        switch store.connectionState {
        case .connected:
            return SkyPalette.statusGreen
        case .connecting:
            return SkyPalette.statusAmber
        case .disconnected:
            return SkyPalette.tertiaryInk
        case .revoked, .error:
            return SkyPalette.statusRed
        }
    }

    var connectionStatusLabel: String {
        switch store.connectionState {
        case .connected:
            return "연결됨"
        case .connecting:
            return "연결 중"
        case .disconnected:
            return "연결 끊김"
        case .revoked:
            return "기기 해제됨"
        case .error:
            return "연결 오류"
        }
    }

    func selectRole(_ newRole: SkyAppRole) {
        if role == newRole || (newRole == .host && !SkyAppVariant.current.supportsLocalHost) {
            return
        }
        store.disconnect()
        store.resetWorkspaceState()
        if role == .host {
            hostModel.stopMonitoring()
        }
        localConnectionError = nil
        isProvisioningLocal = false
        usedCachedLocalToken = false
        destination = .mainChat
        rightPanelMode = nil
        role = newRole
        roleStore.save(newRole)
        activateCurrentRole()
    }

    func activateLocalHost() {
        if role != .host {
            selectRole(.host)
        } else {
            hostModel.startMonitoring()
            if let snapshot = hostModel.snapshot, snapshot.hostState == .running, !store.isConnected {
                Task {
                    await connectLocalHost(snapshot: snapshot, forceReprovision: false)
                }
            }
        }
    }

    func activateRemoteProfile(_ profile: SkyConnectionProfile) {
        if role == .host {
            hostModel.stopMonitoring()
        }
        localConnectionError = nil
        isProvisioningLocal = false
        usedCachedLocalToken = false
        destination = .mainChat
        rightPanelMode = nil
        role = .remote
        roleStore.save(.remote)
        Task {
            await store.connectProfile(profile)
        }
    }

    func pairAndActivateRemoteHost(endpoint: String, code: String) async throws {
        if role == .host {
            hostModel.stopMonitoring()
        }
        localConnectionError = nil
        isProvisioningLocal = false
        usedCachedLocalToken = false
        let deviceName = Host.current().localizedName ?? "Mac"
        try await store.pairAndConnect(
            endpoint: endpoint,
            code: code,
            deviceName: deviceName,
            platform: "macos"
        )
        role = .remote
        roleStore.save(.remote)
        destination = .mainChat
        rightPanelMode = nil
    }

    func removeRemoteProfile(_ profile: SkyConnectionProfile) {
        store.forgetProfile(profile)
    }

    func openAddRemoteHost() {
        isShowingAddHostSheet = true
    }

    func openSettings(_ section: DesktopSettingsSection = .connections) {
        let previousDestination = destination
        let resolved: DesktopSettingsSection
        if section.requiresConnection && !store.isConnected {
            resolved = .connections
        } else {
            resolved = section
        }
        destination = .settings(resolved)
        if !isSidebarVisible {
            withAnimation(.easeOut(duration: 0.2)) {
                isSidebarVisible = true
            }
        }
        if resolved == .connections {
            hostModel.ensureStatusLoaded()
        }
        syncSubscriptions(previousDestination: previousDestination, previousRightPanel: rightPanelMode)
    }

    func toggleSidebar() {
        withAnimation(.easeOut(duration: 0.2)) {
            isSidebarVisible.toggle()
        }
    }

    func openSearchSheet() {
        guard store.isConnected else { return }
        isShowingSearchSheet = true
    }

    func openMainChat() {
        let previousDestination = destination
        destination = .mainChat
        if let mainId = store.mainConversationId ?? store.mainConversation?.id {
            store.selectedConversationId = mainId
            Task {
                await store.subscribeThread(conversationId: mainId)
            }
        }
        syncSubscriptions(previousDestination: previousDestination, previousRightPanel: rightPanelMode)
    }

    func openMemory() {
        let previousDestination = destination
        destination = .memory
        syncSubscriptions(previousDestination: previousDestination, previousRightPanel: rightPanelMode)
    }

    func openRoutines() {
        let previousDestination = destination
        destination = .routines
        syncSubscriptions(previousDestination: previousDestination, previousRightPanel: rightPanelMode)
    }

    func openSideChat(_ id: String) {
        let previousDestination = destination
        let previousRightPanel = rightPanelMode
        if case .sideChat(let splitId) = rightPanelMode, splitId == id {
            withAnimation(.easeOut(duration: 0.2)) {
                rightPanelMode = nil
            }
        }
        destination = .sideChat(id)
        store.selectedConversationId = id
        Task {
            await store.subscribeThread(conversationId: id)
        }
        syncSubscriptions(previousDestination: previousDestination, previousRightPanel: previousRightPanel)
    }

    func openNewSideChatDraft() {
        guard store.isConnected else { return }
        let previousDestination = destination
        draftModelOverride = nil
        destination = .sideChatDraft
        syncSubscriptions(previousDestination: previousDestination, previousRightPanel: rightPanelMode)
    }

    func openSideChatInSplit(_ id: String) {
        guard store.isConnected else { return }
        let previousDestination = destination
        let previousRightPanel = rightPanelMode
        if case .sideChat(let centerId) = destination, centerId == id {
            destination = .mainChat
            if let mainId = store.mainConversationId ?? store.mainConversation?.id {
                store.selectedConversationId = mainId
            }
        }
        withAnimation(.easeOut(duration: 0.2)) {
            rightPanelMode = .sideChat(id)
        }
        Task {
            await store.subscribeThread(conversationId: id)
        }
        syncSubscriptions(previousDestination: previousDestination, previousRightPanel: previousRightPanel)
    }

    func openSideChatDraftInSplit() {
        guard store.isConnected else { return }
        let previousRightPanel = rightPanelMode
        splitDraftModelOverride = nil
        withAnimation(.easeOut(duration: 0.2)) {
            rightPanelMode = .sideChatDraft
        }
        syncSubscriptions(previousDestination: destination, previousRightPanel: previousRightPanel)
    }

    func toggleQuickSideChatSplit() {
        guard store.isConnected else { return }
        if isSideChatSplitOpen {
            closeRightPanel()
        } else {
            openSideChatDraftInSplit()
        }
    }

    func toggleInspector() {
        guard store.isConnected else { return }
        let previousRightPanel = rightPanelMode
        withAnimation(.easeOut(duration: 0.2)) {
            if rightPanelMode == .inspector {
                rightPanelMode = nil
            } else {
                rightPanelMode = .inspector
            }
        }
        if rightPanelMode == .inspector {
            Task {
                await store.refreshBackgroundTasks()
                await store.refreshScheduledJobs()
            }
        }
        syncSubscriptions(previousDestination: destination, previousRightPanel: previousRightPanel)
    }

    func closeRightPanel() {
        let previousRightPanel = rightPanelMode
        withAnimation(.easeOut(duration: 0.2)) {
            rightPanelMode = nil
        }
        syncSubscriptions(previousDestination: destination, previousRightPanel: previousRightPanel)
    }

    func expandSplitToCenter() {
        let previousDestination = destination
        let previousRightPanel = rightPanelMode
        switch rightPanelMode {
        case .sideChat(let id):
            withAnimation(.easeOut(duration: 0.2)) {
                rightPanelMode = nil
            }
            destination = .sideChat(id)
            store.selectedConversationId = id
        case .sideChatDraft:
            draftModelOverride = splitDraftModelOverride
            splitDraftModelOverride = nil
            withAnimation(.easeOut(duration: 0.2)) {
                rightPanelMode = nil
            }
            destination = .sideChatDraft
        case .inspector, nil:
            break
        }
        syncSubscriptions(previousDestination: previousDestination, previousRightPanel: previousRightPanel)
    }

    func settleSideChat(_ id: String) {
        let previousDestination = destination
        let previousRightPanel = rightPanelMode
        if case .sideChat(let centerId) = destination, centerId == id {
            destination = .mainChat
            if let mainId = store.mainConversationId ?? store.mainConversation?.id {
                store.selectedConversationId = mainId
            }
        }
        if case .sideChat(let splitId) = rightPanelMode, splitId == id {
            withAnimation(.easeOut(duration: 0.2)) {
                rightPanelMode = nil
            }
        }
        Task {
            await store.settleSideChat(id)
        }
        syncSubscriptions(previousDestination: previousDestination, previousRightPanel: previousRightPanel)
    }

    func deleteSideChat(_ id: String) {
        let previousDestination = destination
        let previousRightPanel = rightPanelMode
        if case .sideChat(let centerId) = destination, centerId == id {
            destination = .mainChat
            if let mainId = store.mainConversationId ?? store.mainConversation?.id {
                store.selectedConversationId = mainId
            }
        }
        if case .sideChat(let splitId) = rightPanelMode, splitId == id {
            withAnimation(.easeOut(duration: 0.2)) {
                rightPanelMode = nil
            }
        }
        Task {
            await store.deleteConversation(id)
        }
        syncSubscriptions(previousDestination: previousDestination, previousRightPanel: previousRightPanel)
    }

    func undoLastSettleSideChat() {
        Task {
            await store.undoLastSettleSideChat()
        }
    }

    func sendFromSideChatDraft(
        inSplitPane: Bool,
        text: String,
        attachments: [(filename: String, mimeType: String, data: Data)],
        model modelOverride: String?
    ) async {
        guard store.isConnected else { return }
        guard let created = await store.createSideChat(
            model: modelOverride
        ) else {
            return
        }
        if inSplitPane {
            splitDraftModelOverride = nil
            rightPanelMode = .sideChat(created.id)
        } else {
            draftModelOverride = nil
            destination = .sideChat(created.id)
            store.selectedConversationId = created.id
        }
        await store.sendMessage(
            conversationId: created.id,
            text: text,
            attachments: attachments
        )
    }

    func handleForegroundWakeup() {
        Task {
            await store.handleForegroundWakeup()
        }
        Task {
            await updater.refreshIfStale(after: .seconds(600))
        }
    }

    private func makeUpdater() -> SkyFleetUpdater {
        SkyFleetUpdater(
            releases: SkyGitHubReleaseSource(),
            client: SkyHostClient(),
            installer: BundledAppInstaller(),
            remoteTargets: { [weak self] in
                self?.remoteUpdateTargets() ?? []
            },
            localMachine: { [weak self] in
                guard SkyAppVariant.current.supportsLocalHost else { return nil }
                return SkyLocalMachine(
                    name: Host.current().localizedName ?? "이 Mac",
                    version: AppBundle.runningVersion,
                    activeWorkCount: self?.hostModel.snapshot?.daemon?.activeWorkCount ?? 0
                )
            },
            relaunch: {
                AppBundle.relaunch()
            }
        )
    }

    private func remoteUpdateTargets() -> [SkyUpdateTarget] {
        let profileStore = SkyConnectionProfileStore()
        let localHostId = hostModel.snapshot?.daemon?.host?.hostId
        return store.savedProfiles.compactMap { profile in
            guard profile.hostId == nil || profile.hostId != localHostId,
                  let endpoint = URL(string: profile.endpoint),
                  let token = try? profileStore.loadToken(for: profile),
                  !token.isEmpty
            else {
                return nil
            }
            return SkyUpdateTarget(
                id: profile.id,
                name: profile.hostname ?? profile.endpoint,
                endpoint: endpoint,
                token: token
            )
        }
    }

    private func startUpdateChecks() {
        updateCheckTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.updater.refresh()
                try? await Task.sleep(for: .seconds(3600))
            }
        }
    }

    private func reconcileHostVersion(_ snapshot: HostSnapshot) {
        guard snapshot.canManage,
              !updater.isUpdating,
              let hostVersion = snapshot.daemon?.productVersion
        else {
            return
        }
        let appVersion = AppBundle.runningVersion
        if SkyVersion.isOlder(hostVersion, than: appVersion) {
            guard !hasRestartedOutdatedHost else { return }
            hasRestartedOutdatedHost = true
            Task {
                await hostModel.perform(.restart)
            }
        } else if SkyVersion.isOlder(appVersion, than: hostVersion), AppBundle.installedVersion == hostVersion {
            AppBundle.relaunch()
        }
    }

    private func sideChatId(for targetDestination: DesktopDestination) -> String? {
        if case .sideChat(let id) = targetDestination {
            return id
        }
        return nil
    }

    private func sideChatId(for targetPanel: DesktopRightPanelMode?) -> String? {
        if case .sideChat(let id) = targetPanel {
            return id
        }
        return nil
    }

    private func syncSubscriptions(
        previousDestination: DesktopDestination,
        previousRightPanel: DesktopRightPanelMode?
    ) {
        var previousIds = Set<String>()
        if let id = sideChatId(for: previousDestination) {
            previousIds.insert(id)
        }
        if let id = sideChatId(for: previousRightPanel) {
            previousIds.insert(id)
        }

        var currentIds = Set<String>()
        if let id = sideChatId(for: destination) {
            currentIds.insert(id)
        }
        if let id = sideChatId(for: rightPanelMode) {
            currentIds.insert(id)
        }

        let removed = previousIds.subtracting(currentIds)
        for id in removed {
            Task {
                await store.unsubscribeSideChat(conversationId: id)
            }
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
            reconcileHostVersion(snapshot)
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
            window.styleMask.insert(.fullSizeContentView)
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .hidden
            window.toolbar = nil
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
        Window(SkyAppVariant.current.displayName, id: "main") {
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
            .frame(minWidth: 820, minHeight: 560)
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1180, height: 780)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("새 사이드챗") {
                    desktopModel.openNewSideChatDraft()
                }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(!desktopModel.isConnected)
            }
            CommandGroup(replacing: .appSettings) {
                Button("설정...") {
                    desktopModel.openSettings(.connections)
                }
                .keyboardShortcut(",", modifiers: .command)
            }
            CommandGroup(after: .undoRedo) {
                Button("사이드챗 보관 되돌리기") {
                    desktopModel.undoLastSettleSideChat()
                }
                .keyboardShortcut("z", modifiers: [.command, .shift])
                .disabled(!desktopModel.hasUndoableSettle)
            }
            CommandGroup(after: .sidebar) {
                Button("사이드바 토글") {
                    desktopModel.toggleSidebar()
                }
                .keyboardShortcut("\\", modifiers: .command)

                Button("빠른 사이드챗 스플릿") {
                    desktopModel.toggleQuickSideChatSplit()
                }
                .keyboardShortcut("j", modifiers: .command)
                .disabled(!desktopModel.isConnected)

                Button("인스펙터 토글") {
                    desktopModel.toggleInspector()
                }
                .keyboardShortcut("i", modifiers: .command)
                .disabled(!desktopModel.isConnected)

                Button("통합 검색") {
                    desktopModel.openSearchSheet()
                }
                .keyboardShortcut("k", modifiers: .command)
                .disabled(!desktopModel.isConnected)

                Divider()

                Button("메인 채팅") {
                    desktopModel.openMainChat()
                }
                .keyboardShortcut("1", modifiers: .command)

                Button("기억") {
                    desktopModel.openMemory()
                }
                .keyboardShortcut("2", modifiers: .command)
                .disabled(!desktopModel.isConnected)

                Button("예약 · 루틴") {
                    desktopModel.openRoutines()
                }
                .keyboardShortcut("3", modifiers: .command)
                .disabled(!desktopModel.isConnected)
            }
        }
    }
}
