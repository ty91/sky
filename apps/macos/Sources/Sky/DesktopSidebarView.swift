import AppKit
import SkyKit
import SwiftUI

struct DesktopSidebarView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @ObservedObject var hostModel: HostServiceModel

    @State private var isRunningExpanded = true
    @State private var isShowingHostPopover = false
    @State private var renamingConversation: ConversationSummary?
    @State private var renameDraft = ""

    private var mainConversation: ConversationSummary? {
        store.mainConversation
    }

    private var isMainRunning: Bool {
        guard let mainId = store.mainConversationId ?? mainConversation?.id else {
            return false
        }
        return store.activeTurns[mainId] != nil || mainConversation?.activeTurn != nil
    }

    private var mainUnreadCount: Int {
        mainConversation?.unreadCount ?? 0
    }

    private var runningSideChats: [ConversationSummary] {
        store.runningSideChats
    }

    private var regularActiveSideChats: [ConversationSummary] {
        let runningIds = Set(runningSideChats.map(\.id))
        return store.activeSideChats.filter { !runningIds.contains($0.id) }
    }

    private var archivedSideChats: [ConversationSummary] {
        store.archivedSideChats
    }

    var body: some View {
        VStack(spacing: 0) {
            Color.clear
                .frame(height: 36)

            Group {
                switch model.destination {
                case .settings(let activeSection):
                    settingsSidebarContent(activeSection: activeSection)
                default:
                    workspaceSidebarContent
                }
            }

            Rectangle()
                .fill(SkyPalette.hairline)
                .frame(height: 1)

            DesktopUpdateBanner(updater: model.updater)

            sidebarFooter
        }
        .frame(width: 268)
        .background(SkyPalette.sidebarBackground)
        .alert(
            "사이드챗 이름 변경",
            isPresented: Binding(
                get: { renamingConversation != nil },
                set: { presented in
                    if !presented {
                        renamingConversation = nil
                    }
                }
            )
        ) {
            TextField("제목", text: $renameDraft)
            Button("취소", role: .cancel) {
                renamingConversation = nil
            }
            Button("저장") {
                if let target = renamingConversation {
                    let draft = renameDraft
                    Task {
                        await store.renameConversation(target.id, title: draft)
                    }
                }
                renamingConversation = nil
            }
        }
    }

    private var workspaceSidebarContent: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Text(SkyAppVariant.current.displayName)
                    .font(.system(size: 21, weight: .bold))
                    .foregroundStyle(SkyPalette.primaryInk)

                Spacer()

                SidebarHeaderIconButton(
                    systemImage: "magnifyingglass",
                    disabled: !store.isConnected,
                    helpText: "통합 검색 (⌘K)"
                ) {
                    model.openSearchSheet()
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 10)

            VStack(alignment: .leading, spacing: 2) {
                PrimaryNavRow(
                    title: "메인 채팅",
                    systemImage: "bubble.left.and.bubble.right.fill",
                    isSelected: model.destination == .mainChat,
                    isDisabled: false,
                    isRunning: isMainRunning,
                    hasUnreadDot: !isMainRunning && mainUnreadCount > 0 && model.destination != .mainChat,
                    badgeCount: nil
                ) {
                    model.openMainChat()
                }

                PrimaryNavRow(
                    title: "기억",
                    systemImage: "brain",
                    isSelected: model.destination == .memory,
                    isDisabled: !store.isConnected,
                    isRunning: false,
                    hasUnreadDot: false,
                    badgeCount: nil
                ) {
                    model.openMemory()
                }

                PrimaryNavRow(
                    title: "예약 · 루틴",
                    systemImage: "clock",
                    isSelected: model.destination == .routines,
                    isDisabled: !store.isConnected,
                    isRunning: false,
                    hasUnreadDot: false,
                    badgeCount: store.runningBackgroundTasks.isEmpty ? nil : store.runningBackgroundTasks.count
                ) {
                    model.openRoutines()
                }
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 10)

            Rectangle()
                .fill(SkyPalette.hairline)
                .frame(height: 1)
                .padding(.horizontal, 14)

            HStack(spacing: 4) {
                Text("사이드챗")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(SkyPalette.secondaryInk)

                Spacer()

                SidebarSmallIconButton(
                    systemImage: "plus",
                    disabled: !store.isConnected,
                    helpText: "새 사이드챗 (⌘N)"
                ) {
                    model.openNewSideChatDraft()
                }

                SidebarSmallIconButton(
                    systemImage: store.showArchived ? "archivebox.fill" : "archivebox",
                    isActive: store.showArchived,
                    disabled: !store.isConnected,
                    helpText: store.showArchived ? "보관됨 숨기기" : "보관됨 보기"
                ) {
                    Task {
                        await store.setShowArchived(!store.showArchived)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 6)

            SkyScrollView(topIndicatorInset: 2, bottomIndicatorInset: 2) {
                LazyVStack(alignment: .leading, spacing: 2) {
                    if !runningSideChats.isEmpty {
                        Button {
                            withAnimation(.easeOut(duration: 0.16)) {
                                isRunningExpanded.toggle()
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Text("작업 중 \(runningSideChats.count)")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                                Spacer()
                                Image(systemName: isRunningExpanded ? "chevron.down" : "chevron.right")
                                    .font(.system(size: 9.5, weight: .semibold))
                                    .foregroundStyle(SkyPalette.tertiaryInk)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if isRunningExpanded {
                            ForEach(runningSideChats) { conversation in
                                sideChatRow(conversation, isRunning: true, isArchived: false)
                            }
                        }

                        if !regularActiveSideChats.isEmpty {
                            Rectangle()
                                .fill(SkyPalette.hairline)
                                .frame(height: 1)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                        }
                    }

                    ForEach(regularActiveSideChats) { conversation in
                        sideChatRow(conversation, isRunning: false, isArchived: false)
                    }

                    if store.showArchived {
                        if !runningSideChats.isEmpty || !regularActiveSideChats.isEmpty {
                            Rectangle()
                                .fill(SkyPalette.hairline)
                                .frame(height: 1)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                        }

                        HStack(spacing: 6) {
                            Text("보관됨 \(archivedSideChats.count)")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(SkyPalette.tertiaryInk)
                            Spacer()
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)

                        ForEach(archivedSideChats) { conversation in
                            sideChatRow(conversation, isRunning: false, isArchived: true)
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 2)
            }

            if store.isConnected {
                Rectangle()
                    .fill(SkyPalette.hairline)
                    .frame(height: 1)
                    .padding(.horizontal, 14)

                Button {
                    Task {
                        await store.setShowArchived(!store.showArchived)
                    }
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: store.showArchived ? "archivebox.fill" : "archivebox")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(store.showArchived ? SkyPalette.primaryInk : SkyPalette.secondaryInk)

                        Text(
                            store.showArchived
                                ? "보관됨 \(archivedSideChats.count)"
                                : (archivedSideChats.isEmpty ? "보관됨" : "보관됨 \(archivedSideChats.count)")
                        )
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(store.showArchived ? SkyPalette.primaryInk : SkyPalette.secondaryInk)

                        Spacer()

                        Image(systemName: store.showArchived ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(SkyPalette.tertiaryInk)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 9)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func settingsSidebarContent(activeSection: DesktopSettingsSection) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                model.openMainChat()
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 12.5, weight: .semibold))
                    Text("설정")
                        .font(.system(size: 18, weight: .bold))
                }
                .foregroundStyle(SkyPalette.primaryInk)
                .padding(.horizontal, 16)
                .padding(.bottom, 14)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            SkyScrollView(topIndicatorInset: 2, bottomIndicatorInset: 2) {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(DesktopSettingsSection.allCases) { section in
                        SettingsNavPillRow(
                            title: section.title,
                            systemImage: section.systemImage,
                            isSelected: activeSection == section,
                            isDisabled: section.requiresConnection && !store.isConnected
                        ) {
                            model.destination = .settings(section)
                        }
                    }
                }
                .padding(.horizontal, 10)
            }
        }
    }

    private var sidebarFooter: some View {
        HStack(spacing: 6) {
            Button {
                isShowingHostPopover.toggle()
            } label: {
                HStack(spacing: 8) {
                    SkyStatusDot(
                        color: model.connectionStatusColor,
                        size: 7,
                        isPulsing: store.connectionState == .connecting
                    )
                    Text(model.activeHostDisplayName)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(SkyPalette.primaryInk)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(SkyPalette.tertiaryInk)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(SkyPalette.subtleFill)
                )
            }
            .buttonStyle(.plain)
            .popover(isPresented: $isShowingHostPopover, arrowEdge: .top) {
                HostSwitcherPopover(
                    model: model,
                    store: store,
                    hostModel: hostModel
                ) {
                    isShowingHostPopover = false
                }
            }

            SidebarHeaderIconButton(
                systemImage: "gearshape",
                isActive: model.isInSettings,
                helpText: "설정"
            ) {
                if model.isInSettings {
                    model.openMainChat()
                } else {
                    model.openSettings(.connections)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private func isSideChatSelected(_ id: String) -> Bool {
        if case .sideChat(let activeId) = model.destination, activeId == id {
            return true
        }
        return false
    }

    private func isSideChatInSplit(_ id: String) -> Bool {
        if case .sideChat(let splitId) = model.rightPanelMode, splitId == id {
            return true
        }
        return false
    }

    private func sideChatRow(
        _ conversation: ConversationSummary,
        isRunning: Bool,
        isArchived: Bool
    ) -> some View {
        SidebarSideChatRow(
            conversation: conversation,
            isSelected: isSideChatSelected(conversation.id),
            isInSplit: isSideChatInSplit(conversation.id),
            isRunning: isRunning,
            isArchived: isArchived,
            onTap: {
                model.openSideChat(conversation.id)
            },
            onOpenSplit: {
                model.openSideChatInSplit(conversation.id)
            },
            onSettle: {
                model.settleSideChat(conversation.id)
            },
            onUnarchive: {
                Task {
                    await store.setConversationArchived(conversation.id, archived: false)
                }
            }
        )
        .contextMenu {
            Button("스플릿으로 열기") {
                model.openSideChatInSplit(conversation.id)
            }
            Button("메인에 요약 반영") {
                Task {
                    _ = await store.promoteSideChatToMain(conversation.id)
                }
            }
            Divider()
            Button(conversation.pinnedAt == nil ? "고정" : "고정 해제") {
                Task {
                    await store.setConversationPinned(
                        conversation.id,
                        pinned: conversation.pinnedAt == nil
                    )
                }
            }
            Button(conversation.memoryPolicy == .include ? "기억에서 제외" : "기억에 포함") {
                Task {
                    await store.setConversationMemoryPolicy(
                        conversation.id,
                        policy: conversation.memoryPolicy == .include ? .exclude : .include
                    )
                }
            }
            Button("이름 변경") {
                renameDraft = conversation.title ?? ""
                renamingConversation = conversation
            }
            if conversation.archivedAt == nil {
                Button("보관") {
                    model.settleSideChat(conversation.id)
                }
            } else {
                Button("보관 해제") {
                    Task {
                        await store.setConversationArchived(conversation.id, archived: false)
                    }
                }
            }
            Divider()
            Button("삭제", role: .destructive) {
                model.deleteSideChat(conversation.id)
            }
        }
    }
}

private struct PrimaryNavRow: View {
    let title: String
    let systemImage: String
    let isSelected: Bool
    let isDisabled: Bool
    let isRunning: Bool
    let hasUnreadDot: Bool
    let badgeCount: Int?
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: systemImage)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(
                        isDisabled
                            ? SkyPalette.tertiaryInk.opacity(0.5)
                            : (isSelected ? SkyPalette.primaryInk : SkyPalette.secondaryInk)
                    )
                    .frame(width: 18)

                Text(title)
                    .font(.system(size: 13.5, weight: isSelected ? .semibold : .medium))
                    .foregroundStyle(
                        isDisabled
                            ? SkyPalette.tertiaryInk.opacity(0.6)
                            : SkyPalette.primaryInk
                    )

                Spacer(minLength: 4)

                if isRunning {
                    ProgressView()
                        .controlSize(.mini)
                        .accessibilityHidden(true)
                } else if hasUnreadDot {
                    Circle()
                        .fill(SkyPalette.primaryInk)
                        .frame(width: 6, height: 6)
                }

                if let badgeCount, badgeCount > 0 {
                    Text("\(badgeCount)")
                        .font(.system(size: 10.5, weight: .semibold, design: .rounded))
                        .foregroundStyle(SkyPalette.primaryButtonForeground)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(SkyPalette.primaryButtonFill))
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 8.5)
            .background(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(
                        isSelected
                            ? SkyPalette.sidebarSelection
                            : (isHovering && !isDisabled ? SkyPalette.sidebarHover : Color.clear)
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .onHover { isHovering = $0 }
    }
}

private struct SidebarHeaderIconButton: View {
    let systemImage: String
    var isActive: Bool = false
    var disabled: Bool = false
    var helpText: String = ""
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(
                    disabled
                        ? SkyPalette.tertiaryInk.opacity(0.5)
                        : (isActive ? SkyPalette.primaryInk : SkyPalette.secondaryInk)
                )
                .frame(width: 28, height: 28)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(
                            isActive
                                ? SkyPalette.sidebarSelection
                                : (isHovering ? SkyPalette.sidebarHover : Color.clear)
                        )
                )
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .help(helpText)
        .onHover { isHovering = $0 }
    }
}

private struct SidebarSmallIconButton: View {
    let systemImage: String
    var isActive: Bool = false
    var disabled: Bool = false
    var helpText: String = ""
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(
                    disabled
                        ? SkyPalette.tertiaryInk.opacity(0.45)
                        : (isActive ? SkyPalette.primaryInk : SkyPalette.secondaryInk)
                )
                .frame(width: 24, height: 24)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(
                            isActive
                                ? SkyPalette.sidebarSelection
                                : (isHovering ? SkyPalette.sidebarHover : Color.clear)
                        )
                )
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .help(helpText)
        .onHover { isHovering = $0 }
    }
}

