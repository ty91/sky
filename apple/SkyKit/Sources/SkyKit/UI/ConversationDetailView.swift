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
    @State private var isShowingFileImporter = false
    @State private var isShowingCustomModelAlert = false
    @State private var customModelDraft = ""
    @State private var exportDocument: ExportableAttachmentDocument?
    @State private var exportFilename: String = "attachment"
    @State private var isShowingExporter = false
    @State private var downloadingAttachmentId: String?

    private static let bottomAnchorId = "sky-conversation-bottom-anchor"

    public init(
        store: SkyAppStore,
        conversationId: String,
        availableModels: [String] = [
            "anthropic/claude-sonnet-4-5",
            "anthropic/claude-opus-4-1",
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

    public var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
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

                        ForEach(messages) { message in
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
                .onAppear {
                    scrollToBottom(proxy)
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

    private var displayTitle: String {
        if let title = conversation?.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        return "새 대화"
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
            Label(conversation?.model ?? "기본 모델", systemImage: "cpu")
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
            if !pendingAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(pendingAttachments) { item in
                            HStack(spacing: 4) {
                                Image(systemName: "paperclip")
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

                TextField("메시지", text: $draftText, axis: .vertical)
                    .lineLimit(1...6)
                    .textFieldStyle(.roundedBorder)

                if activeTurn != nil {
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
                } else {
                    Button {
                        sendCurrentDraft()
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

    private var canSend: Bool {
        !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pendingAttachments.isEmpty
    }

    private func sendCurrentDraft() {
        guard canSend else { return }
        let text = draftText
        let attachments = pendingAttachments.map { ($0.filename, $0.mimeType, $0.data) }
        draftText = ""
        pendingAttachments = []
        Task {
            await store.sendMessage(
                conversationId: conversationId,
                text: text,
                attachments: attachments
            )
        }
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy) {
        withAnimation(.easeOut(duration: 0.15)) {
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

    private var isUser: Bool {
        message.role == .user
    }

    var body: some View {
        HStack {
            if isUser {
                Spacer(minLength: 48)
            }

            VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
                if let tools = activeTurn?.tools, !tools.isEmpty {
                    ToolActivityStripView(tools: tools)
                }

                if !displayContent.isEmpty {
                    renderedMarkdown(displayContent)
                        .textSelection(.enabled)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(bubbleBackground)
                        .foregroundStyle(isUser ? Color.white : Color.primary)
                } else if message.status == .streaming {
                    ProgressView()
                        .controlSize(.small)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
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
                                        Image(systemName: "doc")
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
        RoundedRectangle(cornerRadius: 12, style: .continuous)
            .fill(isUser ? Color.accentColor : Color.secondary.opacity(0.14))
    }

    private func renderedMarkdown(_ source: String) -> Text {
        if let attributed = try? AttributedString(
            markdown: source,
            options: AttributedString.MarkdownParsingOptions(
                interpretedSyntax: .inlineOnlyPreservingWhitespace
            )
        ) {
            return Text(attributed)
        }
        return Text(source)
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
                    Text(text)
                        .textSelection(.enabled)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(Color.secondary.opacity(0.14))
                        )
                }
            }
            Spacer(minLength: 48)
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
