import AppKit
import SkyKit
import SwiftUI
import UniformTypeIdentifiers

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

    @State private var draftText = ""
    @State private var pendingAttachments: [ComposerPendingAttachment] = []
    @State private var exportDocument: ExportedAttachmentFile?
    @State private var exportFilename = "attachment"
    @State private var isShowingExporter = false
    @State private var downloadingAttachmentId: String?
    @State private var isShowingRenameAlert = false
    @State private var renameDraft = ""
    @State private var isShowingHostPopover = false

    private static let bottomAnchorId = "sky-desktop-chat-bottom"

    private var conversationId: String? {
        store.selectedConversationId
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

    private var streamingText: String {
        guard let conversationId else { return "" }
        return store.streamingTextByConversation[conversationId] ?? ""
    }

    private var hasMore: Bool {
        guard let conversationId else { return false }
        return store.hasMoreByConversation[conversationId] ?? false
    }

    private var isCenteredLanding: Bool {
        if conversationId == nil {
            return true
        }
        return messages.isEmpty && activeTurn == nil && !hasMore
    }

    private var activeModelSelection: String? {
        if let conversation {
            return conversation.model
        }
        return model.draftModelOverride
    }

    private var shouldShowStandaloneStreamingBubble: Bool {
        guard let activeTurn else { return false }
        let alreadyRendered = messages.contains(where: { $0.id == activeTurn.assistantMessageId })
        return !alreadyRendered && (!streamingText.isEmpty || !activeTurn.tools.isEmpty)
    }

    private var displayTitle: String {
        if let title = conversation?.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        return "새 대화"
    }

    var body: some View {
        ZStack(alignment: .top) {
            SkyPalette.canvasBackground
                .ignoresSafeArea()

            if isCenteredLanding {
                centeredLandingBody
            } else {
                conversationStreamBody
            }

            floatingTopBar
        }
        .fileExporter(
            isPresented: $isShowingExporter,
            document: exportDocument,
            contentType: .data,
            defaultFilename: exportFilename
        ) { _ in
            exportDocument = nil
        }
        .alert("대화 이름 변경", isPresented: $isShowingRenameAlert) {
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

                if conversation != nil {
                    HStack(spacing: 7) {
                        Text(displayTitle)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(SkyPalette.primaryInk)
                            .lineLimit(1)

                        if let source = conversation?.source, source != .app {
                            Text(source == .slackDM ? "Slack DM" : "예약")
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(SkyPalette.secondaryInk)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(SkyPalette.subtleFill))
                        }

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
                }

                Spacer()

                if !isCenteredLanding {
                    SkyFloatingCircleButton(
                        systemImage: "square.and.pencil",
                        helpText: "새 대화",
                        disabled: !store.isConnected
                    ) {
                        model.startFreshThreadLanding()
                    }
                }

                if let conversation {
                    Menu {
                        Button("이름 변경") {
                            renameDraft = conversation.title ?? ""
                            isShowingRenameAlert = true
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
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(SkyPalette.primaryInk.opacity(0.85))
                            .frame(width: 34, height: 34)
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(SkyPalette.floatingControlFill))
                    .overlay(Circle().strokeBorder(SkyPalette.cardBorder, lineWidth: 1))
                    .shadow(color: Color.black.opacity(0.04), radius: 4, y: 1)
                }

                Button {
                    isShowingHostPopover.toggle()
                } label: {
                    HStack(spacing: 6) {
                        SkyStatusDot(
                            color: model.connectionStatusColor,
                            size: 6.5,
                            isPulsing: store.connectionState == .connecting
                        )
                        Text(model.activeHostDisplayName)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(SkyPalette.primaryInk)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 12)
                    .frame(height: 34)
                    .background(Capsule().fill(SkyPalette.floatingControlFill))
                    .overlay(Capsule().strokeBorder(SkyPalette.cardBorder, lineWidth: 1))
                    .shadow(color: Color.black.opacity(0.04), radius: 4, y: 1)
                }
                .buttonStyle(.plain)
                .popover(isPresented: $isShowingHostPopover, arrowEdge: .bottom) {
                    HostSwitcherPopover(
                        model: model,
                        store: store,
                        hostModel: hostModel
                    ) {
                        isShowingHostPopover = false
                    }
                }
            }
            .padding(.horizontal, 18)
            .padding(.top, 14)
        }
    }

    private var centeredLandingBody: some View {
        VStack(spacing: 26) {
            Spacer()

            Text(conversation == nil ? "무엇을 도와드릴까요?" : displayTitle)
                .font(.system(size: 26, weight: .semibold))
                .foregroundStyle(SkyPalette.primaryInk)
                .multilineTextAlignment(.center)

            DesktopComposerView(
                model: model,
                store: store,
                hostModel: hostModel,
                draftText: $draftText,
                pendingAttachments: $pendingAttachments,
                activeModel: activeModelSelection,
                isRunning: activeTurn != nil,
                isDisabled: !store.isConnected,
                onSelectModel: handleSelectModel,
                onSend: sendCurrentDraft,
                onAbort: abortCurrentTurn
            )
            .frame(maxWidth: 700)

            Spacer()
            Spacer()
        }
        .padding(.horizontal, 28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var conversationStreamBody: some View {
        ZStack(alignment: .bottom) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        Color.clear
                            .frame(height: 62)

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
                                onTapAttachment: { attachment in
                                    Task {
                                        await handleAttachmentTap(attachment)
                                    }
                                }
                            )
                            .id(message.id)
                        }

                        if shouldShowStandaloneStreamingBubble, let activeTurn {
                            DesktopStreamingBubble(
                                text: streamingText,
                                tools: activeTurn.tools
                            )
                            .id("streaming-\(activeTurn.turnId)")
                        }

                        Color.clear
                            .frame(height: 150)
                            .id(Self.bottomAnchorId)
                    }
                    .frame(maxWidth: 740)
                    .padding(.horizontal, 28)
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
                .frame(height: 28)
                .allowsHitTesting(false)

                DesktopComposerView(
                    model: model,
                    store: store,
                    hostModel: hostModel,
                    draftText: $draftText,
                    pendingAttachments: $pendingAttachments,
                    activeModel: activeModelSelection,
                    isRunning: activeTurn != nil,
                    isDisabled: !store.isConnected,
                    onSelectModel: handleSelectModel,
                    onSend: sendCurrentDraft,
                    onAbort: abortCurrentTurn
                )
                .frame(maxWidth: 740)
                .padding(.horizontal, 28)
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
        } else {
            model.draftModelOverride = chosen
        }
    }

    private func sendCurrentDraft() {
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
                    attachments: attachments
                )
            }
        } else {
            let modelOverride = model.draftModelOverride
            model.draftModelOverride = nil
            Task {
                await model.sendFromFreshLanding(
                    text: text,
                    attachments: attachments,
                    model: modelOverride
                )
            }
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
            exportFilename = attachment.filename
            exportDocument = ExportedAttachmentFile(data: data)
            isShowingExporter = true
        } catch {
            store.lastError = error.localizedDescription
        }
    }
}

