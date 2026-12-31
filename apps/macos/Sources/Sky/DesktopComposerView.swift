import AppKit
import SkyKit
import SwiftUI
import UniformTypeIdentifiers

struct ComposerPendingAttachment: Identifiable, Sendable {
    let id = UUID()
    let filename: String
    let mimeType: String
    let data: Data
}

struct DesktopComposerView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @ObservedObject var hostModel: HostServiceModel

    @Binding var draftText: String
    @Binding var pendingAttachments: [ComposerPendingAttachment]
    var editingAttachments: [ConversationAttachment] = []
    var isEditingQueuedMessage: Bool = false
    var isCompact: Bool = false
    var focusNonce: Int = 0
    let activeModel: String?
    let isRunning: Bool
    let isDisabled: Bool
    let onSelectModel: (String?) -> Void
    let onSend: (MessageDispatchMode) -> Void
    var onSaveQueuedEdit: ((Bool) -> Void)? = nil
    var onCancelQueuedEdit: (() -> Void)? = nil
    var onRemoveEditingAttachment: ((String) -> Void)? = nil
    let onAbort: () -> Void

    @StateObject private var commandKeyObserver = CommandKeyObserver()
    @State private var editorHeight: CGFloat = 24
    @State private var isShowingFileImporter = false
    @State private var isShowingCustomModelAlert = false
    @State private var customModelDraft = ""
    @State private var isShowingHostPopover = false
    @State private var isDropTargeted = false
    @State private var focusHandle = ComposerFocusHandle()

    private var activeBackend: AgentBackend? {
        store.daemonStatus?.agent.backend ?? store.configuration?.settings.agentBackend
    }

    private var catalogEntries: [ModelCatalogEntry] {
        guard let activeBackend else { return [] }
        return store.models(for: activeBackend)
    }

    private var fallbackModels: [String] {
        (activeBackend ?? .pi).defaultModelIds
    }

    private var canSend: Bool {
        !isDisabled && (
            !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !pendingAttachments.isEmpty
                || !editingAttachments.isEmpty
        )
    }

    private var hasAnyAttachments: Bool {
        !editingAttachments.isEmpty || !pendingAttachments.isEmpty
    }

    private var primaryButtonIconName: String {
        if isEditingQueuedMessage {
            return commandKeyObserver.isCommandPressed ? "arrow.turn.up.right" : "checkmark"
        }
        if isRunning {
            return commandKeyObserver.isCommandPressed ? "arrow.turn.up.right" : "text.badge.plus"
        }
        return "arrow.up"
    }

    private var primaryButtonHelpText: String {
        if isEditingQueuedMessage {
            return commandKeyObserver.isCommandPressed
                ? "수정 후 바로 보내기 (⌘↵)"
                : "수정 저장 (↵) · ⌘↵ 바로 보내기"
        }
        if isRunning {
            return commandKeyObserver.isCommandPressed
                ? "바로 끼어들기 (⌘↵)"
                : "대기열에 추가 (↵) · ⌘+클릭 또는 ⌘↵ 끼어들기"
        }
        return "보내기 (↵)"
    }

    private var modelChoices: [String] {
        var result = catalogEntries.isEmpty ? fallbackModels : catalogEntries.map(\.id)
        if let configured = store.daemonStatus?.agent.model, !configured.isEmpty, !result.contains(configured) {
            result.insert(configured, at: 0)
        }
        if let activeModel, !activeModel.isEmpty, !result.contains(activeModel) {
            result.insert(activeModel, at: 0)
        }
        return result
    }

    private func displayName(for modelId: String) -> String {
        if let entry = catalogEntries.first(where: { $0.id == modelId }) {
            let trimmed = entry.name.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return trimmed
            }
        }
        return SkyFormatters.shortModelName(modelId)
    }

    private var effectiveModelLabel: String {
        if let activeModel, !activeModel.isEmpty {
            return displayName(for: activeModel)
        }
        if let configured = store.daemonStatus?.agent.model, !configured.isEmpty {
            return displayName(for: configured)
        }
        return "기본 모델"
    }

    private var backendLabel: String? {
        guard let backend = store.daemonStatus?.agent.backend else { return nil }
        switch backend {
        case .claudeAgentSDK:
            return "Claude Agent SDK"
        case .pi:
            return "Pi"
        case .agyAcp:
            return "Antigravity ACP"
        }
    }

    var body: some View {
        VStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 0) {
                if hasAnyAttachments {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(editingAttachments) { item in
                                HStack(spacing: 5) {
                                    Image(systemName: item.mimeType.hasPrefix("image/") ? "photo" : "doc")
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundStyle(SkyPalette.secondaryInk)
                                    Text(item.filename)
                                        .font(.system(size: 11.5, weight: .medium))
                                        .foregroundStyle(SkyPalette.primaryInk)
                                        .lineLimit(1)
                                    Button {
                                        onRemoveEditingAttachment?(item.id)
                                    } label: {
                                        Image(systemName: "xmark")
                                            .font(.system(size: 9, weight: .bold))
                                            .foregroundStyle(SkyPalette.secondaryInk)
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(SkyPalette.subtleFill)
                                )
                            }

                            ForEach(pendingAttachments) { item in
                                HStack(spacing: 5) {
                                    Image(systemName: item.mimeType.hasPrefix("image/") ? "photo" : "doc")
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundStyle(SkyPalette.secondaryInk)
                                    Text(item.filename)
                                        .font(.system(size: 11.5, weight: .medium))
                                        .foregroundStyle(SkyPalette.primaryInk)
                                        .lineLimit(1)
                                    Button {
                                        pendingAttachments.removeAll(where: { $0.id == item.id })
                                    } label: {
                                        Image(systemName: "xmark")
                                            .font(.system(size: 9, weight: .bold))
                                            .foregroundStyle(SkyPalette.secondaryInk)
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(SkyPalette.subtleFill)
                                )
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.top, 12)
                        .padding(.bottom, 4)
                    }
                }

                SkyPromptTextView(
                    text: $draftText,
                    measuredHeight: $editorHeight,
                    placeholder: "메시지를 입력하세요",
                    isEditable: !isDisabled,
                    focusNonce: focusNonce,
                    focusHandle: focusHandle,
                    onSubmit: { mode in
                        handleSubmit(mode: mode)
                    },
                    onEscape: {
                        if isEditingQueuedMessage {
                            onCancelQueuedEdit?()
                        } else if isRunning {
                            onAbort()
                        }
                    },
                    onPasteImage: { imageData in
                        let index = pendingAttachments.count + 1
                        pendingAttachments.append(
                            ComposerPendingAttachment(
                                filename: "image-\(index).png",
                                mimeType: "image/png",
                                data: imageData
                            )
                        )
                    }
                )
                .frame(height: max(26, min(editorHeight, 168)))
                .padding(.horizontal, 14)
                .padding(.top, 12)
                .padding(.bottom, 6)

                HStack(spacing: 8) {
                    Button {
                        isShowingFileImporter = true
                    } label: {
                        Image(systemName: "paperclip")
                            .font(.system(size: 14.5, weight: .medium))
                            .foregroundStyle(SkyPalette.secondaryInk)
                            .frame(width: 30, height: 30)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isDisabled)
                    .help("파일 첨부")

                    Spacer()

                    modelPickerMenu

                    if isEditingQueuedMessage {
                        Button("취소") {
                            onCancelQueuedEdit?()
                        }
                        .buttonStyle(SkyPillButtonStyle())
                    }

                    if isRunning && !canSend && !isEditingQueuedMessage {
                        Button(action: onAbort) {
                            Image(systemName: "stop.fill")
                                .font(.system(size: 11, weight: .bold))
                                .foregroundStyle(.white)
                                .frame(width: 32, height: 32)
                                .background(Circle().fill(SkyPalette.statusRed))
                        }
                        .buttonStyle(.plain)
                        .help("중단 (Esc)")
                    } else {
                        Button {
                            let commandHeld = NSEvent.modifierFlags.contains(.command)
                            handleSubmit(mode: commandHeld ? .steer : .queue)
                        } label: {
                            Image(systemName: primaryButtonIconName)
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(SkyPalette.primaryButtonForeground)
                                .frame(width: 32, height: 32)
                                .background(
                                    Circle()
                                        .fill(SkyPalette.primaryButtonFill.opacity(canSend ? 1.0 : 0.25))
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(!canSend)
                        .help(primaryButtonHelpText)
                    }
                }
                .padding(.horizontal, 11)
                .padding(.bottom, 10)
                .padding(.top, 2)
            }
            .background(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(SkyPalette.composerBackground)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .strokeBorder(
                        isDropTargeted ? SkyPalette.primaryInk.opacity(0.4) : SkyPalette.composerBorder,
                        lineWidth: isDropTargeted ? 1.5 : 1
                    )
            )
            .shadow(color: Color.black.opacity(0.055), radius: 14, y: 4)
            .background(ComposerFocusRegion(handle: focusHandle, isPrimary: !isCompact))
            .onDrop(of: [UTType.fileURL], isTargeted: $isDropTargeted) { providers in
                handleDroppedFiles(providers)
                return true
            }

            if !isCompact {
                composerContextStrip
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
                onSelectModel(trimmed.isEmpty ? nil : trimmed)
            }
        }
    }

    private var modelPickerMenu: some View {
        Menu {
            Button {
                onSelectModel(nil)
            } label: {
                if activeModel == nil {
                    Label("기본 모델", systemImage: "checkmark")
                } else {
                    Text("기본 모델")
                }
            }

            Divider()

            ForEach(modelChoices, id: \.self) { candidate in
                let label = displayName(for: candidate)
                Button {
                    onSelectModel(candidate)
                } label: {
                    if activeModel == candidate {
                        Label(label, systemImage: "checkmark")
                    } else {
                        Text(label)
                    }
                }
            }

            Divider()

            Button("직접 입력...") {
                customModelDraft = activeModel ?? ""
                isShowingCustomModelAlert = true
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "sparkles")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(SkyPalette.secondaryInk)
                Text(effectiveModelLabel)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(SkyPalette.primaryInk)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(SkyPalette.tertiaryInk)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                Capsule(style: .continuous)
                    .fill(SkyPalette.subtleFill)
            )
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
        .disabled(isDisabled)
    }

    private var composerContextStrip: some View {
        HStack(spacing: 10) {
            Button {
                isShowingHostPopover.toggle()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: model.role == .host ? "desktopcomputer" : "network")
                        .font(.system(size: 11, weight: .medium))
                    Text(model.activeHostDisplayName)
                        .font(.system(size: 11.5, weight: .medium))
                        .lineLimit(1)
                    SkyStatusDot(
                        color: model.connectionStatusColor,
                        size: 5.5,
                        isPulsing: store.connectionState == .connecting
                    )
                }
                .foregroundStyle(SkyPalette.secondaryInk)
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

            Spacer()

            if let backendLabel {
                Text(backendLabel)
                    .font(.system(size: 11.5))
                    .foregroundStyle(SkyPalette.tertiaryInk)
            }
        }
        .padding(.horizontal, 10)
    }

    private func handleSubmit(mode: MessageDispatchMode) {
        guard canSend else { return }
        if isEditingQueuedMessage {
            onSaveQueuedEdit?(mode == .steer)
        } else {
            onSend(mode)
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
                ComposerPendingAttachment(
                    filename: url.lastPathComponent,
                    mimeType: mimeType,
                    data: data
                )
            )
        }
    }

    private func handleDroppedFiles(_ providers: [NSItemProvider]) {
        for provider in providers {
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                let resolvedURL: URL?
                if let data = item as? Data {
                    resolvedURL = URL(dataRepresentation: data, relativeTo: nil)
                } else if let url = item as? URL {
                    resolvedURL = url
                } else {
                    resolvedURL = nil
                }
                guard let url = resolvedURL else { return }
                guard let data = try? Data(contentsOf: url) else { return }
                let mimeType = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                let attachment = ComposerPendingAttachment(
                    filename: url.lastPathComponent,
                    mimeType: mimeType,
                    data: data
                )
                DispatchQueue.main.async {
                    pendingAttachments.append(attachment)
                }
            }
        }
    }
}

