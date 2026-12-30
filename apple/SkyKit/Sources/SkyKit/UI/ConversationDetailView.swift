import SwiftUI
import UniformTypeIdentifiers
#if os(iOS)
import UIKit
#endif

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
    @State private var pendingAttachments: [SkyPendingAttachment] = []
    @State private var editingQueuedMessage: QueuedMessage?
    @State private var editingQueuedAttachments: [ConversationAttachment] = []
    @State private var stashedDraftText: String = ""
    @State private var stashedPendingAttachments: [SkyPendingAttachment] = []
    @State private var busyQueuedMessageId: String?
    @State private var exportDocument: ExportableAttachmentDocument?
    @State private var exportFilename: String = "attachment"
    @State private var isShowingExporter = false
    @State private var downloadingAttachmentId: String?
    @FocusState private var isComposerFocused: Bool
    #if os(iOS)
    @StateObject private var keyboardScrollTracker = SkyKeyboardScrollTracker()
    #endif

    private static let bottomAnchorId = "sky-conversation-bottom-anchor"

    public init(
        store: SkyAppStore,
        conversationId: String,
        availableModels: [String] = [],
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

    private var defaultModel: String? {
        if let configured = store.daemonStatus?.agent.model, !configured.isEmpty {
            return configured
        }
        if let configured = store.configuration?.settings.model, !configured.isEmpty {
            return configured
        }
        return nil
    }

    private var activeBackend: AgentBackend? {
        store.daemonStatus?.agent.backend ?? store.configuration?.settings.agentBackend
    }

    private var liveModelCatalog: [ModelCatalogEntry] {
        guard let activeBackend else { return [] }
        return store.models(for: activeBackend)
    }

    private var resolvedAvailableModels: [String] {
        if !liveModelCatalog.isEmpty {
            return liveModelCatalog.map(\.id)
        }
        if !availableModels.isEmpty {
            return availableModels
        }
        return (activeBackend ?? .pi).defaultModelIds
    }

    public var body: some View {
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
                                        .font(.footnote.weight(.medium))
                                        .foregroundStyle(SkyPalette.primaryInk)
                                }
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(Capsule(style: .continuous).fill(SkyPalette.subtleFill))
                            .overlay(Capsule(style: .continuous).strokeBorder(SkyPalette.cardBorder, lineWidth: 1))
                            .buttonStyle(.plain)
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
                                    .foregroundStyle(SkyPalette.tertiaryInk)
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
                .padding(.top, 12)
                .padding(.bottom, 16)
                #if os(iOS)
                .background(
                    SkyScrollViewAnchorView(
                        onResolve: { scrollView in
                            keyboardScrollTracker.attach(to: scrollView)
                        },
                        onLayoutChange: {
                            keyboardScrollTracker.syncWithScrollView()
                        }
                    )
                )
                #endif
            }
            .background(SkyPalette.canvasBackground.ignoresSafeArea())
            #if os(iOS)
            .scrollDismissesKeyboard(.interactively)
            .modifier(SkyKeyboardScrollViewportModifier(tracker: keyboardScrollTracker))
            #endif
            .safeAreaInset(edge: .bottom, spacing: 0) {
                composerDock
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
        .tracksConversationVisibility(store: store, conversationId: conversationId)
        .navigationTitle(displayTitle)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .onChange(of: queuedMessages) { updated in
            if let editing = editingQueuedMessage, !updated.contains(where: { $0.id == editing.id }) {
                clearQueuedEditState(restoreStash: true)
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

    private var composerDock: some View {
        SkyComposerView(
            draftText: $draftText,
            pendingAttachments: $pendingAttachments,
            editingAttachments: editingQueuedAttachments,
            isEditingQueuedMessage: isEditingQueuedMessage,
            isRunning: activeTurn != nil,
            isDisabled: !store.isConnected,
            activeModel: conversation?.model,
            defaultModel: defaultModel,
            availableModels: resolvedAvailableModels,
            modelCatalog: liveModelCatalog,
            isFocused: $isComposerFocused,
            onSelectModel: { model in
                Task {
                    await store.setConversationModel(conversationId, model: model)
                }
            },
            onSend: { mode in
                sendCurrentDraft(mode: mode)
            },
            onSaveQueuedEdit: { steerAfterSave in
                saveEditingQueuedMessage(steerAfterSave: steerAfterSave)
            },
            onCancelQueuedEdit: {
                cancelEditingQueuedMessage()
            },
            onRemoveEditingAttachment: { attachmentId in
                editingQueuedAttachments.removeAll(where: { $0.id == attachmentId })
            },
            onAbort: {
                Task {
                    await store.abortTurn(conversationId: conversationId)
                }
            }
        )
        .padding(.horizontal, 14)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .background {
            SkyComposerDockBackdrop()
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
                    .foregroundStyle(SkyPalette.secondaryInk)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(SkyPalette.subtleFill))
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
                                .foregroundStyle(SkyPalette.userBubbleForeground)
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
                            .foregroundStyle(SkyPalette.primaryInk)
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
                                .foregroundStyle(SkyPalette.primaryInk)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Capsule().fill(SkyPalette.subtleFill))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if message.status == .interrupted || message.status == .failed {
                    Text(message.status == .interrupted ? "중단됨" : "실패")
                        .font(.caption2)
                        .foregroundStyle(message.status == .failed ? SkyPalette.statusRed : SkyPalette.secondaryInk)
                }
            }

            if !isUser {
                Spacer(minLength: 48)
            }
        }
    }

    private var bubbleBackground: some View {
        RoundedRectangle(cornerRadius: 16, style: .continuous)
            .fill(isUser ? SkyPalette.userBubble : SkyPalette.assistantBubble)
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
                        .foregroundStyle(SkyPalette.primaryInk)
                        .padding(.horizontal, 13)
                        .padding(.vertical, 9)
                        .background(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .fill(SkyPalette.assistantBubble)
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
                    .foregroundStyle(SkyPalette.secondaryInk)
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
                                .foregroundStyle(isEditing ? SkyPalette.primaryInk : SkyPalette.secondaryInk)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Capsule().fill(SkyPalette.subtleFill))
                            }
                        }
                    }

                    if !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(item.text)
                            .lineSpacing(3)
                            .foregroundStyle(isEditing ? SkyPalette.primaryInk : SkyPalette.secondaryInk)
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
                                ? SkyPalette.primaryInk.opacity(0.55)
                                : SkyPalette.tertiaryInk.opacity(0.55),
                            style: StrokeStyle(lineWidth: 1, dash: [4, 3])
                        )
                )

                HStack(spacing: 6) {
                    if isEditing {
                        Text("편집 중")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(SkyPalette.primaryInk)

                        Button("취소", action: onCancelEdit)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(SkyPalette.secondaryInk)
                            .buttonStyle(.plain)
                    } else {
                        Button(action: onSendNow) {
                            HStack(spacing: 3) {
                                Image(systemName: "arrow.up")
                                    .font(.caption2.weight(.semibold))
                                Text("바로 보내기")
                                    .font(.caption.weight(.medium))
                            }
                            .foregroundStyle(SkyPalette.secondaryInk)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Capsule().fill(SkyPalette.subtleFill))
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusy)
                        .accessibilityLabel(isRunning ? "현재 응답에 바로 끼어들기" : "지금 바로 보내기")

                        Button(action: onEdit) {
                            Image(systemName: "pencil")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(SkyPalette.secondaryInk)
                                .frame(width: 24, height: 24)
                                .background(Circle().fill(SkyPalette.subtleFill))
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusy)
                        .accessibilityLabel("편집")

                        Button(action: onRemove) {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(SkyPalette.secondaryInk)
                                .frame(width: 24, height: 24)
                                .background(Circle().fill(SkyPalette.subtleFill))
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
                                .foregroundStyle(SkyPalette.statusGreen)
                        case .error:
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.caption)
                                .foregroundStyle(SkyPalette.statusRed)
                        }
                        Text(tool.summary.map { "\(tool.toolName): \($0)" } ?? tool.toolName)
                            .font(.caption)
                            .foregroundStyle(SkyPalette.secondaryInk)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(SkyPalette.subtleFill))
                }
            }
        }
    }
}

