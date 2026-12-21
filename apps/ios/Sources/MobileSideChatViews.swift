import SkyKit
import SwiftUI
import UIKit

struct MobileSharedAttachmentItem: Identifiable {
    let id = UUID()
    let fileURL: URL
}

struct MobileAttachmentShareSheet: UIViewControllerRepresentable {
    let fileURL: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

func makeTemporaryAttachmentURL(attachment: ConversationAttachment, data: Data) throws -> URL {
    let safeFilename = attachment.filename.isEmpty ? "attachment" : attachment.filename
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(
        at: directory,
        withIntermediateDirectories: true
    )
    let fileURL = directory.appendingPathComponent(safeFilename)
    try data.write(to: fileURL, options: [.atomic])
    return fileURL
}

func formatRelativeMillis(_ millis: Double?) -> String? {
    guard let millis, millis > 0 else { return nil }
    let date = Date(timeIntervalSince1970: millis / 1000.0)
    let formatter = RelativeDateTimeFormatter()
    formatter.unitsStyle = .abbreviated
    return formatter.localizedString(for: date, relativeTo: Date())
}

struct MobileSideChatRow: View {
    let conversation: ConversationSummary
    let isRunning: Bool

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 5) {
                    if conversation.pinnedAt != nil {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(.orange)
                    }

                    Text(displayTitle)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)

                    if conversation.memoryPolicy == .include {
                        Image(systemName: "brain")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }

                    Spacer(minLength: 4)

                    if let timestamp = relativeTimestamp {
                        Text(timestamp)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }

                if let preview = conversation.lastMessagePreview, !preview.isEmpty {
                    Text(preview)
                        .font(.caption)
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
                    .foregroundStyle(.white)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(Color.accentColor))
            }
        }
        .padding(.vertical, 2)
    }

    private var displayTitle: String {
        if let title = conversation.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        return "새 사이드챗"
    }

    private var relativeTimestamp: String? {
        let millis = conversation.lastMessageAt ?? conversation.updatedAt
        return formatRelativeMillis(Double(millis))
    }
}

struct MobileSideChatDetailView: View {
    @ObservedObject var store: SkyAppStore
    let conversationId: String
    var isInSheet: Bool = false
    var onOpenQuickSideChat: (() -> Void)? = nil
    let onDismissAfterRemoval: () -> Void

    @State private var sharedAttachment: MobileSharedAttachmentItem?
    @State private var isShowingRenameAlert = false
    @State private var renameDraft = ""
    @State private var isShowingDeleteConfirmation = false
    @State private var isPromoting = false
    @State private var showPromotedToast = false

    private var conversation: ConversationSummary? {
        store.conversations.first(where: { $0.id == conversationId })
    }

    private var isPinned: Bool {
        conversation?.pinnedAt != nil
    }

    private var isArchived: Bool {
        conversation?.archivedAt != nil
    }

    private var isMemoryIncluded: Bool {
        conversation?.memoryPolicy == .include
    }