@MainActor
private final class CommandKeyObserver: ObservableObject {
    @Published private(set) var isCommandPressed = false
    nonisolated(unsafe) private var flagsMonitor: Any?
    nonisolated(unsafe) private var resignObserver: NSObjectProtocol?

    init() {
        flagsMonitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            let pressed = event.modifierFlags.contains(.command)
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.isCommandPressed != pressed {
                    self.isCommandPressed = pressed
                }
            }
            return event
        }
        resignObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.isCommandPressed = false
            }
        }
    }

    deinit {
        if let flagsMonitor {
            NSEvent.removeMonitor(flagsMonitor)
        }
        if let resignObserver {
            NotificationCenter.default.removeObserver(resignObserver)
        }
    }
}

private final class ComposerNSTextView: NSTextView {
    var onSubmit: ((MessageDispatchMode) -> Void)?
    var onEscape: (() -> Void)?
    var onPasteImage: ((Data) -> Void)?
    var placeholderText: String = "" {
        didSet {
            if oldValue != placeholderText {
                needsDisplay = true
            }
        }
    }
    var placeholderColor: NSColor = NSColor.placeholderTextColor {
        didSet {
            needsDisplay = true
        }
    }

    override func becomeFirstResponder() -> Bool {
        let accepted = super.becomeFirstResponder()
        if accepted {
            ComposerFocusMonitor.shared.didFocus(self)
        }
        return accepted
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard string.isEmpty, !hasMarkedText(), !placeholderText.isEmpty else { return }
        let origin = textContainerOrigin
        let padding = textContainer?.lineFragmentPadding ?? 0
        let extraY = layoutManager?.extraLineFragmentRect.minY ?? 0
        let drawRect = NSRect(
            x: origin.x + padding,
            y: origin.y + extraY,
            width: max(0, bounds.width - origin.x * 2 - padding * 2),
            height: max(0, bounds.height - origin.y * 2 - extraY)
        )
        let paragraphStyle = NSMutableParagraphStyle()
        paragraphStyle.lineBreakMode = .byTruncatingTail
        let attributes: [NSAttributedString.Key: Any] = [
            .font: font ?? NSFont.systemFont(ofSize: 14, weight: .regular),
            .foregroundColor: placeholderColor,
            .paragraphStyle: paragraphStyle,
        ]
        NSAttributedString(string: placeholderText, attributes: attributes).draw(in: drawRect)
    }

    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        needsDisplay = true
    }

    override func unmarkText() {
        super.unmarkText()
        needsDisplay = true
    }

    override func didChangeText() {
        super.didChangeText()
        needsDisplay = true
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if window?.firstResponder === self {
            let isReturn = event.keyCode == 36 || event.keyCode == 76
            let modifiers = event.modifierFlags
                .intersection(.deviceIndependentFlagsMask)
                .subtracting([.numericPad, .function, .capsLock])
            if isReturn && modifiers == .command {
                if hasMarkedText() {
                    unmarkText()
                    didChangeText()
                }
                onSubmit?(.steer)
                return true
            }
        }
        return super.performKeyEquivalent(with: event)
    }

    override func keyDown(with event: NSEvent) {
        if hasMarkedText() {
            super.keyDown(with: event)
            return
        }

        let isReturn = event.keyCode == 36 || event.keyCode == 76
        if isReturn {
            let modifiers = event.modifierFlags
                .intersection(.deviceIndependentFlagsMask)
                .subtracting([.numericPad, .function, .capsLock])
            if modifiers.contains(.shift) || modifiers.contains(.option) {
                insertNewline(nil)
                return
            }
            if modifiers == .command {
                onSubmit?(.steer)
                return
            }
            if modifiers.isEmpty {
                onSubmit?(.queue)
                return
            }
        }

        if event.keyCode == 53 {
            onEscape?()
            return
        }

        super.keyDown(with: event)
    }

    override func paste(_ sender: Any?) {
        let pasteboard = NSPasteboard.general
        if pasteboard.string(forType: .string) == nil,
           let image = NSImage(pasteboard: pasteboard),
           let tiff = image.tiffRepresentation,
           let bitmap = NSBitmapImageRep(data: tiff),
           let png = bitmap.representation(using: .png, properties: [:]) {
            onPasteImage?(png)
            return
        }
        super.paste(sender)
    }
}

