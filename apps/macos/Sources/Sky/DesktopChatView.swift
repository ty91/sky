import AppKit
import SkyKit
import SwiftUI
import UniformTypeIdentifiers

enum DesktopChatTarget: Equatable, Sendable {
    case main
    case sideChat(String)
    case sideChatDraft(parentMessageId: String?, parentPreview: String?)
}

private struct ExportedAttachmentFile: FileDocument {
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

struct DesktopChatView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @ObservedObject var hostModel: HostServiceModel
    let target: DesktopChatTarget
    var isSplitPane: Bool = false

    @State private var draftText = ""
    @State private var pendingAttachments: [ComposerPendingAttachment] = []
    @State private var editingQueuedMessage: QueuedMessage?
    @State private var editingQueuedAttachments: [ConversationAttachment] = []
    @State private var stashedDraftText = ""
    @State private var stashedPendingAttachments: [ComposerPendingAttachment] = []
    @State private var composerFocusNonce = 0
    @State private var busyQueuedMessageId: String?
    @State private var exportDocument: ExportedAttachmentFile?
    @State private var exportFilename = "attachment"
    @State private var isShowingExporter = false
    @State private var downloadingAttachmentId: String?
    @State private var isShowingRenameAlert = false
    @State private var renameDraft = ""
    @State private var isPromotingToMain = false
    @State private var didPromoteRecently = false

    private var bottomAnchorId: String {
        isSplitPane ? "sky-desktop-chat-bottom-split" : "sky-desktop-chat-bottom-center"
    }

    private var isMainThread: Bool {
        target == .main
    }

    private var conversationId: String? {
        switch target {
        case .main:
            return store.mainConversationId ?? store.mainConversation?.id
        case .sideChat(let id):
            return id
        case .sideChatDraft:
            return nil
        }
    }

    private var draftParentMessageId: String? {
        if case .sideChatDraft(let parentMessageId, _) = target {
            return parentMessageId
        }
        return nil
    }

    private var draftParentPreview: String? {
        if case .sideChatDraft(_, let parentPreview) = target {
            let trimmed = parentPreview?.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed?.isEmpty == false ? trimmed : nil
        }
        return nil
    }

    private var conversation: ConversationSummary? {
        guard let conversationId else { return nil }
        return store.conversations.first(where: { $0.id == conversationId })
    }

    private var messages: [ChatMessage] {
        guard let conversationId else { return [] }
        return store.messagesByConversation[conversationId] ?? []
    }

    private var activeTurn: ActiveTurnSummary? {
        guard let conversationId else { return nil }
        return store.activeTurns[conversationId]
    }

    private var queuedMessages: [QueuedMessage] {
        guard let conversationId else { return [] }
        return store.queuedMessagesByConversation[conversationId] ?? []
    }

    private var streamingText: String {
        guard let conversationId else { return "" }
        return store.streamingTextByConversation[conversationId] ?? ""
    }

    private var hasMore: Bool {
        guard let conversationId else { return false }
        return store.hasMoreByConversation[conversationId] ?? false
    }

    private var activeModelSelection: String? {
        if let conversation {
            return conversation.model
        }
        return isSplitPane ? model.splitDraftModelOverride : model.draftModelOverride
    }

    private var shouldShowStandaloneStreamingBubble: Bool {
        guard let activeTurn else { return false }
        let alreadyRendered = messages.contains(where: { $0.id == activeTurn.assistantMessageId })
        return !alreadyRendered && (!streamingText.isEmpty || !activeTurn.tools.isEmpty)
    }

    private var displayTitle: String {
        if isMainThread {
            return "Sky"
        }
        if let title = conversation?.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        return "새 사이드챗"
    }

    var body: some View {
        Group {
            if isSplitPane {
                VStack(spacing: 0) {
                    splitTopBar
                    Rectangle()
                        .fill(SkyPalette.hairline)
                        .frame(height: 1)
                    conversationStreamBody
                }
                .background(SkyPalette.canvasBackground)
            } else {
                ZStack(alignment: .top) {
                    SkyPalette.canvasBackground
                        .ignoresSafeArea()

                    conversationStreamBody

                    floatingTopBar
                }
            }
        }
        .onChange(of: target) { _ in
            clearQueuedEditState(restoreStash: false)
            didPromoteRecently = false
            if case .sideChatDraft = target {
                composerFocusNonce &+= 1
            }
        }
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
        .alert("사이드챗 이름 변경", isPresented: $isShowingRenameAlert) {
            TextField("제목", text: $renameDraft)
            Button("취소", role: .cancel) {}
            Button("저장") {
                if let conversationId {
                    let draft = renameDraft
                    Task {
                        await store.renameConversation(conversationId, title: draft)
                    }
                }
            }
        }
    }