    var body: some View {
        ConversationDetailView(
            store: store,
            conversationId: conversationId,
            onOpenAttachment: { attachment, data in
                do {
                    let url = try makeTemporaryAttachmentURL(attachment: attachment, data: data)
                    sharedAttachment = MobileSharedAttachmentItem(fileURL: url)
                } catch {
                    store.lastError = error.localizedDescription
                }
            }
        )
        .overlay(alignment: .top) {
            if showPromotedToast {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                    Text("메인에 반영됨")
                        .font(.caption.weight(.medium))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(.ultraThinMaterial, in: Capsule())
                .padding(.top, 8)
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(.easeInOut(duration: 0.2), value: showPromotedToast)
        .toolbar {
            if isInSheet {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button("닫기") {
                        onDismissAfterRemoval()
                    }
                }
            }

            ToolbarItemGroup(placement: .navigationBarTrailing) {
                if let onOpenQuickSideChat {
                    Button {
                        onOpenQuickSideChat()
                    } label: {
                        Image(systemName: "square.and.pencil")
                    }
                }

                Menu {
                    Button {
                        Task {
                            await promoteToMain()
                        }
                    } label: {
                        Label("메인에 요약 반영", systemImage: "arrow.uturn.left")
                    }
                    .disabled(isPromoting)

                    Button {
                        let nextPolicy: MemoryPolicy = isMemoryIncluded ? .exclude : .include
                        Task {
                            await store.setConversationMemoryPolicy(conversationId, policy: nextPolicy)
                        }
                    } label: {
                        Label(
                            isMemoryIncluded ? "기억 제외" : "기억 포함",
                            systemImage: isMemoryIncluded ? "brain.head.profile" : "brain"
                        )
                    }

                    Button {
                        Task {
                            await store.setConversationPinned(conversationId, pinned: !isPinned)
                        }
                    } label: {
                        Label(
                            isPinned ? "고정 해제" : "고정",
                            systemImage: isPinned ? "pin.slash" : "pin"
                        )
                    }

                    Button {
                        renameDraft = conversation?.title ?? ""
                        isShowingRenameAlert = true
                    } label: {
                        Label("이름 변경", systemImage: "pencil")
                    }

                    Divider()

                    Button {
                        Task {
                            if isArchived {
                                await store.setConversationArchived(conversationId, archived: false)
                            } else {
                                await store.settleSideChat(conversationId)
                                onDismissAfterRemoval()
                            }
                        }
                    } label: {
                        Label(
                            isArchived ? "보관 해제" : "보관",
                            systemImage: isArchived ? "arrow.uturn.backward" : "archivebox"
                        )
                    }

                    Button(role: .destructive) {
                        isShowingDeleteConfirmation = true
                    } label: {
                        Label("삭제", systemImage: "trash")
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
            }
        }
        .sheet(item: $sharedAttachment) { item in
            MobileAttachmentShareSheet(fileURL: item.fileURL)
        }
        .alert("이름 변경", isPresented: $isShowingRenameAlert) {
            TextField("제목", text: $renameDraft)
            Button("취소", role: .cancel) {}
            Button("저장") {
                let title = renameDraft
                Task {
                    await store.renameConversation(conversationId, title: title)
                }
            }
        }
        .confirmationDialog("사이드챗 삭제", isPresented: $isShowingDeleteConfirmation) {
            Button("삭제", role: .destructive) {
                Task {
                    await store.deleteConversation(conversationId)
                    onDismissAfterRemoval()
                }
            }
            Button("취소", role: .cancel) {}
        }
    }

    private func promoteToMain() async {
        isPromoting = true
        defer { isPromoting = false }
        if await store.promoteSideChatToMain(conversationId) != nil {
            showPromotedToast = true
            try? await Task.sleep(for: .seconds(2))
            showPromotedToast = false
        }
    }
}

struct MobileQuickSideChatSheet: View {
    @ObservedObject var store: SkyAppStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var createdConversationId: String?
    @State private var draftText: String = ""
    @State private var selectedModel: String? = nil
    @State private var memoryPolicy: MemoryPolicy = .exclude
    @State private var pendingAttachments: [SkyPendingAttachment] = []
    @State private var isSending = false
    @FocusState private var isComposerFocused: Bool

    private var hostDefaultModel: String? {
        if let model = store.daemonStatus?.agent.model, !model.isEmpty {
            return model
        }
        if let model = store.configuration?.settings.model, !model.isEmpty {
            return model
        }
        return nil
    }

    private var canSend: Bool {
        store.isConnected && !isSending && (
            !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pendingAttachments.isEmpty
        )
    }

    private var activePillFill: Color {
        if colorScheme == .dark {
            return Color(red: 0.945, green: 0.945, blue: 0.960)
        }
        return Color(red: 0.110, green: 0.110, blue: 0.125)
    }

    private var activePillForeground: Color {
        if colorScheme == .dark {
            return Color(red: 0.085, green: 0.085, blue: 0.095)
        }
        return Color.white
    }

    var body: some View {
        NavigationStack {
            if let conversationId = createdConversationId {
                MobileSideChatDetailView(
                    store: store,
                    conversationId: conversationId,
                    isInSheet: true,
                    onDismissAfterRemoval: {
                        dismiss()
                    }
                )
                .id(conversationId)
            } else {
                draftComposerView
            }
        }
        .onDisappear {
            if let id = createdConversationId, store.selectedConversationId != id {
                Task {
                    await store.unsubscribeSideChat(conversationId: id)
                }
            }
        }
    }

    private var draftComposerView: some View {
        Color(uiColor: .systemBackground)
            .ignoresSafeArea()
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        Button {
                            memoryPolicy = memoryPolicy == .exclude ? .include : .exclude
                        } label: {
                            let included = memoryPolicy == .include
                            HStack(spacing: 5) {
                                Image(systemName: included ? "brain" : "brain.head.profile")
                                    .font(.system(size: 11.5, weight: .medium))
                                Text(included ? "기억 포함" : "기억 제외")
                                    .font(.system(size: 12.5, weight: .medium))
                            }
                            .foregroundStyle(included ? activePillForeground : .secondary)
                            .padding(.horizontal, 11)
                            .frame(height: 30)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(included ? activePillFill : Color.primary.opacity(colorScheme == .dark ? 0.10 : 0.06))
                            )
                            .overlay(
                                Capsule(style: .continuous)
                                    .strokeBorder(
                                        included ? Color.clear : Color.primary.opacity(colorScheme == .dark ? 0.12 : 0.08),
                                        lineWidth: 0.5
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(isSending)

                        Spacer()
                    }
                    .padding(.horizontal, 4)

                    SkyComposerView(
                        draftText: $draftText,
                        pendingAttachments: $pendingAttachments,
                        isSending: isSending,
                        isDisabled: !store.isConnected,
                        activeModel: selectedModel,
                        defaultModel: hostDefaultModel,
                        isFocused: $isComposerFocused,
                        onSelectModel: { model in
                            selectedModel = model
                        },
                        onSend: { _ in
                            Task {
                                await sendFirstMessage()
                            }
                        }
                    )
                }
                .padding(.horizontal, 14)
                .padding(.top, 8)
                .padding(.bottom, 8)
                .background {
                    SkyComposerDockBackdrop()
                }
            }
            .navigationTitle("새 사이드챗")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button("취소") {
                        dismiss()
                    }
                    .disabled(isSending)
                }
            }
            .onAppear {
                isComposerFocused = true
            }
    }

    private func sendFirstMessage() async {
        guard canSend else { return }
        let text = draftText
        let attachments = pendingAttachments
        isSending = true
        defer { isSending = false }

        guard let created = await store.createSideChat(
            model: selectedModel,
            memoryPolicy: memoryPolicy
        ) else {
            return
        }

        draftText = ""
        pendingAttachments = []
        createdConversationId = created.id

        await store.sendMessage(
            conversationId: created.id,
            text: text,
            attachments: attachments.map { ($0.filename, $0.mimeType, $0.data) }
        )
    }
}