private struct SidebarSideChatRow: View {
    let conversation: ConversationSummary
    let isSelected: Bool
    let isInSplit: Bool
    let isRunning: Bool
    let isArchived: Bool
    let onTap: () -> Void
    let onOpenSplit: () -> Void
    let onSettle: () -> Void
    let onUnarchive: () -> Void
    @State private var isHovering = false

    private var displayTitle: String {
        if let title = conversation.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        return "새 사이드챗"
    }

    var body: some View {
        HStack(spacing: 6) {
            Button(action: onTap) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 5) {
                        if isRunning {
                            ProgressView()
                                .controlSize(.mini)
                                .accessibilityHidden(true)
                        } else if conversation.pinnedAt != nil {
                            Image(systemName: "pin.fill")
                                .font(.system(size: 9.5, weight: .semibold))
                                .foregroundStyle(SkyPalette.secondaryInk)
                        } else if conversation.unreadCount > 0 {
                            Circle()
                                .fill(SkyPalette.primaryInk)
                                .frame(width: 6, height: 6)
                        }

                        Text(displayTitle)
                            .font(
                                .system(
                                    size: 13,
                                    weight: isSelected || conversation.unreadCount > 0 ? .semibold : .medium
                                )
                            )
                            .foregroundStyle(isArchived ? SkyPalette.secondaryInk : SkyPalette.primaryInk)
                            .lineLimit(1)

                        Spacer(minLength: 4)

                        if !isHovering {
                            if isInSplit {
                                Image(systemName: "rectangle.righthalf.inset.filled")
                                    .font(.system(size: 10, weight: .medium))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                            } else if let timestamp = SkyFormatters.relativeTimestamp(
                                fromMillis: conversation.lastMessageAt ?? conversation.updatedAt
                            ) {
                                Text(timestamp)
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(SkyPalette.tertiaryInk)
                            }
                        }
                    }

                    HStack(spacing: 5) {
                        if let preview = conversation.lastMessagePreview?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !preview.isEmpty {
                            Text(preview)
                                .font(.system(size: 11.5))
                                .foregroundStyle(SkyPalette.secondaryInk)
                                .lineLimit(1)
                        } else if isArchived {
                            Text("보관됨")
                                .font(.system(size: 11.5))
                                .foregroundStyle(SkyPalette.tertiaryInk)
                        }

                        Spacer(minLength: 0)

                        if conversation.unreadCount > 0 && !isRunning && !isHovering {
                            Text("\(conversation.unreadCount)")
                                .font(.system(size: 10, weight: .semibold, design: .rounded))
                                .foregroundStyle(SkyPalette.primaryButtonForeground)
                                .padding(.horizontal, 5.5)
                                .padding(.vertical, 1.5)
                                .background(Capsule().fill(SkyPalette.primaryButtonFill))
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isHovering {
                HStack(spacing: 2) {
                    if isArchived {
                        RowHoverActionButton(
                            systemImage: "arrow.uturn.backward",
                            helpText: "보관 해제",
                            action: onUnarchive
                        )
                    } else {
                        RowHoverActionButton(
                            systemImage: "rectangle.righthalf.inset.filled",
                            helpText: "스플릿으로 열기",
                            action: onOpenSplit
                        )
                        RowHoverActionButton(
                            systemImage: "checkmark",
                            helpText: "정리 · 보관",
                            action: onSettle
                        )
                    }
                }
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(
                    isSelected
                        ? SkyPalette.sidebarSelection
                        : (isHovering ? SkyPalette.sidebarHover : Color.clear)
                )
        )
        .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        .onHover { isHovering = $0 }
    }
}

private struct RowHoverActionButton: View {
    let systemImage: String
    let helpText: String
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(isHovering ? SkyPalette.primaryInk : SkyPalette.secondaryInk)
                .frame(width: 24, height: 24)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(isHovering ? SkyPalette.sidebarSelection : SkyPalette.subtleFill)
                )
        }
        .buttonStyle(.plain)
        .help(helpText)
        .onHover { isHovering = $0 }
    }
}

private struct SettingsNavPillRow: View {
    let title: String
    let systemImage: String
    let isSelected: Bool
    let isDisabled: Bool
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: systemImage)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(
                        isDisabled
                            ? SkyPalette.tertiaryInk.opacity(0.5)
                            : SkyPalette.primaryInk
                    )
                    .frame(width: 20)

                Text(title)
                    .font(.system(size: 13.5, weight: isSelected ? .semibold : .medium))
                    .foregroundStyle(
                        isDisabled
                            ? SkyPalette.tertiaryInk.opacity(0.6)
                            : SkyPalette.primaryInk
                    )

                Spacer()
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9.5)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(
                        isSelected
                            ? SkyPalette.sidebarSelection
                            : (isHovering && !isDisabled ? SkyPalette.sidebarHover : Color.clear)
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .onHover { isHovering = $0 }
    }
}