    private var floatingTopBar: some View {
        ZStack(alignment: .top) {
            LinearGradient(
                colors: [
                    SkyPalette.canvasBackground,
                    SkyPalette.canvasBackground.opacity(0.92),
                    SkyPalette.canvasBackground.opacity(0),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: 76)
            .allowsHitTesting(false)

            HStack(spacing: 10) {
                if !model.isSidebarVisible {
                    Color.clear
                        .frame(width: 68, height: 1)
                }

                SkyFloatingCircleButton(
                    systemImage: "line.3.horizontal",
                    helpText: model.isSidebarVisible ? "사이드바 숨기기" : "사이드바 보기"
                ) {
                    model.toggleSidebar()
                }

                HStack(spacing: 7) {
                    Text(displayTitle)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(SkyPalette.primaryInk)
                        .lineLimit(1)

                    if activeTurn != nil {
                        HStack(spacing: 5) {
                            ProgressView()
                                .controlSize(.mini)
                            Text("응답 중")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(SkyPalette.secondaryInk)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(SkyPalette.subtleFill))
                    }
                }

                Spacer(minLength: 8)

                if isMainThread {
                    SkyFloatingCircleButton(
                        systemImage: "rectangle.righthalf.inset.filled",
                        isActive: model.isSideChatSplitOpen,
                        helpText: "사이드챗 스플릿 (⌘J)",
                        disabled: !store.isConnected
                    ) {
                        model.toggleQuickSideChatSplit()
                    }

                    SkyFloatingCircleButton(
                        systemImage: "sidebar.right",
                        isActive: model.rightPanelMode == .inspector,
                        helpText: "인스펙터 (⌘I)",
                        disabled: !store.isConnected
                    ) {
                        model.toggleInspector()
                    }
                } else {
                    if let conversation {
                        promoteToMainButton(conversation: conversation, compact: false)
                        memoryPolicyToggleButton(conversation: conversation, compact: false)
                        sideChatOverflowMenu(conversation: conversation, floatingStyle: true)
                    }

                    SkyFloatingCircleButton(
                        systemImage: "sidebar.right",
                        isActive: model.rightPanelMode == .inspector,
                        helpText: "인스펙터 (⌘I)",
                        disabled: !store.isConnected
                    ) {
                        model.toggleInspector()
                    }
                }
            }
            .padding(.horizontal, 18)
            .padding(.top, 14)
        }
    }

    private var splitTopBar: some View {
        HStack(spacing: 6) {
            HStack(spacing: 6) {
                Text(displayTitle)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(SkyPalette.primaryInk)
                    .lineLimit(1)

                if activeTurn != nil {
                    ProgressView()
                        .controlSize(.mini)
                }
            }

            Spacer(minLength: 4)

            if let conversation {
                promoteToMainButton(conversation: conversation, compact: true)
                memoryPolicyToggleButton(conversation: conversation, compact: true)
                sideChatOverflowMenu(conversation: conversation, floatingStyle: false)
            }

            PanelHeaderIconButton(
                systemImage: "arrow.up.left.and.arrow.down.right",
                helpText: "중앙으로 확장"
            ) {
                model.expandSplitToCenter()
            }

            PanelHeaderIconButton(
                systemImage: "xmark",
                helpText: "닫기"
            ) {
                model.closeRightPanel()
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 14)
        .padding(.bottom, 10)
        .background(SkyPalette.canvasBackground)
    }

    private func promoteToMainButton(conversation: ConversationSummary, compact: Bool) -> some View {
        Button {
            guard !isPromotingToMain else { return }
            isPromotingToMain = true
            Task {
                let result = await store.promoteSideChatToMain(conversation.id)
                isPromotingToMain = false
                if result != nil {
                    didPromoteRecently = true
                    try? await Task.sleep(for: .seconds(2))
                    didPromoteRecently = false
                }
            }
        } label: {
            HStack(spacing: 5) {
                if isPromotingToMain {
                    ProgressView()
                        .controlSize(.mini)
                } else {
                    Image(systemName: didPromoteRecently ? "checkmark" : "arrow.uturn.left")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(didPromoteRecently ? SkyPalette.statusGreen : SkyPalette.primaryInk)
                }

                if !compact {
                    Text(didPromoteRecently ? "반영됨" : "메인에 요약 반영")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(didPromoteRecently ? SkyPalette.statusGreen : SkyPalette.primaryInk)
                }
            }
            .padding(.horizontal, compact ? 8 : 11)
            .frame(height: compact ? 28 : 34)
            .background(
                Capsule(style: .continuous)
                    .fill(compact ? SkyPalette.subtleFill : SkyPalette.floatingControlFill)
            )
            .overlay(
                Capsule(style: .continuous)
                    .strokeBorder(SkyPalette.cardBorder, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .disabled(!store.isConnected || isPromotingToMain)
        .help("메인에 요약 반영")
    }

    private func memoryPolicyToggleButton(conversation: ConversationSummary, compact: Bool) -> some View {
        let isIncluded = conversation.memoryPolicy == .include
        return Button {
            Task {
                await store.setConversationMemoryPolicy(
                    conversation.id,
                    policy: isIncluded ? .exclude : .include
                )
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "brain")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(isIncluded ? SkyPalette.primaryButtonForeground : SkyPalette.secondaryInk)

                if !compact {
                    Text("기억 포함")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(isIncluded ? SkyPalette.primaryButtonForeground : SkyPalette.secondaryInk)
                }
            }
            .padding(.horizontal, compact ? 8 : 11)
            .frame(height: compact ? 28 : 34)
            .background(
                Capsule(style: .continuous)
                    .fill(
                        isIncluded
                            ? SkyPalette.primaryButtonFill
                            : (compact ? SkyPalette.subtleFill : SkyPalette.floatingControlFill)
                    )
            )
            .overlay(
                Capsule(style: .continuous)
                    .strokeBorder(isIncluded ? Color.clear : SkyPalette.cardBorder, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .disabled(!store.isConnected)
        .help(isIncluded ? "기억에 포함됨 (클릭하여 제외)" : "기억에서 제외됨 (클릭하여 포함)")
    }

    private func sideChatOverflowMenu(conversation: ConversationSummary, floatingStyle: Bool) -> some View {
        let size: CGFloat = floatingStyle ? 34 : 28
        return Menu {
            Button(conversation.pinnedAt == nil ? "고정" : "고정 해제") {
                Task {
                    await store.setConversationPinned(
                        conversation.id,
                        pinned: conversation.pinnedAt == nil
                    )
                }
            }
            Button("이름 변경") {
                renameDraft = conversation.title ?? ""
                isShowingRenameAlert = true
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
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: floatingStyle ? 13.5 : 12, weight: .medium))
                .foregroundStyle(SkyPalette.primaryInk.opacity(0.85))
                .frame(width: size, height: size)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .frame(width: size, height: size)
        .background(
            Circle().fill(floatingStyle ? SkyPalette.floatingControlFill : SkyPalette.subtleFill)
        )
        .overlay(
            Circle().strokeBorder(SkyPalette.cardBorder, lineWidth: 1)
        )
    }

    private var conversationStreamBody: some View {
        ZStack(alignment: .bottom) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        Color.clear
                            .frame(height: isSplitPane ? 12 : 62)

                        if hasMore, let conversationId {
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
                                .buttonStyle(SkyPillButtonStyle())
                                .disabled(store.loadingOlder)
                                Spacer()
                            }
                            .padding(.bottom, 8)
                        }

                        ForEach(Array(messages.enumerated()), id: \.element.id) { index, message in
                            if shouldShowTimestampDivider(at: index) {
                                HStack {
                                    Spacer()
                                    Text(SkyFormatters.chatTimestampDivider(fromMillis: message.createdAt))
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundStyle(SkyPalette.tertiaryInk)
                                    Spacer()
                                }
                                .padding(.top, index == 0 ? 4 : 14)
                                .padding(.bottom, 6)
                            }

                            DesktopMessageBubble(
                                message: message,
                                activeTurn: activeTurn?.assistantMessageId == message.id ? activeTurn : nil,
                                streamingOverride: activeTurn?.assistantMessageId == message.id && message.status == .streaming
                                    ? streamingText
                                    : nil,
                                downloadingAttachmentId: downloadingAttachmentId,
                                isCompact: isSplitPane,
                                onTapAttachment: { attachment in
                                    Task {
                                        await handleAttachmentTap(attachment)
                                    }
                                },
                                onContinueInSideChat: isMainThread
                                    ? {
                                        let preview = String(message.content.prefix(160))
                                        model.openSideChatDraftInSplit(
                                            parentMessageId: message.id,
                                            parentPreview: preview
                                        )
                                    }
                                    : nil
                            )
                            .id(message.id)
                        }

                        if shouldShowStandaloneStreamingBubble, let activeTurn {
                            DesktopStreamingBubble(
                                text: streamingText,
                                tools: activeTurn.tools,
                                isCompact: isSplitPane
                            )
                            .id("streaming-\(activeTurn.turnId)")
                        }

                        if !queuedMessages.isEmpty {
                            DesktopQueuedMessagesView(
                                queuedMessages: queuedMessages,
                                isRunning: activeTurn != nil,
                                editingQueuedMessageId: editingQueuedMessage?.id,
                                busyQueuedMessageId: busyQueuedMessageId,
                                isCompact: isSplitPane,
                                onSendNow: promoteQueuedMessage,
                                onEdit: beginEditingQueuedMessage,
                                onCancelEdit: cancelEditingQueuedMessage,
                                onRemove: removeQueuedMessage
                            )
                            .padding(.top, 4)
                        }

                        Color.clear
                            .frame(height: isSplitPane ? 132 : 156)
                            .id(bottomAnchorId)
                    }
                    .frame(maxWidth: isSplitPane ? .infinity : 740)
                    .padding(.horizontal, isSplitPane ? 16 : 28)
                    .frame(maxWidth: .infinity)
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
                    scrollToBottom(proxy, animated: false)
                }
                .onAppear {
                    scrollToBottom(proxy, animated: false)
                }
            }

            VStack(spacing: 0) {
                LinearGradient(
                    colors: [
                        SkyPalette.canvasBackground.opacity(0),
                        SkyPalette.canvasBackground.opacity(0.95),
                        SkyPalette.canvasBackground,
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 24)
                .allowsHitTesting(false)

                VStack(spacing: 8) {
                    if let preview = draftParentPreview {
                        DraftQuoteStrip(preview: preview) {
                            model.clearDraftParentContext(inSplitPane: isSplitPane)
                        }
                    }

                    DesktopComposerView(
                        model: model,
                        store: store,
                        hostModel: hostModel,
                        draftText: $draftText,
                        pendingAttachments: $pendingAttachments,
                        editingAttachments: editingQueuedAttachments,
                        isEditingQueuedMessage: editingQueuedMessage != nil,
                        isCompact: isSplitPane,
                        focusNonce: composerFocusNonce,
                        activeModel: activeModelSelection,
                        isRunning: activeTurn != nil,
                        isDisabled: !store.isConnected || (isMainThread && conversationId == nil),
                        onSelectModel: handleSelectModel,
                        onSend: sendCurrentDraft,
                        onSaveQueuedEdit: saveEditingQueuedMessage,
                        onCancelQueuedEdit: cancelEditingQueuedMessage,
                        onRemoveEditingAttachment: { attachmentId in
                            editingQueuedAttachments.removeAll(where: { $0.id == attachmentId })
                        },
                        onAbort: abortCurrentTurn
                    )
                }
                .frame(maxWidth: isSplitPane ? .infinity : 740)
                .padding(.horizontal, isSplitPane ? 14 : 28)
                .padding(.bottom, 14)
                .frame(maxWidth: .infinity)
                .background(SkyPalette.canvasBackground)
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

    private func handleSelectModel(_ chosen: String?) {
        if let conversationId {
            Task {
                await store.setConversationModel(conversationId, model: chosen)
            }
        } else if isSplitPane {
            model.splitDraftModelOverride = chosen
        } else {
            model.draftModelOverride = chosen
        }
    }

    private func sendCurrentDraft(mode: MessageDispatchMode) {
        let trimmed = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !pendingAttachments.isEmpty else { return }
        let text = draftText
        let attachments = pendingAttachments.map { ($0.filename, $0.mimeType, $0.data) }
        draftText = ""
        pendingAttachments = []

        if let conversationId {
            Task {
                await store.sendMessage(
                    conversationId: conversationId,
                    text: text,
                    attachments: attachments,
                    mode: mode
                )
            }
        } else {
            let modelOverride = activeModelSelection
            let parentId = draftParentMessageId
            Task {
                await model.sendFromSideChatDraft(
                    inSplitPane: isSplitPane,
                    parentMessageId: parentId,
                    text: text,
                    attachments: attachments,
                    model: modelOverride
                )
            }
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
        composerFocusNonce &+= 1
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
        guard let conversationId, let editing = editingQueuedMessage else { return }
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
        guard let conversationId, busyQueuedMessageId == nil else { return }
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
        guard let conversationId, busyQueuedMessageId == nil else { return }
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

    private func abortCurrentTurn() {
        guard let conversationId else { return }
        Task {
            await store.abortTurn(conversationId: conversationId)
        }
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy, animated: Bool = true) {
        if animated {
            withAnimation(.easeOut(duration: 0.16)) {
                proxy.scrollTo(bottomAnchorId, anchor: .bottom)
            }
        } else {
            proxy.scrollTo(bottomAnchorId, anchor: .bottom)
        }
    }

    private func handleAttachmentTap(_ attachment: ConversationAttachment) async {
        downloadingAttachmentId = attachment.id
        defer { downloadingAttachmentId = nil }
        do {
            let data = try await store.downloadAttachment(attachment)
            exportFilename = attachment.filename
            exportDocument = ExportedAttachmentFile(data: data)
            isShowingExporter = true
        } catch {
            store.lastError = error.localizedDescription
        }
    }
}

private struct DraftQuoteStrip: View {
    let preview: String
    let onClear: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            RoundedRectangle(cornerRadius: 2, style: .continuous)
                .fill(SkyPalette.primaryInk.opacity(0.45))
                .frame(width: 3, height: 28)

            Text(preview)
                .font(.system(size: 12))
                .foregroundStyle(SkyPalette.secondaryInk)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)

            Button(action: onClear) {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(SkyPalette.tertiaryInk)
                    .frame(width: 22, height: 22)
                    .background(Circle().fill(SkyPalette.subtleFill))
            }
            .buttonStyle(.plain)
            .help("인용 제거")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(SkyPalette.subtleFill)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(SkyPalette.cardBorder, lineWidth: 1)
        )
    }
}

private struct PanelHeaderIconButton: View {
    let systemImage: String
    let helpText: String
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(isHovering ? SkyPalette.primaryInk : SkyPalette.secondaryInk)
                .frame(width: 28, height: 28)
                .background(
                    Circle().fill(isHovering ? SkyPalette.sidebarSelection : SkyPalette.subtleFill)
                )
        }
        .buttonStyle(.plain)
        .help(helpText)
        .onHover { isHovering = $0 }
    }
}

private struct DesktopMessageBubble: View {
    let message: ChatMessage
    let activeTurn: ActiveTurnSummary?
    let streamingOverride: String?
    let downloadingAttachmentId: String?
    let isCompact: Bool
    let onTapAttachment: (ConversationAttachment) -> Void
    let onContinueInSideChat: (() -> Void)?

    @State private var isHovering = false
    @State private var copied = false

    private var displayContent: String {
        streamingOverride ?? message.content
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

    private var spacerMinLength: CGFloat {
        isCompact ? 30 : 72
    }

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            if isUser {
                Spacer(minLength: spacerMinLength)
                if isHovering && !displayContent.isEmpty {
                    hoverActionButtons
                }
            }

            VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
                if let badge = originBadgeLabel {
                    HStack(spacing: 4) {
                        Image(systemName: badge.icon)
                            .font(.system(size: 9.5, weight: .semibold))
                        Text(badge.text)
                            .font(.system(size: 10.5, weight: .semibold))
                    }
                    .foregroundStyle(SkyPalette.secondaryInk)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(SkyPalette.subtleFill))
                }

                if let tools = activeTurn?.tools, !tools.isEmpty {
                    DesktopToolActivityStrip(tools: tools)
                }

                if !displayContent.isEmpty {
                    Group {
                        if isUser {
                            Text(displayContent)
                                .font(.system(size: 14))
                                .lineSpacing(4)
                                .foregroundStyle(SkyPalette.userBubbleForeground)
                                .textSelection(.enabled)
                        } else {
                            SkyMarkdownContentView(source: displayContent)
                        }
                    }
                    .padding(.horizontal, 15)
                    .padding(.vertical, 11)
                    .background(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .fill(isUser ? SkyPalette.userBubble : SkyPalette.assistantBubble)
                    )
                } else if message.status == .streaming {
                    ProgressView()
                        .controlSize(.small)
                        .padding(.horizontal, 15)
                        .padding(.vertical, 12)
                        .background(
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .fill(SkyPalette.assistantBubble)
                        )
                }

                if !message.attachments.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(message.attachments) { attachment in
                            Button {
                                onTapAttachment(attachment)
                            } label: {
                                HStack(spacing: 5) {
                                    if downloadingAttachmentId == attachment.id {
                                        ProgressView()
                                            .controlSize(.mini)
                                    } else {
                                        Image(systemName: attachment.mimeType.hasPrefix("image/") ? "photo" : "doc")
                                            .font(.system(size: 11))
                                    }
                                    Text(attachment.filename)
                                        .font(.system(size: 11.5, weight: .medium))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(SkyPalette.primaryInk)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(Capsule().fill(SkyPalette.subtleFill))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if message.status == .interrupted || message.status == .failed {
                    Text(message.status == .interrupted ? "중단됨" : "실패")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(message.status == .failed ? SkyPalette.statusRed : SkyPalette.secondaryInk)
                }
            }

            if !isUser {
                if isHovering && !displayContent.isEmpty && message.status != .streaming {
                    hoverActionButtons
                }
                Spacer(minLength: spacerMinLength)
            }
        }
        .onHover { isHovering = $0 }
    }

    private var hoverActionButtons: some View {
        HStack(spacing: 4) {
            if let onContinueInSideChat {
                Button(action: onContinueInSideChat) {
                    Image(systemName: "arrow.branch")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .frame(width: 26, height: 26)
                        .background(Circle().fill(SkyPalette.subtleFill))
                }
                .buttonStyle(.plain)
                .help("사이드챗에서 이어묻기")
            }

            Button {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(displayContent, forType: .string)
                copied = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                    copied = false
                }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(copied ? SkyPalette.statusGreen : SkyPalette.secondaryInk)
                    .frame(width: 26, height: 26)
                    .background(Circle().fill(SkyPalette.subtleFill))
            }
            .buttonStyle(.plain)
            .help("복사")
        }
    }
}

private struct DesktopStreamingBubble: View {
    let text: String
    let tools: [ActiveToolActivity]
    let isCompact: Bool

    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 6) {
                if !tools.isEmpty {
                    DesktopToolActivityStrip(tools: tools)
                }
                if !text.isEmpty {
                    SkyMarkdownContentView(source: text)
                        .padding(.horizontal, 15)
                        .padding(.vertical, 11)
                        .background(
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .fill(SkyPalette.assistantBubble)
                        )
                }
            }
            Spacer(minLength: isCompact ? 30 : 72)
        }
    }
}

