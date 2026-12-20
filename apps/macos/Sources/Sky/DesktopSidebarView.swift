import AppKit
import SkyKit
import SwiftUI

struct DesktopSidebarView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @ObservedObject var hostModel: HostServiceModel

    @State private var isShowingSearch = false
    @State private var isRunningExpanded = true
    @State private var isShowingHostPopover = false
    @State private var renamingConversation: ConversationSummary?
    @State private var renameDraft = ""
    @FocusState private var isSearchFocused: Bool

    private var runningConversations: [ConversationSummary] {
        store.filteredConversations.filter { isConversationRunning($0) }
    }

    private var regularConversations: [ConversationSummary] {
        store.filteredConversations.filter { !isConversationRunning($0) }
    }

    var body: some View {
        VStack(spacing: 0) {
            Color.clear
                .frame(height: 36)

            Group {
                switch model.destination {
                case .chat:
                    chatSidebarContent
                case .settings(let activeSection):
                    settingsSidebarContent(activeSection: activeSection)
                }
            }

            Rectangle()
                .fill(SkyPalette.hairline)
                .frame(height: 1)

            sidebarFooter
        }
        .frame(width: 268)
        .background(SkyPalette.sidebarBackground)
        .onChange(of: model.searchFocusNonce) { _ in
            if model.destination != .chat {
                model.destination = .chat
            }
            withAnimation(.easeOut(duration: 0.16)) {
                isShowingSearch = true
            }
            DispatchQueue.main.async {
                isSearchFocused = true
            }
        }
        .alert(
            "대화 이름 변경",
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

    private var chatSidebarContent: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Text("Sky")
                    .font(.system(size: 21, weight: .bold))
                    .foregroundStyle(SkyPalette.primaryInk)

                Spacer()

                SidebarHeaderIconButton(
                    systemImage: "magnifyingglass",
                    isActive: isShowingSearch || !store.searchQuery.isEmpty,
                    helpText: "검색"
                ) {
                    withAnimation(.easeOut(duration: 0.16)) {
                        if isShowingSearch && store.searchQuery.isEmpty {
                            isShowingSearch = false
                        } else {
                            isShowingSearch = true
                            DispatchQueue.main.async {
                                isSearchFocused = true
                            }
                        }
                    }
                }

                SidebarHeaderIconButton(
                    systemImage: "square.and.pencil",
                    disabled: !store.isConnected,
                    helpText: "새 대화"
                ) {
                    model.startFreshThreadLanding()
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 10)

            if isShowingSearch || !store.searchQuery.isEmpty {
                HStack(spacing: 7) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(SkyPalette.tertiaryInk)

                    TextField("검색", text: $store.searchQuery)
                        .textFieldStyle(.plain)
                        .font(.system(size: 13))
                        .focused($isSearchFocused)

                    if !store.searchQuery.isEmpty {
                        Button {
                            store.searchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 12))
                                .foregroundStyle(SkyPalette.tertiaryInk)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(SkyPalette.subtleFill)
                )
                .padding(.horizontal, 12)
                .padding(.bottom, 10)
            }

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    if !runningConversations.isEmpty {
                        Button {
                            withAnimation(.easeOut(duration: 0.16)) {
                                isRunningExpanded.toggle()
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Text("작업 중")
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                                Spacer()
                                Text("\(runningConversations.count)")
                                    .font(.system(size: 11, weight: .semibold, design: .rounded))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                                Image(systemName: isRunningExpanded ? "chevron.down" : "chevron.right")
                                    .font(.system(size: 9.5, weight: .semibold))
                                    .foregroundStyle(SkyPalette.tertiaryInk)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if isRunningExpanded {
                            ForEach(runningConversations) { conversation in
                                threadRow(conversation, isRunning: true)
                            }
                        }

                        Rectangle()
                            .fill(SkyPalette.hairline)
                            .frame(height: 1)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                    }

                    ForEach(regularConversations) { conversation in
                        threadRow(conversation, isRunning: false)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
            }

            if store.isConnected {
                Button {
                    Task {
                        await store.setShowArchived(!store.showArchived)
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: store.showArchived ? "archivebox.fill" : "archivebox")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(store.showArchived ? SkyPalette.primaryInk : SkyPalette.secondaryInk)

                        Text(store.showArchived ? "보관됨 표시 중" : "보관됨")
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(store.showArchived ? SkyPalette.primaryInk : SkyPalette.secondaryInk)

                        Spacer()

                        Image(systemName: store.showArchived ? "checkmark" : "chevron.right")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(SkyPalette.tertiaryInk)
                    }
                    .padding(.horizontal, 14)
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
                model.destination = .chat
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

            ScrollView {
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
                    model.destination = .chat
                } else {
                    model.openSettings(.connections)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private func isConversationRunning(_ conversation: ConversationSummary) -> Bool {
        store.activeTurns[conversation.id] != nil || conversation.activeTurn != nil
    }

    private func threadRow(_ conversation: ConversationSummary, isRunning: Bool) -> some View {
        SidebarThreadRow(
            conversation: conversation,
            isSelected: store.selectedConversationId == conversation.id && model.destination == .chat,
            isRunning: isRunning
        ) {
            model.selectConversation(conversation.id)
        }
        .contextMenu {
            Button("이름 변경") {
                renameDraft = conversation.title ?? ""
                renamingConversation = conversation
            }
            Button(conversation.archivedAt == nil ? "보관" : "보관 해제") {
                Task {
                    await store.setConversationArchived(
                        conversation.id,
                        archived: conversation.archivedAt == nil
                    )
                }
            }
            Divider()
            Button("삭제", role: .destructive) {
                Task {
                    await store.deleteConversation(conversation.id)
                }
            }
        }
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

private struct SidebarThreadRow: View {
    let conversation: ConversationSummary
    let isSelected: Bool
    let isRunning: Bool
    let onTap: () -> Void
    @State private var isHovering = false

    private var displayTitle: String {
        if let title = conversation.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        return "새 대화"
    }

    var body: some View {
        Button(action: onTap) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    if isRunning {
                        ProgressView()
                            .controlSize(.mini)
                            .accessibilityHidden(true)
                    } else if conversation.unreadCount > 0 {
                        Circle()
                            .fill(SkyPalette.primaryInk)
                            .frame(width: 6, height: 6)
                    }

                    Text(displayTitle)
                        .font(.system(size: 13, weight: isSelected || conversation.unreadCount > 0 ? .semibold : .medium))
                        .foregroundStyle(SkyPalette.primaryInk)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if let timestamp = SkyFormatters.relativeTimestamp(
                        fromMillis: conversation.lastMessageAt ?? conversation.updatedAt
                    ) {
                        Text(timestamp)
                            .font(.system(size: 11))
                            .foregroundStyle(SkyPalette.tertiaryInk)
                    }
                }

                HStack(spacing: 5) {
                    sourceIcon

                    if let preview = conversation.lastMessagePreview?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !preview.isEmpty {
                        Text(preview)
                            .font(.system(size: 11.5))
                            .foregroundStyle(SkyPalette.secondaryInk)
                            .lineLimit(1)
                    } else if conversation.archivedAt != nil {
                        Text("보관됨")
                            .font(.system(size: 11.5))
                            .foregroundStyle(SkyPalette.tertiaryInk)
                    }

                    Spacer(minLength: 0)

                    if conversation.unreadCount > 0 && !isRunning {
                        Text("\(conversation.unreadCount)")
                            .font(.system(size: 10, weight: .semibold, design: .rounded))
                            .foregroundStyle(SkyPalette.primaryButtonForeground)
                            .padding(.horizontal, 5.5)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(SkyPalette.primaryButtonFill))
                    }
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 8.5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(
                        isSelected
                            ? SkyPalette.sidebarSelection
                            : (isHovering ? SkyPalette.sidebarHover : Color.clear)
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { isHovering = $0 }
    }

    @ViewBuilder
    private var sourceIcon: some View {
        switch conversation.source {
        case .app:
            EmptyView()
        case .slackDM:
            Image(systemName: "number")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(SkyPalette.tertiaryInk)
        case .scheduled:
            Image(systemName: "clock")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(SkyPalette.tertiaryInk)
        }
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
