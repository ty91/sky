import PhotosUI
import SkyKit
import SwiftUI
import UIKit
import UniformTypeIdentifiers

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

struct MobilePhotoPickerToolbarButton: View {
    @ObservedObject var store: SkyAppStore
    let conversationId: String

    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var isUploadingPhotos = false

    var body: some View {
        Group {
            if isUploadingPhotos {
                ProgressView()
            } else {
                PhotosPicker(
                    selection: $selectedPhotoItems,
                    maxSelectionCount: 5,
                    matching: .images
                ) {
                    Image(systemName: "photo")
                }
                .disabled(!store.isConnected)
            }
        }
        .onChange(of: selectedPhotoItems) { items in
            guard !items.isEmpty else { return }
            selectedPhotoItems = []
            Task {
                await sendSelectedPhotos(items)
            }
        }
    }

    private func sendSelectedPhotos(_ items: [PhotosPickerItem]) async {
        isUploadingPhotos = true
        defer { isUploadingPhotos = false }

        var attachments: [(filename: String, mimeType: String, data: Data)] = []
        for (index, item) in items.enumerated() {
            guard let data = try? await item.loadTransferable(type: Data.self) else {
                continue
            }
            let contentType = item.supportedContentTypes.first ?? .jpeg
            let fileExtension = contentType.preferredFilenameExtension ?? "jpg"
            let mimeType = contentType.preferredMIMEType ?? "image/jpeg"
            let filename = "photo-\(index + 1).\(fileExtension)"
            attachments.append((filename: filename, mimeType: mimeType, data: data))
        }

        guard !attachments.isEmpty else { return }
        await store.sendMessage(
            conversationId: conversationId,
            text: "",
            attachments: attachments
        )
    }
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
                MobilePhotoPickerToolbarButton(
                    store: store,
                    conversationId: conversationId
                )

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

private struct MobileDraftAttachment: Identifiable, Sendable {
    let id = UUID()
    let filename: String
    let mimeType: String
    let data: Data
}

struct MobileQuickSideChatSheet: View {
    @ObservedObject var store: SkyAppStore
    @Environment(\.dismiss) private var dismiss

    @State private var createdConversationId: String?
    @State private var draftText: String = ""
    @State private var selectedModel: String? = nil
    @State private var memoryPolicy: MemoryPolicy = .exclude
    @State private var pendingAttachments: [MobileDraftAttachment] = []
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var isShowingFileImporter = false
    @State private var isShowingCustomModelAlert = false
    @State private var customModelDraft = ""
    @State private var isSending = false
    @FocusState private var isComposerFocused: Bool

    private static let fallbackModels = [
        "anthropic/claude-opus-5-5",
        "anthropic/claude-sonnet-4-5",
        "openai/gpt-5",
    ]

    private var hostDefaultModel: String? {
        if let model = store.daemonStatus?.agent.model, !model.isEmpty {
            return model
        }
        if let model = store.configuration?.settings.model, !model.isEmpty {
            return model
        }
        return nil
    }

    private var effectiveModelLabel: String {
        SkyUIFormatters.shortModelName(selectedModel ?? hostDefaultModel)
    }

    private var modelChoices: [String] {
        var result = Self.fallbackModels
        if let configured = hostDefaultModel, !result.contains(configured) {
            result.insert(configured, at: 0)
        }
        if let selectedModel, !selectedModel.isEmpty, !result.contains(selectedModel) {
            result.insert(selectedModel, at: 0)
        }
        return result
    }