private struct DesktopMessageBubble: View {
    let message: ChatMessage
    let activeTurn: ActiveTurnSummary?
    let streamingOverride: String?
    let downloadingAttachmentId: String?
    let onTapAttachment: (ConversationAttachment) -> Void

    @State private var isHovering = false
    @State private var copied = false

    private var displayContent: String {
        streamingOverride ?? message.content
    }

    private var isUser: Bool {
        message.role == .user
    }

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            if isUser {
                Spacer(minLength: 72)
                if isHovering && !displayContent.isEmpty {
                    copyButton
                }
            }

            VStack(alignment: isUser ? .trailing : .leading, spacing: 6) {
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
                    copyButton
                }
                Spacer(minLength: 72)
            }
        }
        .onHover { isHovering = $0 }
    }

    private var copyButton: some View {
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

private struct DesktopStreamingBubble: View {
    let text: String
    let tools: [ActiveToolActivity]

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
            Spacer(minLength: 72)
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

private enum MarkdownSegment: Identifiable {
    case text(id: Int, content: String)
    case code(id: Int, language: String, content: String)

    var id: Int {
        switch self {
        case .text(let id, _), .code(let id, _, _):
            return id
        }
    }
}

private struct SkyMarkdownContentView: View {
    let source: String

    private var segments: [MarkdownSegment] {
        var result: [MarkdownSegment] = []
        let lines = source.components(separatedBy: "\n")
        var textBuffer: [String] = []
        var codeBuffer: [String] = []
        var inCodeBlock = false
        var codeLanguage = ""
        var nextId = 0

        for line in lines {
            if line.hasPrefix("```") {
                if inCodeBlock {
                    result.append(
                        .code(
                            id: nextId,
                            language: codeLanguage,
                            content: codeBuffer.joined(separator: "\n")
                        )
                    )
                    nextId += 1
                    codeBuffer = []
                    codeLanguage = ""
                    inCodeBlock = false
                } else {
                    let joinedText = textBuffer.joined(separator: "\n").trimmingCharacters(in: .newlines)
                    if !joinedText.isEmpty {
                        result.append(.text(id: nextId, content: joinedText))
                        nextId += 1
                    }
                    textBuffer = []
                    codeLanguage = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                    inCodeBlock = true
                }
            } else if inCodeBlock {
                codeBuffer.append(line)
            } else {
                textBuffer.append(line)
            }
        }

        if inCodeBlock {
            result.append(
                .code(
                    id: nextId,
                    language: codeLanguage,
                    content: codeBuffer.joined(separator: "\n")
                )
            )
        } else {
            let joinedText = textBuffer.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !joinedText.isEmpty {
                result.append(.text(id: nextId, content: joinedText))
            }
        }

        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(segments) { segment in
                switch segment {
                case .text(_, let content):
                    renderedInlineText(content)
                        .font(.system(size: 14))
                        .lineSpacing(4)
                        .foregroundStyle(SkyPalette.primaryInk)
                        .textSelection(.enabled)
                case .code(_, let language, let content):
                    SkyCodeBlockCard(language: language, code: content)
                }
            }
        }
    }

    private func renderedInlineText(_ value: String) -> Text {
        if let attributed = try? AttributedString(
            markdown: value,
            options: AttributedString.MarkdownParsingOptions(
                interpretedSyntax: .inlineOnlyPreservingWhitespace
            )
        ) {
            return Text(attributed)
        }
        return Text(value)
    }
}

private struct SkyCodeBlockCard: View {
    let language: String
    let code: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language.isEmpty ? "code" : language)
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundStyle(SkyPalette.secondaryInk)
                Spacer()
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(code, forType: .string)
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                        copied = false
                    }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(copied ? SkyPalette.statusGreen : SkyPalette.secondaryInk)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)

            Rectangle()
                .fill(SkyPalette.hairline)
                .frame(height: 1)

            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.system(size: 12.5, design: .monospaced))
                    .foregroundStyle(SkyPalette.primaryInk)
                    .textSelection(.enabled)
                    .padding(12)
            }
        }
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(SkyPalette.codeBlockBackground)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(SkyPalette.cardBorder, lineWidth: 1)
        )
    }
}