private struct SkyPromptTextView: NSViewRepresentable {
    @Binding var text: String
    @Binding var measuredHeight: CGFloat
    let placeholder: String
    let isEditable: Bool
    let focusNonce: Int
    let focusHandle: ComposerFocusHandle
    let onSubmit: (MessageDispatchMode) -> Void
    let onEscape: () -> Void
    let onPasteImage: (Data) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.borderType = .noBorder
        scrollView.drawsBackground = false

        let textView = ComposerNSTextView()
        textView.delegate = context.coordinator
        textView.isRichText = false
        textView.importsGraphics = false
        textView.allowsUndo = true
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.drawsBackground = false
        textView.font = NSFont.systemFont(ofSize: 14, weight: .regular)
        textView.textColor = NSColor.labelColor
        textView.insertionPointColor = NSColor.labelColor
        textView.placeholderText = placeholder
        textView.placeholderColor = SkyPalette.tertiaryInkNSColor
        textView.textContainerInset = NSSize(width: 2, height: 2)
        textView.minSize = NSSize(width: 0, height: 0)
        textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.textContainer?.lineFragmentPadding = 0
        textView.textContainer?.widthTracksTextView = true
        textView.textContainer?.containerSize = NSSize(
            width: scrollView.contentSize.width,
            height: CGFloat.greatestFiniteMagnitude
        )

