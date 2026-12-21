import SwiftUI
import UniformTypeIdentifiers

private struct PendingAttachmentItem: Identifiable, Sendable {
    let id = UUID()
    let filename: String
    let mimeType: String
    let data: Data
}

private struct ExportableAttachmentDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.data] }
    let data: Data

    init(data: Data) {
        self.data = data
    }

    init(configuration: ReadConfiguration) throws {
        self.data = configuration.file.regularFileContents ?? Data()
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: data)
    }
}

public struct ConversationDetailView: View {
    @ObservedObject private var store: SkyAppStore
    public let conversationId: String
    public let availableModels: [String]
    public let onOpenAttachment: ((ConversationAttachment, Data) -> Void)?

    @State private var draftText: String = ""
    @State private var pendingAttachments: [PendingAttachmentItem] = []
    @State private var editingQueuedMessage: QueuedMessage?
    @State private var editingQueuedAttachments: [ConversationAttachment] = []
    @State private var stashedDraftText: String = ""
    @State private var stashedPendingAttachments: [PendingAttachmentItem] = []
    @State private var busyQueuedMessageId: String?
    @State private var isShowingFileImporter = false
    @State private var isShowingCustomModelAlert = false
    @State private var customModelDraft = ""
    @State private var exportDocument: ExportableAttachmentDocument?
    @State private var exportFilename: String = "attachment"
    @State private var isShowingExporter = false
    @State private var downloadingAttachmentId: String?
    @FocusState private var isComposerFocused: Bool

    private static let bottomAnchorId = "sky-conversation-bottom-anchor"

    public init(
        store: SkyAppStore,
        conversationId: String,
        availableModels: [String] = [
            "anthropic/claude-opus-5-5",
            "anthropic/claude-sonnet-4-5",
            "openai/gpt-5",
        ],
        onOpenAttachment: ((ConversationAttachment, Data) -> Void)? = nil
    ) {
        self.store = store
        self.conversationId = conversationId
        self.availableModels = availableModels
        self.onOpenAttachment = onOpenAttachment
    }

    private var conversation: ConversationSummary? {
        store.conversations.first(where: { $0.id == conversationId })
    }

    private var messages: [ChatMessage] {
        store.messagesByConversation[conversationId] ?? []
    }

    private var activeTurn: ActiveTurnSummary? {
        store.activeTurns[conversationId]
    }

    private var queuedMessages: [QueuedMessage] {
        store.queuedMessagesByConversation[conversationId] ?? []
    }

    private var streamingText: String {
        store.streamingTextByConversation[conversationId] ?? ""
    }

    private var hasMore: Bool {
        store.hasMoreByConversation[conversationId] ?? false
    }

    private var shouldShowStandaloneStreamingBubble: Bool {
        guard let activeTurn else { return false }
        let alreadyRendered = messages.contains(where: { $0.id == activeTurn.assistantMessageId })
        return !alreadyRendered && (!streamingText.isEmpty || !activeTurn.tools.isEmpty)
    }

    private var isEditingQueuedMessage: Bool {
        editingQueuedMessage != nil
    }

    private var hasAnyAttachments: Bool {
        !editingQueuedAttachments.isEmpty || !pendingAttachments.isEmpty
    }

    public var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        if hasMore {
                            HStack {
                                Spacer()
                                Button {
                                    Task {
                                        await store.loadOlderMessages(conversationId: conversationId)
                                    }
                                } label: {
                                    if store.loadingOlder {
                                        ProgressView()
                                            .controlSize(.small)
                                    } else {
                                        Text("이전 메시지 불러오기")
                                    }
                                }
                                .buttonStyle(.bordered)
                                .disabled(store.loadingOlder)
                                Spacer()
                            }
                            .padding(.top, 8)
                        }

                        ForEach(Array(messages.enumerated()), id: \.element.id) { index, message in
                            if shouldShowTimestampDivider(at: index) {
                                HStack {
                                    Spacer()
                                    Text(SkyUIFormatters.chatTimestampDivider(fromMillis: message.createdAt))
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(.secondary)
                                    Spacer()
                                }
                                .padding(.top, index == 0 ? 4 : 12)
                                .padding(.bottom, 4)
                            }

                            MessageBubbleView(
                                message: message,
                                activeTurn: activeTurn?.assistantMessageId == message.id ? activeTurn : nil,
                                streamingOverride: activeTurn?.assistantMessageId == message.id && message.status == .streaming
                                    ? streamingText
                                    : nil,
                                downloadingAttachmentId: downloadingAttachmentId,
                                onTapAttachment: { attachment in
                                    Task {
                                        await handleAttachmentTap(attachment)
                                    }
                                }
                            )
                            .id(message.id)
                        }

