import SkyKit
import SwiftUI
import UIKit

private enum MobileDestination: Hashable {
    case main
    case memory
    case routines
    case search
    case sideChat(String)
}

private enum MobileCompactRoute: Hashable {
    case memory
    case routines
    case search
    case sideChat(String)
}

private enum MobileActiveSheet: String, Identifiable {
    case navigation
    case quickSideChat
    case operations
    case qrScanner

    var id: String { rawValue }
}

struct MobileRootView: View {
    @ObservedObject var store: SkyAppStore
    @ObservedObject var notifications: MobileNotificationDelegate
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var selectedDestination: MobileDestination = .main
    @State private var compactPath: [MobileCompactRoute] = []
    @State private var activeSheet: MobileActiveSheet?
    @State private var pendingSheet: MobileActiveSheet?
    @State private var scannedPayload: PairingQRPayload?
    @State private var isAutoPairing = false
    @State private var pairingErrorMessage: String?

    private var needsPairing: Bool {
        if case .revoked = store.connectionState {
            return true
        }
        return store.currentProfile == nil
    }

    var body: some View {
        Group {
            if needsPairing {
                pairingRoot
            } else {
                workspaceRoot
            }
        }
        .sheet(item: $activeSheet, onDismiss: handleSheetDismiss) { sheet in
            Group {
                switch sheet {
                case .navigation:
                    MobileNavigationSheet(
                        store: store,
                        selectedDestination: currentActiveDestination,
                        onSelectDestination: { destination in
                            activeSheet = nil
                            navigate(to: destination)
                        },
                        onOpenQuickSideChat: {
                            pendingSheet = .quickSideChat
                            activeSheet = nil
                        },
                        onOpenSettings: {
                            pendingSheet = .operations
                            activeSheet = nil
                        }
                    )
                case .quickSideChat:
                    MobileQuickSideChatSheet(store: store)
                case .operations:
                    MobileOperationsSheetContainer(store: store)
                case .qrScanner:
                    QRScannerView { payload in
                        handleScannedPayload(payload)
                    }
                }
            }
            .tint(SkyPalette.primaryInk)
        }
        .alert(
            "연결 오류",
            isPresented: Binding(
                get: { pairingErrorMessage != nil },
                set: { presented in
                    if !presented {
                        pairingErrorMessage = nil
                    }
                }
            )
        ) {
            Button("확인", role: .cancel) {
                pairingErrorMessage = nil
            }
        } message: {
            Text(pairingErrorMessage ?? "")
        }
    }

    private var currentActiveDestination: MobileDestination {
        if horizontalSizeClass == .regular {
            return selectedDestination
        }
        guard let last = compactPath.last else {
            return .main
        }
        switch last {
        case .memory:
            return .memory
        case .routines:
            return .routines
        case .search:
            return .search
        case .sideChat(let id):
            return .sideChat(id)
        }
    }