        textView.onSubmit = onSubmit
        textView.onEscape = onEscape
        textView.onPasteImage = onPasteImage

        scrollView.documentView = textView
        context.coordinator.textView = textView
        context.coordinator.lastFocusNonce = focusNonce
        context.coordinator.styleGuard.attach(
            to: scrollView,
            topInset: 2,
            bottomInset: 2,
            applyInsets: true
        )
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.styleGuard.attach(
            to: scrollView,
            topInset: 2,
            bottomInset: 2,
            applyInsets: true
        )
        guard let textView = context.coordinator.textView else { return }

        focusHandle.textView = textView
        textView.isEditable = isEditable
        textView.placeholderText = placeholder
        textView.placeholderColor = SkyPalette.tertiaryInkNSColor
        textView.onSubmit = onSubmit
        textView.onEscape = onEscape
        textView.onPasteImage = onPasteImage

        let contentWidth = scrollView.contentSize.width
        if contentWidth > 0 && abs(textView.frame.width - contentWidth) > 0.5 {
            textView.frame.size.width = contentWidth
            context.coordinator.recalculateHeight()
        }

        if textView.string != text && !textView.hasMarkedText() {
            textView.string = text
            textView.needsDisplay = true
            context.coordinator.recalculateHeight()
        }

        if context.coordinator.lastFocusNonce != focusNonce {
            context.coordinator.lastFocusNonce = focusNonce
            DispatchQueue.main.async {
                textView.window?.makeFirstResponder(textView)
                let end = (textView.string as NSString).length
                textView.setSelectedRange(NSRange(location: end, length: 0))
            }
        }
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: SkyPromptTextView
        weak var textView: ComposerNSTextView?
        var lastFocusNonce: Int = 0
        let styleGuard = SkyScrollViewStyleGuard()

        init(parent: SkyPromptTextView) {
            self.parent = parent
        }

        func textDidChange(_ notification: Notification) {
            guard let textView else { return }
            parent.text = textView.string
            textView.needsDisplay = true
            recalculateHeight()
        }

        func recalculateHeight() {
            guard let textView,
                  let layoutManager = textView.layoutManager,
                  let textContainer = textView.textContainer
            else { return }
            layoutManager.ensureLayout(for: textContainer)
            let usedRect = layoutManager.usedRect(for: textContainer)
            let target = max(24, ceil(usedRect.height + textView.textContainerInset.height * 2 + 4))
            Task { @MainActor [weak self] in
                guard let self else { return }
                if abs(self.parent.measuredHeight - target) > 0.5 {
                    self.parent.measuredHeight = target
                }
            }
        }
    }
}