private struct DesktopToolActivityStrip: View {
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
                                .font(.system(size: 11))
                                .foregroundStyle(SkyPalette.statusGreen)
                        case .error:
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(SkyPalette.statusRed)
                        }
                        Text(tool.summary.map { "\(tool.toolName): \($0)" } ?? tool.toolName)
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(SkyPalette.secondaryInk)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4.5)
                    .background(Capsule().fill(SkyPalette.subtleFill))
                }
            }
        }
    }
}

private struct DesktopQueuedMessagesView: View {
    let queuedMessages: [QueuedMessage]
    let isRunning: Bool
    let editingQueuedMessageId: String?
    let busyQueuedMessageId: String?
    let isCompact: Bool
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
                DesktopQueuedMessageRow(
                    item: item,
                    isRunning: isRunning,
                    isEditing: item.id == editingQueuedMessageId,
                    isBusy: busyQueuedMessageId != nil,
                    isCompact: isCompact,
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
                            .font(.system(size: 11.5, weight: .medium))
                        Image(systemName: showAll ? "chevron.up" : "chevron.down")
                            .font(.system(size: 10, weight: .semibold))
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

private struct DesktopQueuedMessageRow: View {
    let item: QueuedMessage
    let isRunning: Bool
    let isEditing: Bool
    let isBusy: Bool
    let isCompact: Bool
    let onSendNow: () -> Void
    let onEdit: () -> Void
    let onCancelEdit: () -> Void
    let onRemove: () -> Void

    @State private var hoveredControl: String?

    var body: some View {
        HStack {
            Spacer(minLength: isCompact ? 30 : 72)

            VStack(alignment: .trailing, spacing: 4) {
                VStack(alignment: .trailing, spacing: 6) {
                    if !item.attachments.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(item.attachments) { attachment in
                                HStack(spacing: 4) {
                                    Image(systemName: attachment.mimeType.hasPrefix("image/") ? "photo" : "doc")
                                        .font(.system(size: 10.5))
                                    Text(attachment.filename)
                                        .font(.system(size: 11.5, weight: .medium))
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
                            .font(.system(size: 14))
                            .lineSpacing(4)
                            .foregroundStyle(isEditing ? SkyPalette.primaryInk : SkyPalette.secondaryInk)
                            .multilineTextAlignment(.leading)
                            .textSelection(.enabled)
                    }
                }
                .padding(.horizontal, 15)
                .padding(.vertical, 10)
                .overlay(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .strokeBorder(
                            isEditing
                                ? SkyPalette.primaryInk.opacity(0.55)
                                : SkyPalette.tertiaryInk.opacity(0.55),
                            style: StrokeStyle(lineWidth: 1, dash: [4, 3])
                        )
                )

                HStack(spacing: 4) {
                    if isEditing {
                        Text("편집 중")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(SkyPalette.primaryInk)
                            .padding(.horizontal, 4)

                        Button("취소", action: onCancelEdit)
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(SkyPalette.secondaryInk)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(hoveredControl == "cancel" ? SkyPalette.subtleFill : .clear)
                            )
                            .buttonStyle(.plain)
                            .onHover { hoveredControl = $0 ? "cancel" : nil }
                    } else {
                        Button(action: onSendNow) {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.up")
                                    .font(.system(size: 10, weight: .semibold))
                                Text("바로 보내기")
                                    .font(.system(size: 11.5, weight: .medium))
                            }
                            .foregroundStyle(
                                hoveredControl == "steer" ? SkyPalette.primaryInk : SkyPalette.secondaryInk
                            )
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(hoveredControl == "steer" ? SkyPalette.subtleFill : .clear)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusy)
                        .help(isRunning ? "현재 응답에 바로 끼어들기" : "지금 바로 보내기")
                        .onHover { hoveredControl = $0 ? "steer" : nil }

                        Button(action: onEdit) {
                            Image(systemName: "pencil")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(
                                    hoveredControl == "edit" ? SkyPalette.primaryInk : SkyPalette.secondaryInk
                                )
                                .frame(width: 24, height: 24)
                                .background(
                                    Circle()
                                        .fill(hoveredControl == "edit" ? SkyPalette.subtleFill : .clear)
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusy)
                        .help("편집")
                        .onHover { hoveredControl = $0 ? "edit" : nil }

                        Button(action: onRemove) {
                            Image(systemName: "xmark")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(
                                    hoveredControl == "remove" ? SkyPalette.primaryInk : SkyPalette.secondaryInk
                                )
                                .frame(width: 24, height: 24)
                                .background(
                                    Circle()
                                        .fill(hoveredControl == "remove" ? SkyPalette.subtleFill : .clear)
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusy)
                        .help("대기열에서 제거")
                        .onHover { hoveredControl = $0 ? "remove" : nil }
                    }
                }
                .padding(.trailing, 4)
            }
        }
    }
}