    private var pairingRoot: some View {
        NavigationStack {
            PairingConnectView(
                store: store,
                deviceName: UIDevice.current.name,
                platform: "ios",
                scannedPayload: $scannedPayload,
                onTapScanQR: {
                    activeSheet = .qrScanner
                }
            )
            .navigationTitle("Sky")
            .toolbar {
                if !store.savedProfiles.isEmpty {
                    ToolbarItem(placement: .navigationBarLeading) {
                        Menu("저장된 호스트") {
                            ForEach(store.savedProfiles) { profile in
                                Button {
                                    Task {
                                        await store.connectProfile(profile)
                                    }
                                } label: {
                                    Text(profile.hostname ?? profile.endpoint)
                                }
                            }
                        }
                    }
                }

                if isAutoPairing {
                    ToolbarItem(placement: .navigationBarTrailing) {
                        ProgressView()
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var workspaceRoot: some View {
        ZStack(alignment: .bottom) {
            if horizontalSizeClass == .regular {
                regularWorkspace
            } else {
                compactWorkspace
            }

            if let settled = store.lastSettledSideChat, activeSheet != .navigation {
                MobileUndoSettleBanner(
                    conversation: settled,
                    onUndo: {
                        Task {
                            await store.undoLastSettleSideChat()
                        }
                    },
                    onDismiss: {
                        store.dismissLastSettledSideChat()
                    }
                )
                .padding(.horizontal, 16)
                .padding(.bottom, 74)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.easeInOut(duration: 0.2), value: store.lastSettledSideChat?.id)
        .onChange(of: horizontalSizeClass) { newSizeClass in
            syncNavigationForSizeClass(newSizeClass)
        }
        .onChange(of: store.conversations) { conversations in
            let validIds = Set(conversations.map(\.id))
            if case .sideChat(let id) = selectedDestination, !validIds.contains(id) {
                selectedDestination = .main
            }
            if case .sideChat(let id) = compactPath.last, !validIds.contains(id) {
                compactPath = []
            }
            openPendingNotification()
        }
        .onChange(of: notifications.pendingRoute) { _ in
            openPendingNotification()
        }
        .onAppear {
            openPendingNotification()
        }
    }

    private var regularWorkspace: some View {
        NavigationSplitView {
            MobileNavigationListView(
                store: store,
                selectedDestination: selectedDestination,
                onSelectDestination: { destination in
                    navigate(to: destination)
                },
                onOpenQuickSideChat: {
                    activeSheet = .quickSideChat
                }
            )
            .navigationTitle(hostLabel ?? "Sky")
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    connectionStatusButton
                }
                ToolbarItemGroup(placement: .navigationBarTrailing) {
                    Button {
                        activeSheet = .quickSideChat
                    } label: {
                        Image(systemName: "square.and.pencil")
                    }

                    Button {
                        activeSheet = .operations
                    } label: {
                        Image(systemName: "gearshape")
                    }
                }
            }
        } detail: {
            NavigationStack {
                regularDetailView
            }
        }
    }

    @ViewBuilder
    private var regularDetailView: some View {
        switch selectedDestination {
        case .main:
            MobileMainThreadView(
                store: store,
                showMenuButton: false,
                onOpenMenu: {},
                onOpenQuickSideChat: {
                    activeSheet = .quickSideChat
                }
            )
        case .sideChat(let conversationId):
            MobileSideChatDetailView(
                store: store,
                conversationId: conversationId,
                onOpenQuickSideChat: {
                    activeSheet = .quickSideChat
                },
                onDismissAfterRemoval: {
                    navigate(to: .main)
                }
            )
            .id(conversationId)
        case .memory:
            MobileMemoryView(store: store)
        case .routines:
            MobileRoutinesView(store: store)
        case .search:
            MobileSearchView(store: store) { result in
                handleSearchResultSelection(result)
            }
        }
    }

    private var compactWorkspace: some View {
        NavigationStack(path: $compactPath) {
            MobileMainThreadView(
                store: store,
                showMenuButton: true,
                onOpenMenu: {
                    activeSheet = .navigation
                },
                onOpenQuickSideChat: {
                    activeSheet = .quickSideChat
                }
            )
            .navigationDestination(for: MobileCompactRoute.self) { route in
                switch route {
                case .sideChat(let conversationId):
                    MobileSideChatDetailView(
                        store: store,
                        conversationId: conversationId,
                        onDismissAfterRemoval: {
                            compactPath = []
                            if let mainId = store.mainConversationId {
                                Task {
                                    await store.selectConversation(mainId)
                                }
                            }
                        }
                    )
                    .id(conversationId)
                case .memory:
                    MobileMemoryView(store: store)
                case .routines:
                    MobileRoutinesView(store: store)
                case .search:
                    MobileSearchView(store: store) { result in
                        handleSearchResultSelection(result)
                    }
                }
            }
        }
        .onChange(of: compactPath) { path in
            if path.isEmpty, let mainId = store.mainConversationId, store.selectedConversationId != mainId {
                Task {
                    await store.selectConversation(mainId)
                }
            }
        }
    }

    private func openPendingNotification() {
        guard let route = notifications.pendingRoute else { return }
        if let current = store.currentProfile, current.hostId != route.hostId {
            guard let profile = store.savedProfiles.first(where: { $0.hostId == route.hostId }) else {
                notifications.pendingRoute = nil
                return
            }
            Task {
                await store.connectProfile(profile)
                if store.currentProfile?.hostId == route.hostId {
                    openPendingNotification()
                } else {
                    notifications.pendingRoute = nil
                }
            }
            return
        }
        if route.isMainConversation {
            activeSheet = nil
            navigate(to: .main)
        } else if store.conversations.contains(where: { $0.id == route.conversationId }) {
            activeSheet = nil
            navigate(to: .sideChat(route.conversationId))
        }
    }

    private func navigate(to destination: MobileDestination) {
        notifications.pendingRoute = nil
        selectedDestination = destination

        switch destination {
        case .main:
            if horizontalSizeClass != .regular {
                compactPath = []
            }
            if let mainId = store.mainConversationId {
                Task {
                    await store.selectConversation(mainId)
                }
            }
        case .memory:
            if horizontalSizeClass != .regular {
                compactPath = [.memory]
            }
        case .routines:
            if horizontalSizeClass != .regular {
                compactPath = [.routines]
            }
        case .search:
            if horizontalSizeClass != .regular {
                compactPath = [.search]
            }
        case .sideChat(let conversationId):
            if horizontalSizeClass != .regular {
                compactPath = [.sideChat(conversationId)]
            }
            Task {
                await store.selectConversation(conversationId)
            }
        }
    }

    private func handleSearchResultSelection(_ result: MessageSearchResult) {
        if result.conversationKind == .main {
            navigate(to: .main)
        } else {
            navigate(to: .sideChat(result.conversationId))
        }
    }

    private func syncNavigationForSizeClass(_ newSizeClass: UserInterfaceSizeClass?) {
        if newSizeClass == .regular {
            selectedDestination = currentActiveDestination
        } else {
            switch selectedDestination {
            case .main:
                compactPath = []
            case .memory:
                compactPath = [.memory]
            case .routines:
                compactPath = [.routines]
            case .search:
                compactPath = [.search]
            case .sideChat(let id):
                compactPath = [.sideChat(id)]
            }
        }
    }

    private func handleSheetDismiss() {
        if let next = pendingSheet {
            pendingSheet = nil
            activeSheet = next
        }
    }

    private var connectionStatusButton: some View {
        Button {
            switch store.connectionState {
            case .disconnected, .error:
                Task {
                    await store.connectSavedProfile()
                }
            case .connected, .connecting, .revoked:
                activeSheet = .operations
            }
        } label: {
            Circle()
                .fill(connectionStatusColor(for: store.connectionState))
                .frame(width: 9, height: 9)
        }
        .buttonStyle(.plain)
    }

    private var hostLabel: String? {
        switch store.connectionState {
        case .connected(let identity):
            return identity.hostname
        default:
            return store.currentProfile?.hostname
        }
    }

    private func handleScannedPayload(_ payload: PairingQRPayload) {
        scannedPayload = payload
        guard !isAutoPairing else { return }
        let deviceName = UIDevice.current.name
        Task {
            isAutoPairing = true
            defer { isAutoPairing = false }
            do {
                try await store.pairAndConnect(
                    endpoint: payload.endpoint,
                    code: payload.code,
                    deviceName: deviceName,
                    platform: "ios"
                )
            } catch {
                pairingErrorMessage = error.localizedDescription
            }
        }
    }
}

private func connectionStatusColor(for state: SkyConnectionState) -> Color {
    switch state {
    case .connected:
        return SkyPalette.statusGreen
    case .connecting:
        return SkyPalette.statusAmber
    case .disconnected:
        return SkyPalette.tertiaryInk
    case .error, .revoked:
        return SkyPalette.statusRed
    }
}

private struct MobileMainThreadView: View {
    @ObservedObject var store: SkyAppStore
    let showMenuButton: Bool
    let onOpenMenu: () -> Void
    let onOpenQuickSideChat: () -> Void

    @State private var sharedAttachment: MobileSharedAttachmentItem?

    private var mainConversationId: String? {
        store.mainConversationId ?? store.mainConversation?.id
    }

    private var isActivityRunning: Bool {
        if let mainId = mainConversationId, store.activeTurns[mainId] != nil {
            return true
        }
        return !store.runningBackgroundTasks.isEmpty
    }

    var body: some View {
        Group {
            if let mainId = mainConversationId {
                ConversationDetailView(
                    store: store,
                    conversationId: mainId,
                    onOpenAttachment: { attachment, data in
                        do {
                            let url = try makeTemporaryAttachmentURL(attachment: attachment, data: data)
                            sharedAttachment = MobileSharedAttachmentItem(fileURL: url)
                        } catch {
                            store.lastError = error.localizedDescription
                        }
                    }
                )
                .id(mainId)
            } else {
                emptyMainPlaceholder
            }
        }
        .navigationTitle("Sky")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if showMenuButton {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button {
                        onOpenMenu()
                    } label: {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(connectionStatusColor(for: store.connectionState))
                                .frame(width: 8, height: 8)
                            Image(systemName: "line.3.horizontal")
                        }
                    }
                }
            }

            ToolbarItem(placement: .principal) {
                HStack(spacing: 6) {
                    Text("Sky")
                        .font(.headline)
                    if isActivityRunning {
                        ProgressView()
                            .controlSize(.mini)
                    }
                }
            }

            ToolbarItem(placement: .navigationBarTrailing) {
                Button {
                    onOpenQuickSideChat()
                } label: {
                    Image(systemName: "square.and.pencil")
                }
                .disabled(!store.isConnected)
            }
        }
        .sheet(item: $sharedAttachment) { item in
            MobileAttachmentShareSheet(fileURL: item.fileURL)
        }
    }

    @ViewBuilder
    private var emptyMainPlaceholder: some View {
        VStack(spacing: 12) {
            switch store.connectionState {
            case .connecting, .connected:
                ProgressView()
            case .disconnected, .error:
                Image(systemName: "wifi.slash")
                    .font(.system(size: 32))
                    .foregroundStyle(.secondary)
                Button("다시 연결") {
                    Task {
                        await store.connectSavedProfile()
                    }
                }
                .buttonStyle(SkyProminentButtonStyle())
            case .revoked:
                EmptyView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

private struct MobileNavigationSheet: View {
    @ObservedObject var store: SkyAppStore
    let selectedDestination: MobileDestination
    let onSelectDestination: (MobileDestination) -> Void
    let onOpenQuickSideChat: () -> Void
    let onOpenSettings: () -> Void

    @Environment(\.dismiss) private var dismiss

    private var hostTitle: String {
        if case .connected(let identity) = store.connectionState {
            return identity.hostname
        }
        return store.currentProfile?.hostname ?? "Sky"
    }

    var body: some View {
        NavigationStack {
            ZStack(alignment: .bottom) {
                MobileNavigationListView(
                    store: store,
                    selectedDestination: selectedDestination,
                    onSelectDestination: onSelectDestination,
                    onOpenQuickSideChat: onOpenQuickSideChat
                )

                if let settled = store.lastSettledSideChat {
                    MobileUndoSettleBanner(
                        conversation: settled,
                        onUndo: {
                            Task {
                                await store.undoLastSettleSideChat()
                            }
                        },
                        onDismiss: {
                            store.dismissLastSettledSideChat()
                        }
                    )
                    .padding(.horizontal, 16)
                    .padding(.bottom, 16)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(.easeInOut(duration: 0.2), value: store.lastSettledSideChat?.id)
            .navigationTitle(hostTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button("닫기") {
                        dismiss()
                    }
                }
                ToolbarItemGroup(placement: .navigationBarTrailing) {
                    Button {
                        onOpenQuickSideChat()
                    } label: {
                        Image(systemName: "square.and.pencil")
                    }
                    .disabled(!store.isConnected)

                    Button {
                        onOpenSettings()
                    } label: {
                        Image(systemName: "gearshape")
                    }
                }
            }
        }
    }
}

private struct MobileNavigationListView: View {
    @ObservedObject var store: SkyAppStore
    let selectedDestination: MobileDestination
    let onSelectDestination: (MobileDestination) -> Void
    let onOpenQuickSideChat: () -> Void

    private var runningSideChats: [ConversationSummary] {
        store.runningSideChats
    }

    private var idleActiveSideChats: [ConversationSummary] {
        let runningIds = Set(runningSideChats.map(\.id))
        return store.activeSideChats.filter { !runningIds.contains($0.id) }
    }

    private var archivedSideChats: [ConversationSummary] {
        store.archivedSideChats
    }

    private var routinesBadgeCount: Int {
        store.runningBackgroundTasks.count + store.scheduledJobs.filter { $0.status == .pending }.count
    }

    private var isMainRunning: Bool {
        if let mainId = store.mainConversationId {
            return store.activeTurns[mainId] != nil
        }
        return false
    }

    var body: some View {
        List {
            Section {
                primaryRow(
                    title: "메인 채팅",
                    systemImage: "bubble.left.and.bubble.right",
                    destination: .main,
                    isRunning: isMainRunning,
                    badgeCount: store.mainConversation?.unreadCount ?? 0
                )

                primaryRow(
                    title: "기억",
                    systemImage: "brain",
                    destination: .memory
                )

                primaryRow(
                    title: "예약 · 루틴",
                    systemImage: "calendar.badge.clock",
                    destination: .routines,
                    isRunning: !store.runningBackgroundTasks.isEmpty,
                    badgeCount: routinesBadgeCount
                )

                primaryRow(
                    title: "검색",
                    systemImage: "magnifyingglass",
                    destination: .search
                )
            }

            if !runningSideChats.isEmpty {
                Section("작업 중") {
                    ForEach(runningSideChats) { conversation in
                        sideChatRowItem(conversation, isRunning: true)
                    }
                }
            }

            Section {
                if idleActiveSideChats.isEmpty && runningSideChats.isEmpty {
                    Text("사이드챗 없음")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(idleActiveSideChats) { conversation in
                        sideChatRowItem(conversation, isRunning: false)
                    }
                }

                Button {
                    Task {
                        await store.setShowArchived(!store.showArchived)
                    }
                } label: {
                    HStack {
                        Label(archivedToggleLabel, systemImage: store.showArchived ? "archivebox.fill" : "archivebox")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        Spacer()
                        Image(systemName: store.showArchived ? "chevron.down" : "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.tertiary)
                    }
                }
                .buttonStyle(.plain)

                if store.showArchived {
                    ForEach(archivedSideChats) { conversation in
                        sideChatRowItem(
                            conversation,
                            isRunning: store.activeTurns[conversation.id] != nil || conversation.activeTurn != nil
                        )
                    }
                }
            } header: {
                HStack {
                    Text("사이드챗")
                    Spacer()
                    Button {
                        onOpenQuickSideChat()
                    } label: {
                        Image(systemName: "plus")
                            .font(.caption.weight(.bold))
                    }
                    .disabled(!store.isConnected)
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    private var archivedToggleLabel: String {
        let count = archivedSideChats.count
        if store.showArchived || count > 0 {
            return "보관됨 \(count)"
        }
        return "보관됨"
    }

    private func primaryRow(
        title: String,
        systemImage: String,
        destination: MobileDestination,
        isRunning: Bool = false,
        badgeCount: Int = 0
    ) -> some View {
        let isSelected = selectedDestination == destination
        return Button {
            onSelectDestination(destination)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: systemImage)
                    .foregroundStyle(isSelected ? SkyPalette.primaryInk : SkyPalette.secondaryInk)
                    .frame(width: 22)
                Text(title)
                    .font(.body.weight(isSelected ? .semibold : .regular))
                    .foregroundStyle(SkyPalette.primaryInk)
                Spacer()
                if isRunning {
                    ProgressView()
                        .controlSize(.small)
                } else if badgeCount > 0 {
                    Text("\(badgeCount)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(SkyPalette.primaryButtonForeground)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(SkyPalette.primaryButtonFill))
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(isSelected ? SkyPalette.sidebarSelection : nil)
    }

    private func sideChatRowItem(_ conversation: ConversationSummary, isRunning: Bool) -> some View {
        let isSelected = selectedDestination == .sideChat(conversation.id)
        let isPinned = conversation.pinnedAt != nil
        let isArchived = conversation.archivedAt != nil
        let isMemoryIncluded = conversation.memoryPolicy == .include

        return Button {
            onSelectDestination(.sideChat(conversation.id))
        } label: {
            MobileSideChatRow(conversation: conversation, isRunning: isRunning, isSelected: isSelected)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(isSelected ? SkyPalette.sidebarSelection : nil)
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            if isArchived {
                Button {
                    Task {
                        await store.setConversationArchived(conversation.id, archived: false)
                    }
                } label: {
                    Label("복원", systemImage: "arrow.uturn.backward")
                }
                .tint(SkyPalette.neutralSwipeAction)
            } else {
                Button {
                    Task {
                        await store.settleSideChat(conversation.id)
                    }
                } label: {
                    Label("보관", systemImage: "archivebox")
                }
                .tint(SkyPalette.neutralSwipeAction)
            }

            Button(role: .destructive) {
                Task {
                    await store.deleteConversation(conversation.id)
                }
            } label: {
                Label("삭제", systemImage: "trash")
            }
        }
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            Button {
                Task {
                    await store.setConversationPinned(conversation.id, pinned: !isPinned)
                }
            } label: {
                Label(isPinned ? "고정 해제" : "고정", systemImage: isPinned ? "pin.slash" : "pin")
            }
            .tint(SkyPalette.statusAmber)
        }
        .contextMenu {
            Button {
                Task {
                    _ = await store.promoteSideChatToMain(conversation.id)
                }
            } label: {
                Label("메인에 요약 반영", systemImage: "arrow.uturn.left")
            }

            Button {
                let nextPolicy: MemoryPolicy = isMemoryIncluded ? .exclude : .include
                Task {
                    await store.setConversationMemoryPolicy(conversation.id, policy: nextPolicy)
                }
            } label: {
                Label(
                    isMemoryIncluded ? "기억 제외" : "기억 포함",
                    systemImage: isMemoryIncluded ? "brain.head.profile" : "brain"
                )
            }

            Button {
                Task {
                    await store.setConversationPinned(conversation.id, pinned: !isPinned)
                }
            } label: {
                Label(isPinned ? "고정 해제" : "고정", systemImage: isPinned ? "pin.slash" : "pin")
            }

            Divider()

            Button {
                Task {
                    if isArchived {
                        await store.setConversationArchived(conversation.id, archived: false)
                    } else {
                        await store.settleSideChat(conversation.id)
                    }
                }
            } label: {
                Label(
                    isArchived ? "복원" : "보관",
                    systemImage: isArchived ? "arrow.uturn.backward" : "archivebox"
                )
            }

            Button(role: .destructive) {
                Task {
                    await store.deleteConversation(conversation.id)
                }
            } label: {
                Label("삭제", systemImage: "trash")
            }
        }
    }
}

private struct MobileUndoSettleBanner: View {
    let conversation: ConversationSummary
    let onUndo: () -> Void
    let onDismiss: () -> Void

    private var label: String {
        if let title = conversation.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return "\(title) 보관됨"
        }
        return "보관됨"
    }

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "archivebox")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)

            Text(label)
                .font(.subheadline)
                .lineLimit(1)

            Spacer(minLength: 4)

            Button("되돌리기") {
                onUndo()
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(SkyPalette.primaryButtonForeground)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(Capsule(style: .continuous).fill(SkyPalette.primaryButtonFill))
            .buttonStyle(.plain)

            Button {
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .shadow(color: .black.opacity(0.12), radius: 8, y: 3)
    }
}

private struct MobileOperationsSheetContainer: View {
    @ObservedObject var store: SkyAppStore
    @Environment(\.dismiss) private var dismiss

    @State private var isShowingDisconnectConfirmation = false
    @State private var isShowingHostManager = false

    private var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
    }

    private var buildNumber: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
    }

    private var hostTitle: String {
        if case .connected(let identity) = store.connectionState {
            return identity.hostname
        }
        return store.currentProfile?.hostname ?? "Sky"
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Button {
                        isShowingHostManager = true
                    } label: {
                        HStack(spacing: 8) {
                            Circle()
                                .fill(connectionStatusColor(for: store.connectionState))
                                .frame(width: 8, height: 8)

                            if let endpoint = store.currentProfile?.endpoint {
                                Text(endpoint)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }

                            if store.savedProfiles.count > 1 {
                                Text("호스트 \(store.savedProfiles.count)")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Capsule().fill(Color.secondary.opacity(0.14)))
                            }

                            Image(systemName: "chevron.up.chevron.down")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    Spacer()

                    Text("v\(appVersion) (\(buildNumber))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)

                Divider()

                OperationsSheetView(store: store)
            }
            .navigationTitle(hostTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button("연결 해제", role: .destructive) {
                        isShowingDisconnectConfirmation = true
                    }
                }
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("닫기") {
                        dismiss()
                    }
                }
            }
            .sheet(isPresented: $isShowingHostManager) {
                MobileHostProfilesSheet(store: store)
                    .tint(SkyPalette.primaryInk)
            }
            .confirmationDialog(
                "연결 해제",
                isPresented: $isShowingDisconnectConfirmation
            ) {
                Button("연결 해제", role: .destructive) {
                    disconnectCurrentHost()
                }
                Button("취소", role: .cancel) {}
            }
        }
    }

    private func disconnectCurrentHost() {
        if let current = store.currentProfile, store.savedProfiles.count > 1 {
            store.forgetProfile(current)
            if let fallback = store.savedProfiles.first {
                Task {
                    await store.connectProfile(fallback)
                }
            } else {
                dismiss()
            }
        } else {
            store.disconnectAndForgetProfile()
            dismiss()
        }
    }
}

private struct MobileHostProfilesSheet: View {
    @ObservedObject var store: SkyAppStore
    @Environment(\.dismiss) private var dismiss

    @State private var isShowingAddHost = false
    @State private var isShowingQRScanner = false
    @State private var scannedPayload: PairingQRPayload?
    @State private var isAutoPairing = false
    @State private var pairingErrorMessage: String?

    var body: some View {
        NavigationStack {
            List {
                Section("저장된 호스트") {
                    if store.savedProfiles.isEmpty {
                        Text("연결된 호스트 없음")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(store.savedProfiles) { profile in
                            let isActive = store.currentProfile?.id == profile.id
                            HStack(spacing: 10) {
                                Button {
                                    guard !isActive else { return }
                                    Task {
                                        await store.connectProfile(profile)
                                        dismiss()
                                    }
                                } label: {
                                    HStack(spacing: 10) {
                                        Circle()
                                            .fill(isActive ? connectionStatusColor(for: store.connectionState) : Color.secondary.opacity(0.35))
                                            .frame(width: 9, height: 9)

                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(profile.hostname ?? profile.endpoint)
                                                .font(.subheadline.weight(isActive ? .semibold : .medium))
                                                .foregroundStyle(.primary)
                                                .lineLimit(1)
                                            Text(profile.endpoint)
                                                .font(.caption.monospaced())
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                                .truncationMode(.middle)
                                        }

                                        Spacer(minLength: 4)

                                        if isActive {
                                            Image(systemName: "checkmark")
                                                .font(.caption.weight(.semibold))
                                                .foregroundStyle(SkyPalette.primaryInk)
                                        }
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button("제거", role: .destructive) {
                                    removeProfile(profile)
                                }
                            }
                        }
                    }
                }

                Section {
                    Button {
                        isShowingAddHost = true
                    } label: {
                        Label("새 호스트 연결", systemImage: "plus.circle")
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("호스트")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("완료") {
                        dismiss()
                    }
                }
            }
            .sheet(isPresented: $isShowingAddHost) {
                NavigationStack {
                    PairingConnectView(
                        store: store,
                        deviceName: UIDevice.current.name,
                        platform: "ios",
                        scannedPayload: $scannedPayload,
                        onTapScanQR: {
                            isShowingQRScanner = true
                        }
                    )
                    .navigationTitle("새 호스트 연결")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .navigationBarLeading) {
                            Button("취소") {
                                isShowingAddHost = false
                            }
                        }
                        if isAutoPairing {
                            ToolbarItem(placement: .navigationBarTrailing) {
                                ProgressView()
                            }
                        }
                    }
                }
                .tint(SkyPalette.primaryInk)
                .sheet(isPresented: $isShowingQRScanner) {
                    QRScannerView { payload in
                        handleScannedPayload(payload)
                    }
                    .tint(SkyPalette.primaryInk)
                }
                .onChange(of: store.currentProfile) { newProfile in
                    if newProfile != nil {
                        isShowingAddHost = false
                    }
                }
            }
            .alert(
                "연결 오류",
                isPresented: Binding(
                    get: { pairingErrorMessage != nil },
                    set: { presented in
                        if !presented {
                            pairingErrorMessage = nil
                        }
                    }
                )
            ) {
                Button("확인", role: .cancel) {
                    pairingErrorMessage = nil
                }
            } message: {
                Text(pairingErrorMessage ?? "")
            }
        }
    }

    private func removeProfile(_ profile: SkyConnectionProfile) {
        let wasActive = store.currentProfile?.id == profile.id
        store.forgetProfile(profile)
        if wasActive, let fallback = store.savedProfiles.first {
            Task {
                await store.connectProfile(fallback)
            }
        } else if store.savedProfiles.isEmpty {
            dismiss()
        }
    }

    private func handleScannedPayload(_ payload: PairingQRPayload) {
        scannedPayload = payload
        guard !isAutoPairing else { return }
        let deviceName = UIDevice.current.name
        Task {
            isAutoPairing = true
            defer { isAutoPairing = false }
            do {
                try await store.pairAndConnect(
                    endpoint: payload.endpoint,
                    code: payload.code,
                    deviceName: deviceName,
                    platform: "ios"
                )
                isShowingAddHost = false
                dismiss()
            } catch {
                pairingErrorMessage = error.localizedDescription
            }
        }
    }
}