                        if shouldShowStandaloneStreamingBubble, let activeTurn {
                            StreamingBubbleView(
                                text: streamingText,
                                tools: activeTurn.tools
                            )
                            .id("streaming-\(activeTurn.turnId)")
                        }

                        if !queuedMessages.isEmpty {
                            QueuedMessagesSectionView(
                                queuedMessages: queuedMessages,
                                isRunning: activeTurn != nil,
                                editingQueuedMessageId: editingQueuedMessage?.id,
                                busyQueuedMessageId: busyQueuedMessageId,
                                onSendNow: promoteQueuedMessage,
                                onEdit: beginEditingQueuedMessage,
                                onCancelEdit: cancelEditingQueuedMessage,
                                onRemove: removeQueuedMessage
                            )
                            .padding(.top, 4)
                        }

                        Color.clear
                            .frame(height: 1)
                            .id(Self.bottomAnchorId)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
                .onChange(of: messages.count) { _ in
                    scrollToBottom(proxy)
                }
                .onChange(of: streamingText) { _ in
                    scrollToBottom(proxy)
                }
                .onChange(of: activeTurn?.tools.count ?? 0) { _ in
                    scrollToBottom(proxy)
                }
                .onChange(of: queuedMessages.count) { _ in
                    scrollToBottom(proxy)
                }
                .onChange(of: conversationId) { _ in
                    clearQueuedEditState(restoreStash: false)
                    scrollToBottom(proxy, animated: false)
                }
                .onAppear {
                    scrollToBottom(proxy, animated: false)
                }
            }

            Divider()

            composerBar
        }
        .navigationTitle(displayTitle)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar {
            ToolbarItem(placement: .automatic) {
                modelPickerMenu
            }
        }
        .onChange(of: queuedMessages) { updated in
            if let editing = editingQueuedMessage, !updated.contains(where: { $0.id == editing.id }) {
                clearQueuedEditState(restoreStash: true)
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
        .fileExporter(
            isPresented: $isShowingExporter,
            document: exportDocument,
            contentType: .data,
            defaultFilename: exportFilename
        ) { _ in
            exportDocument = nil
        }
        .alert("모델 지정", isPresented: $isShowingCustomModelAlert) {
            TextField("provider/model", text: $customModelDraft)
            Button("취소", role: .cancel) {}
            Button("적용") {
                let model = customModelDraft
                Task {
                    await store.setConversationModel(conversationId, model: model)
                }
            }
        }
    }

    private func shouldShowTimestampDivider(at index: Int) -> Bool {
        guard index < messages.count else { return false }
        if index == 0 {
            return true
        }
        let previous = messages[index - 1]
        let current = messages[index]
        return (current.createdAt - previous.createdAt) >= 20 * 60 * 1000
    }

    private var displayTitle: String {
        if let title = conversation?.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        return "새 대화"
    }

    private var effectiveModelLabel: String {
        if let model = conversation?.model, !model.isEmpty {
            return SkyUIFormatters.shortModelName(model)
        }
        if let configured = store.daemonStatus?.agent.model, !configured.isEmpty {
            return SkyUIFormatters.shortModelName(configured)
        }
        return "기본 모델"
    }

    private var modelPickerMenu: some View {
        Menu {
            Button {
                Task {
                    await store.setConversationModel(conversationId, model: nil)
                }
            } label: {
                if conversation?.model == nil {
                    Label("기본 모델", systemImage: "checkmark")
                } else {
                    Text("기본 모델")
                }
            }

            Divider()

            ForEach(modelChoices, id: \.self) { model in
                Button {
                    Task {
                        await store.setConversationModel(conversationId, model: model)
                    }
                } label: {
                    if conversation?.model == model {
                        Label(model, systemImage: "checkmark")
                    } else {
                        Text(model)
                    }
                }
            }

            Divider()

            Button("직접 입력...") {
                customModelDraft = conversation?.model ?? ""
                isShowingCustomModelAlert = true
            }
        } label: {
            Label(effectiveModelLabel, systemImage: "cpu")
        }
    }

    private var modelChoices: [String] {
        var result = availableModels
        if let configured = store.daemonStatus?.agent.model, !configured.isEmpty, !result.contains(configured) {
            result.insert(configured, at: 0)
        }
        if let current = conversation?.model, !current.isEmpty, !result.contains(current) {
            result.insert(current, at: 0)
        }
        return result
    }

    private var composerBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            if isEditingQueuedMessage {
                HStack(spacing: 8) {
                    Image(systemName: "pencil")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.accentColor)
                    Text("대기 메시지 편집 중")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("취소") {
                        cancelEditingQueuedMessage()
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 4)
            }

            if hasAnyAttachments {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(editingQueuedAttachments) { item in
                            HStack(spacing: 4) {
                                Image(systemName: item.mimeType.hasPrefix("image/") ? "photo" : "doc")
                                    .font(.caption)
                                Text(item.filename)
                                    .font(.caption)
                                    .lineLimit(1)
                                Button {
                                    editingQueuedAttachments.removeAll(where: { $0.id == item.id })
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
                .disabled(!store.isConnected)

                TextField("메시지", text: $draftText, axis: .vertical)
                    .lineLimit(1...6)
                    .textFieldStyle(.roundedBorder)
                    .focused($isComposerFocused)
                    .disabled(!store.isConnected)

                composerActionButtons
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    @ViewBuilder
    private var composerActionButtons: some View {
        if isEditingQueuedMessage {
            HStack(spacing: 6) {
                Button {
                    saveEditingQueuedMessage(steerAfterSave: true)
                } label: {
                    Image(systemName: "arrow.turn.up.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.primary)
                        .frame(width: 28, height: 28)
                        .background(Circle().fill(Color.secondary.opacity(0.16)))
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel("수정 후 바로 보내기")

                Button {
                    saveEditingQueuedMessage(steerAfterSave: false)
                } label: {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.title3)
                }
                .buttonStyle(.borderless)
                .disabled(!canSend)
                .accessibilityLabel("수정 저장")
            }
        } else if activeTurn != nil {
            if canSend {
                HStack(spacing: 6) {
                    Button {
                        sendCurrentDraft(mode: .steer)
                    } label: {
                        Image(systemName: "arrow.turn.up.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color.primary)
                            .frame(width: 28, height: 28)
                            .background(Circle().fill(Color.secondary.opacity(0.16)))
                    }
                    .buttonStyle(.plain)
                    .disabled(!store.isConnected)
                    .accessibilityLabel("바로 끼어들기")

                    Button {
                        sendCurrentDraft(mode: .queue)
                    } label: {
                        Image(systemName: "text.badge.plus")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color.white)
                            .frame(width: 28, height: 28)
                            .background(Circle().fill(Color.accentColor))
                    }
                    .buttonStyle(.plain)
                    .disabled(!store.isConnected)
                    .accessibilityLabel("대기열에 추가")
                }
            } else {
                Button {
                    Task {
                        await store.abortTurn(conversationId: conversationId)
                    }
                } label: {
                    Image(systemName: "stop.circle.fill")
                        .font(.title3)
                }
                .buttonStyle(.borderless)
                .foregroundStyle(.red)
                .accessibilityLabel("중단")
            }
        } else {
            Button {
                sendCurrentDraft(mode: .queue)
            } label: {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.title3)
            }
            .buttonStyle(.borderless)
            .disabled(!canSend)
            .accessibilityLabel("보내기")
        }
    }

    private var canSend: Bool {
        store.isConnected && (
            !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !pendingAttachments.isEmpty
                || !editingQueuedAttachments.isEmpty
        )
    }

    private func sendCurrentDraft(mode: MessageDispatchMode) {
        guard canSend else { return }
        let text = draftText
        let attachments = pendingAttachments.map { ($0.filename, $0.mimeType, $0.data) }
        draftText = ""
        pendingAttachments = []
        Task {
            await store.sendMessage(
                conversationId: conversationId,
                text: text,
                attachments: attachments,
                mode: mode
            )
        }
    }

    private func beginEditingQueuedMessage(_ item: QueuedMessage) {
        if editingQueuedMessage == nil {
            stashedDraftText = draftText
            stashedPendingAttachments = pendingAttachments
        }
        editingQueuedMessage = item
        editingQueuedAttachments = item.attachments
        draftText = item.text
        pendingAttachments = []
        isComposerFocused = true
    }

    private func cancelEditingQueuedMessage() {
        clearQueuedEditState(restoreStash: true)
    }

    private func clearQueuedEditState(restoreStash: Bool) {
        guard editingQueuedMessage != nil else { return }
        editingQueuedMessage = nil
        editingQueuedAttachments = []
        if restoreStash {
            draftText = stashedDraftText
            pendingAttachments = stashedPendingAttachments
        }
        stashedDraftText = ""
        stashedPendingAttachments = []
    }

    private func saveEditingQueuedMessage(steerAfterSave: Bool) {
        guard let editing = editingQueuedMessage else { return }
        let trimmed = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !editingQueuedAttachments.isEmpty || !pendingAttachments.isEmpty else {
            return
        }
        let updatedText = draftText
        let keptAttachmentIds = editingQueuedAttachments.map(\.id)
        let newAttachments = pendingAttachments.map { ($0.filename, $0.mimeType, $0.data) }
        let restoreText = stashedDraftText
        let restoreAttachments = stashedPendingAttachments

        editingQueuedMessage = nil
        editingQueuedAttachments = []
        stashedDraftText = ""
        stashedPendingAttachments = []
        draftText = restoreText
        pendingAttachments = restoreAttachments
        busyQueuedMessageId = editing.id

        Task {
            defer { busyQueuedMessageId = nil }
            let saved = await store.updateQueuedMessage(
                conversationId: conversationId,
                queuedMessageId: editing.id,
                text: updatedText,
                existingAttachmentIds: keptAttachmentIds,
                newAttachments: newAttachments
            )
            if saved != nil && steerAfterSave {
                await store.promoteQueuedMessage(
                    conversationId: conversationId,
                    queuedMessageId: editing.id
                )
            }
        }
    }

    private func promoteQueuedMessage(_ item: QueuedMessage) {
        guard busyQueuedMessageId == nil else { return }
        if editingQueuedMessage?.id == item.id {
            clearQueuedEditState(restoreStash: true)
        }
        busyQueuedMessageId = item.id
        Task {
            defer { busyQueuedMessageId = nil }
            await store.promoteQueuedMessage(
                conversationId: conversationId,
                queuedMessageId: item.id
            )
        }
    }

    private func removeQueuedMessage(_ item: QueuedMessage) {
        guard busyQueuedMessageId == nil else { return }
        if editingQueuedMessage?.id == item.id {
            clearQueuedEditState(restoreStash: true)
        }
        busyQueuedMessageId = item.id
        Task {
            defer { busyQueuedMessageId = nil }
            await store.cancelQueuedMessage(
                conversationId: conversationId,
                queuedMessageId: item.id
            )
        }
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy, animated: Bool = true) {
        if animated {
            withAnimation(.easeOut(duration: 0.15)) {
                proxy.scrollTo(Self.bottomAnchorId, anchor: .bottom)
            }
        } else {
            proxy.scrollTo(Self.bottomAnchorId, anchor: .bottom)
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
                PendingAttachmentItem(
                    filename: url.lastPathComponent,
                    mimeType: mimeType,
                    data: data
                )
            )
        }
    }

    private func handleAttachmentTap(_ attachment: ConversationAttachment) async {
        downloadingAttachmentId = attachment.id
        defer { downloadingAttachmentId = nil }
        do {
            let data = try await store.downloadAttachment(attachment)
            if let onOpenAttachment {
                onOpenAttachment(attachment, data)
            } else {
                exportFilename = attachment.filename
                exportDocument = ExportableAttachmentDocument(data: data)
                isShowingExporter = true
            }
        } catch {
            store.lastError = error.localizedDescription
        }
    }
}

private struct MessageBubbleView: View {
    let message: ChatMessage
    let activeTurn: ActiveTurnSummary?
    let streamingOverride: String?
    let downloadingAttachmentId: String?
    let onTapAttachment: (ConversationAttachment) -> Void

    private var displayContent: String {
        streamingOverride ?? message.content
    }

    private var canCopyContent: Bool {
        !displayContent.isEmpty && message.status != .streaming
    }

    private var isUser: Bool {
        message.role == .user
    }

    private var originBadgeLabel: (text: String, icon: String)? {
        switch message.origin {
        case .proactive:
            return ("프로액티브", "sparkles")
        case .promoted:
            return ("사이드챗 요약", "arrow.turn.up.left")
        default:
            return nil
        }
    }

    var body: some View {
        HStack {
            if isUser {
                Spacer(minLength: 48)
            }

            VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
                if let badge = originBadgeLabel {
                    HStack(spacing: 4) {
                        Image(systemName: badge.icon)
                            .font(.caption2.weight(.semibold))
                        Text(badge.text)
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(Color.secondary.opacity(0.14)))
                }

                if let tools = activeTurn?.tools, !tools.isEmpty {
                    ToolActivityStripView(tools: tools)
                }

                if !displayContent.isEmpty {
                    Group {
                        if isUser {
                            Text(displayContent)
                                .lineSpacing(3)
                                .textSelection(.enabled)
                                .foregroundStyle(Color.white)
                                .contextMenu {
                                    if canCopyContent {
                                        copyMenuItem
                                    }
                                }
                        } else {
                            SkyMarkdownView(
                                source: displayContent,
                                copyText: canCopyContent ? displayContent : nil
                            )
                            .foregroundStyle(Color.primary)
                        }
                    }
                    .padding(.horizontal, 13)
                    .padding(.vertical, 9)
                    .background(bubbleBackground)
                    .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .contextMenu {
                        if canCopyContent {
                            copyMenuItem
                        }
                    }
                } else if message.status == .streaming {
                    ProgressView()
                        .controlSize(.small)
                        .padding(.horizontal, 13)
                        .padding(.vertical, 9)
                        .background(bubbleBackground)
                }

                if !message.attachments.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(message.attachments) { attachment in
                            Button {
                                onTapAttachment(attachment)
                            } label: {
                                HStack(spacing: 4) {
                                    if downloadingAttachmentId == attachment.id {
                                        ProgressView()
                                            .controlSize(.mini)
                                    } else {
                                        Image(systemName: attachment.mimeType.hasPrefix("image/") ? "photo" : "doc")
                                            .font(.caption)
                                    }
                                    Text(attachment.filename)
                                        .font(.caption)
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Capsule().fill(Color.secondary.opacity(0.15)))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if message.status == .interrupted || message.status == .failed {
                    Text(message.status == .interrupted ? "중단됨" : "실패")
                        .font(.caption2)
                        .foregroundStyle(message.status == .failed ? .red : .secondary)
                }
            }

            if !isUser {
                Spacer(minLength: 48)
            }
        }
    }

    private var bubbleBackground: some View {
        RoundedRectangle(cornerRadius: 16, style: .continuous)
            .fill(isUser ? Color.accentColor : Color.secondary.opacity(0.14))
    }

    private var copyMenuItem: some View {
        Button {
            SkyUIFormatters.copyToClipboard(displayContent)
        } label: {
            Label("복사", systemImage: "doc.on.doc")
        }
    }
}

private struct StreamingBubbleView: View {
    let text: String
    let tools: [ActiveToolActivity]

    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 6) {
                if !tools.isEmpty {
                    ToolActivityStripView(tools: tools)
                }
                if !text.isEmpty {
                    SkyMarkdownView(source: text)
                        .padding(.horizontal, 13)
                        .padding(.vertical, 9)
                        .background(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .fill(Color.secondary.opacity(0.14))
                        )
                }
            }
            Spacer(minLength: 48)
        }
    }
}

private struct QueuedMessagesSectionView: View {
    let queuedMessages: [QueuedMessage]
    let isRunning: Bool
    let editingQueuedMessageId: String?
    let busyQueuedMessageId: String?
    let onSendNow: (QueuedMessage) -> Void
    let onEdit: (QueuedMessage) -> Void
    let onCancelEdit: () -> Void
    let onRemove: (QueuedMessage) -> Void

    @State private var showAll = false

    private static let maxVisibleRows = 3

    private var isCollapsible: Bool {
        queuedMessages.count > Self.maxVisibleRows
    }

    private var visibleMessages: [QueuedMessage] {
        if isCollapsible && !showAll {
            return Array(queuedMessages.prefix(Self.maxVisibleRows - 1))
        }
        return queuedMessages
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 10) {
            ForEach(visibleMessages) { item in
                QueuedMessageRowView(
                    item: item,
                    isRunning: isRunning,
                    isEditing: item.id == editingQueuedMessageId,
                    isBusy: busyQueuedMessageId != nil,
                    onSendNow: { onSendNow(item) },
                    onEdit: { onEdit(item) },
                    onCancelEdit: onCancelEdit,
                    onRemove: { onRemove(item) }
                )
            }

            if isCollapsible {
                Button {
                    withAnimation(.easeOut(duration: 0.16)) {
                        showAll.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(showAll ? "접기" : "대기 중인 메시지 \(queuedMessages.count)개 모두 보기")
                            .font(.caption.weight(.medium))
                        Image(systemName: showAll ? "chevron.up" : "chevron.down")
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

private struct QueuedMessageRowView: View {
    let item: QueuedMessage
    let isRunning: Bool
    let isEditing: Bool
    let isBusy: Bool
    let onSendNow: () -> Void
    let onEdit: () -> Void
    let onCancelEdit: () -> Void
    let onRemove: () -> Void

    var body: some View {
        HStack {
            Spacer(minLength: 48)

            VStack(alignment: .trailing, spacing: 4) {
                VStack(alignment: .trailing, spacing: 6) {
                    if !item.attachments.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(item.attachments) { attachment in
                                HStack(spacing: 4) {
                                    Image(systemName: attachment.mimeType.hasPrefix("image/") ? "photo" : "doc")
                                        .font(.caption2)
                                    Text(attachment.filename)
                                        .font(.caption.weight(.medium))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(isEditing ? Color.primary : Color.secondary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Capsule().fill(Color.secondary.opacity(0.14)))
                            }
                        }
                    }

                    if !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(item.text)
                            .lineSpacing(3)
                            .foregroundStyle(isEditing ? Color.primary : Color.secondary)
                            .multilineTextAlignment(.leading)
                            .textSelection(.enabled)
                    }
                }
                .padding(.horizontal, 13)
                .padding(.vertical, 9)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(
                            isEditing
                                ? Color.accentColor.opacity(0.75)
                                : Color.secondary.opacity(0.45),
                            style: StrokeStyle(lineWidth: 1, dash: [4, 3])
                        )
                )

                HStack(spacing: 6) {
                    if isEditing {
                        Text("편집 중")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Color.accentColor)

                        Button("취소", action: onCancelEdit)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .buttonStyle(.plain)
                    } else {
                        Button(action: onSendNow) {
                            HStack(spacing: 3) {
                                Image(systemName: "arrow.up")
                                    .font(.caption2.weight(.semibold))
                                Text("바로 보내기")
                                    .font(.caption.weight(.medium))
                            }
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Capsule().fill(Color.secondary.opacity(0.12)))
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusy)
                        .accessibilityLabel(isRunning ? "현재 응답에 바로 끼어들기" : "지금 바로 보내기")

                        Button(action: onEdit) {
                            Image(systemName: "pencil")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(.secondary)
                                .frame(width: 24, height: 24)
                                .background(Circle().fill(Color.secondary.opacity(0.12)))
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusy)
                        .accessibilityLabel("편집")

                        Button(action: onRemove) {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .frame(width: 24, height: 24)
                                .background(Circle().fill(Color.secondary.opacity(0.12)))
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusy)
                        .accessibilityLabel("대기열에서 제거")
                    }
                }
                .padding(.trailing, 2)
            }
        }
    }
}

private struct ToolActivityStripView: View {
    let tools: [ActiveToolActivity]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(tools) { tool in
                    HStack(spacing: 5) {
                        switch tool.status {
                        case .running:
                            ProgressView()
                                .controlSize(.mini)
                        case .completed:
                            Image(systemName: "checkmark.circle.fill")
                                .font(.caption)
                                .foregroundStyle(.green)
                        case .error:
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.caption)
                                .foregroundStyle(.red)
                        }
                        Text(tool.summary.map { "\(tool.toolName): \($0)" } ?? tool.toolName)
                            .font(.caption)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(Color.secondary.opacity(0.12)))
                }
            }
        }
    }
}