    private var canSend: Bool {
        store.isConnected && !isSending && (
            !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pendingAttachments.isEmpty
        )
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
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Menu {
                    Button {
                        selectedModel = nil
                    } label: {
                        let defaultLabel = "기본 (\(SkyUIFormatters.shortModelName(hostDefaultModel)))"
                        if selectedModel == nil {
                            Label(defaultLabel, systemImage: "checkmark")
                        } else {
                            Text(defaultLabel)
                        }
                    }

                    Divider()

                    ForEach(modelChoices, id: \.self) { model in
                        Button {
                            selectedModel = model
                        } label: {
                            if selectedModel == model {
                                Label(model, systemImage: "checkmark")
                            } else {
                                Text(model)
                            }
                        }
                    }

                    Divider()

                    Button("직접 입력...") {
                        customModelDraft = selectedModel ?? ""
                        isShowingCustomModelAlert = true
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "cpu")
                        Text(effectiveModelLabel)
                            .lineLimit(1)
                    }
                    .font(.caption.weight(.medium))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color.secondary.opacity(0.14)))
                }
                .buttonStyle(.plain)

                Button {
                    memoryPolicy = memoryPolicy == .exclude ? .include : .exclude
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: memoryPolicy == .include ? "brain" : "brain.head.profile")
                        Text(memoryPolicy == .include ? "기억 포함" : "기억 제외")
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(memoryPolicy == .include ? Color.accentColor : Color.secondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color.secondary.opacity(0.14)))
                }
                .buttonStyle(.plain)

                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)

            Spacer()

            Divider()

            VStack(alignment: .leading, spacing: 8) {
                if !pendingAttachments.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(pendingAttachments) { item in
                                HStack(spacing: 4) {
                                    Image(systemName: item.mimeType.hasPrefix("image/") ? "photo" : "doc")
                                        .font(.caption)
                                    Text(item.filename)
                                        .font(.caption)
                                        .lineLimit(1)
                                    Button {
                                        pendingAttachments.removeAll(where: { $0.id == item.id })
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.caption)
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Capsule().fill(Color.secondary.opacity(0.15)))
                            }
                        }
                    }
                }

                HStack(alignment: .bottom, spacing: 8) {
                    Button {
                        isShowingFileImporter = true
                    } label: {
                        Image(systemName: "paperclip")
                    }
                    .buttonStyle(.borderless)
                    .disabled(isSending)

                    PhotosPicker(
                        selection: $selectedPhotoItems,
                        maxSelectionCount: 5,
                        matching: .images
                    ) {
                        Image(systemName: "photo")
                    }
                    .disabled(isSending)

                    TextField("메시지", text: $draftText, axis: .vertical)
                        .lineLimit(1...6)
                        .textFieldStyle(.roundedBorder)
                        .focused($isComposerFocused)
                        .disabled(isSending)

                    if isSending {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Button {
                            Task {
                                await sendFirstMessage()
                            }
                        } label: {
                            Image(systemName: "arrow.up.circle.fill")
                                .font(.title3)
                        }
                        .buttonStyle(.borderless)
                        .disabled(!canSend)
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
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
        .onChange(of: selectedPhotoItems) { items in
            guard !items.isEmpty else { return }
            selectedPhotoItems = []
            Task {
                await appendPhotos(items)
            }
        }
        .fileImporter(
            isPresented: $isShowingFileImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            if case .success(let urls) = result {
                loadSelectedFiles(urls)
            }
        }
        .alert("모델 지정", isPresented: $isShowingCustomModelAlert) {
            TextField("provider/model", text: $customModelDraft)
            Button("취소", role: .cancel) {}
            Button("적용") {
                let trimmed = customModelDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                selectedModel = trimmed.isEmpty ? nil : trimmed
            }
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

    private func appendPhotos(_ items: [PhotosPickerItem]) async {
        for (index, item) in items.enumerated() {
            guard let data = try? await item.loadTransferable(type: Data.self) else {
                continue
            }
            let contentType = item.supportedContentTypes.first ?? .jpeg
            let fileExtension = contentType.preferredFilenameExtension ?? "jpg"
            let mimeType = contentType.preferredMIMEType ?? "image/jpeg"
            let filename = "photo-\(pendingAttachments.count + index + 1).\(fileExtension)"
            pendingAttachments.append(
                MobileDraftAttachment(filename: filename, mimeType: mimeType, data: data)
            )
        }
    }

    private func loadSelectedFiles(_ urls: [URL]) {
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer {
                if scoped {
                    url.stopAccessingSecurityScopedResource()
                }
            }
            guard let data = try? Data(contentsOf: url) else { continue }
            let mimeType = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            pendingAttachments.append(
                MobileDraftAttachment(
                    filename: url.lastPathComponent,
                    mimeType: mimeType,
                    data: data
                )
            )
        }
    }
}
