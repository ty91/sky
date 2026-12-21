import SwiftUI

public struct ConversationListView: View {
    @ObservedObject private var store: SkyAppStore
    private let onSelectConversation: ((String) -> Void)?

    @State private var renamingConversation: ConversationSummary?
    @State private var renameDraft: String = ""

    public init(
        store: SkyAppStore,
        onSelectConversation: ((String) -> Void)? = nil
    ) {
        self.store = store
        self.onSelectConversation = onSelectConversation
    }

    public var body: some View {
        List(selection: selectionBinding) {
            ForEach(store.filteredConversations) { conversation in
                ConversationRowView(
                    conversation: conversation,
                    isRunning: store.activeTurns[conversation.id] != nil || conversation.activeTurn != nil
                )
                .tag(conversation.id)
                .contentShape(Rectangle())
                .onTapGesture {
                    handleSelect(conversation.id)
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
        .searchable(text: $store.searchQuery)
        .toolbar {
            ToolbarItemGroup(placement: .automatic) {
                Button {
                    Task {
                        await store.setShowArchived(!store.showArchived)
                    }
                } label: {
                    Label(
                        store.showArchived ? "보관됨 숨기기" : "보관됨 보기",
                        systemImage: store.showArchived ? "archivebox.fill" : "archivebox"
                    )
                }

                Button {
                    Task {
                        if let created = await store.createConversation() {
                            onSelectConversation?(created.id)
                        }
                    }
                } label: {
                    Label("새 대화", systemImage: "square.and.pencil")
                }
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

    private var selectionBinding: Binding<String?> {
        Binding(
            get: { store.selectedConversationId },
            set: { newValue in
                if let newValue {
                    handleSelect(newValue)
                } else {
                    Task {
                        await store.selectConversation(nil)
                    }
                }
            }
        )
    }

    private func handleSelect(_ id: String) {
        Task {
            await store.selectConversation(id)
        }
        onSelectConversation?(id)
    }
}

private struct ConversationRowView: View {
    let conversation: ConversationSummary
    let isRunning: Bool

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(displayTitle)
                        .font(.headline)
                        .lineLimit(1)

                    sourceBadge

                    Spacer(minLength: 4)

                    if let timestamp = relativeTimestamp {
                        Text(timestamp)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }

                if let preview = conversation.lastMessagePreview, !preview.isEmpty {
                    Text(preview)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            if isRunning {
                ProgressView()
                    .controlSize(.small)
            } else if conversation.unreadCount > 0 {
                Text("\(conversation.unreadCount)")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(SkyPalette.primaryButtonForeground)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(SkyPalette.primaryButtonFill))
            }
        }
        .padding(.vertical, 2)
    }

    private var displayTitle: String {
        if let title = conversation.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        return "새 대화"
    }

    @ViewBuilder
    private var sourceBadge: some View {
        switch conversation.source {
        case .app:
            EmptyView()
        case .slackDM:
            HStack(spacing: 3) {
                Image(systemName: "number")
                Text("Slack DM")
            }
            .font(.caption2.weight(.medium))
            .foregroundStyle(SkyPalette.secondaryInk)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Capsule().fill(SkyPalette.subtleFill))
        case .scheduled:
            Image(systemName: "clock")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    private var relativeTimestamp: String? {
        let millis = conversation.lastMessageAt ?? conversation.updatedAt
        guard millis > 0 else { return nil }
        let date = Date(timeIntervalSince1970: TimeInterval(millis) / 1000)
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .abbreviated
        return formatter.localizedString(for: date, relativeTo: Date())
    }
}