enum SkyKeyboardScrollMath {
    static func targetOffsetY(
        currentY: CGFloat,
        previousBottomEdge: CGFloat,
        newBottomEdge: CGFloat,
        topInset: CGFloat,
        contentHeight: CGFloat
    ) -> CGFloat? {
        let delta = previousBottomEdge - newBottomEdge
        guard delta > 0.5 else {
            return nil
        }

        let minY = -topInset
        let maxY = max(minY, contentHeight - newBottomEdge)
        let targetY = min(maxY, max(minY, currentY + delta))

        guard abs(targetY - currentY) > 0.5 else {
            return nil
        }

        return targetY
    }
}

#if os(iOS)
private struct SkyScrollViewportMetrics: Equatable, Sendable {
    let width: CGFloat
    let boundsHeight: CGFloat
    let containerHeight: CGFloat
    let topInset: CGFloat
    let bottomInset: CGFloat
}

@MainActor
private final class SkyKeyboardScrollTracker: ObservableObject {
    private weak var scrollView: UIScrollView?
    private var lastWidth: CGFloat?
    private var lastBottomVisibleEdge: CGFloat?
    private var lastKeyboardDuration: TimeInterval = 0.25
    private var lastKeyboardCurveOptions: UIView.AnimationOptions = UIView.AnimationOptions(rawValue: 7 << 16)
    private var lastKeyboardEventTime: CFTimeInterval = 0
    nonisolated(unsafe) private var keyboardObserver: NSObjectProtocol?

    init() {
        keyboardObserver = NotificationCenter.default.addObserver(
            forName: UIResponder.keyboardWillChangeFrameNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let duration = (notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? TimeInterval) ?? 0.25
            let curve = (notification.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt) ?? 7
            MainActor.assumeIsolated {
                guard let self else { return }
                self.lastKeyboardDuration = duration
                self.lastKeyboardCurveOptions = UIView.AnimationOptions(rawValue: curve << 16)
                self.lastKeyboardEventTime = CACurrentMediaTime()
                self.syncWithScrollView()
                DispatchQueue.main.async { [weak self] in
                    self?.syncWithScrollView()
                }
            }
        }
    }

    deinit {
        if let keyboardObserver {
            NotificationCenter.default.removeObserver(keyboardObserver)
        }
    }

    func attach(to scrollView: UIScrollView) {
        if self.scrollView !== scrollView {
            self.scrollView = scrollView
            self.lastWidth = nil
            self.lastBottomVisibleEdge = nil
        }
        syncWithScrollView()
    }

    func syncWithScrollView() {
        guard let scrollView, scrollView.bounds.height > 0, scrollView.bounds.width > 0 else {
            return
        }

        let width = scrollView.bounds.width
        let bottomVisibleEdge = scrollView.bounds.height - scrollView.adjustedContentInset.bottom

        guard let previousWidth = lastWidth, let previousBottomEdge = lastBottomVisibleEdge else {
            lastWidth = width
            lastBottomVisibleEdge = bottomVisibleEdge
            return
        }

        if abs(width - previousWidth) > 0.5 {
            lastWidth = width
            lastBottomVisibleEdge = bottomVisibleEdge
            return
        }

        let delta = previousBottomEdge - bottomVisibleEdge
        guard abs(delta) > 0.5 else {
            return
        }

        lastBottomVisibleEdge = bottomVisibleEdge

        guard !scrollView.isDragging, !scrollView.isTracking else {
            return
        }

        guard let targetY = SkyKeyboardScrollMath.targetOffsetY(
            currentY: scrollView.contentOffset.y,
            previousBottomEdge: previousBottomEdge,
            newBottomEdge: bottomVisibleEdge,
            topInset: scrollView.adjustedContentInset.top,
            contentHeight: scrollView.contentSize.height
        ) else {
            return
        }

        let targetOffset = CGPoint(x: scrollView.contentOffset.x, y: targetY)

        if UIView.inheritedAnimationDuration > 0 {
            scrollView.contentOffset = targetOffset
            return
        }

        let elapsedSinceKeyboard = CACurrentMediaTime() - lastKeyboardEventTime
        if elapsedSinceKeyboard < 0.35 && lastKeyboardDuration > 0 {
            UIView.animate(
                withDuration: lastKeyboardDuration,
                delay: 0,
                options: [lastKeyboardCurveOptions, .beginFromCurrentState, .allowUserInteraction]
            ) {
                scrollView.contentOffset = targetOffset
            }
        } else {
            UIView.animate(
                withDuration: 0.18,
                delay: 0,
                options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction]
            ) {
                scrollView.contentOffset = targetOffset
            }
        }
    }
}

private struct SkyKeyboardScrollViewportModifier: ViewModifier {
    @ObservedObject var tracker: SkyKeyboardScrollTracker

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .onScrollGeometryChange(for: SkyScrollViewportMetrics.self) { geometry in
                    SkyScrollViewportMetrics(
                        width: geometry.bounds.width,
                        boundsHeight: geometry.bounds.height,
                        containerHeight: geometry.containerSize.height,
                        topInset: geometry.contentInsets.top,
                        bottomInset: geometry.contentInsets.bottom
                    )
                } action: { _, _ in
                    tracker.syncWithScrollView()
                }
        } else {
            content
                .background(
                    GeometryReader { proxy in
                        Color.clear
                            .onChange(of: proxy.size) { _ in
                                tracker.syncWithScrollView()
                            }
                            .onChange(of: proxy.safeAreaInsets) { _ in
                                tracker.syncWithScrollView()
                            }
                    }
                )
        }
    }
}

private struct SkyScrollViewAnchorView: UIViewRepresentable {
    let onResolve: (UIScrollView) -> Void
    let onLayoutChange: () -> Void

    func makeUIView(context: Context) -> ScrollViewFinderUIView {
        let view = ScrollViewFinderUIView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        view.onResolve = onResolve
        view.onLayoutChange = onLayoutChange
        return view
    }

    func updateUIView(_ uiView: ScrollViewFinderUIView, context: Context) {
        uiView.onResolve = onResolve
        uiView.onLayoutChange = onLayoutChange
        uiView.resolveScrollViewIfNeeded()
    }
}

private final class ScrollViewFinderUIView: UIView {
    var onResolve: ((UIScrollView) -> Void)?
    var onLayoutChange: (() -> Void)?
    private weak var resolvedScrollView: UIScrollView?

    override func didMoveToSuperview() {
        super.didMoveToSuperview()
        resolveScrollViewIfNeeded()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        resolveScrollViewIfNeeded()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        resolveScrollViewIfNeeded()
        onLayoutChange?()
    }

    override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        resolveScrollViewIfNeeded()
        onLayoutChange?()
    }

    func resolveScrollViewIfNeeded() {
        if let resolvedScrollView {
            onResolve?(resolvedScrollView)
            return
        }
        var current = superview
        while let candidate = current {
            if let scrollView = candidate as? UIScrollView {
                resolvedScrollView = scrollView
                onResolve?(scrollView)
                return
            }
            current = candidate.superview
        }
    }
}
#endif
