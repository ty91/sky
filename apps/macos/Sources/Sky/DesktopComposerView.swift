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
    let activeModel: String?
    let isRunning: Bool
    let isDisabled: Bool
    let onSelectModel: (String?) -> Void
    let onSend: () -> Void
    let onAbort: () -> Void

    @State private var editorHeight: CGFloat = 24
    @State private var isShowingFileImporter = false
    @State private var isShowingCustomModelAlert = false
    @State private var customModelDraft = ""
    @State private var isShowingHostPopover = false
    @State private var isDropTargeted = false

    private let presetModels = [
        "anthropic/claude-opus-5-5",
        "anthropic/claude-sonnet-4-5",
        "openai/gpt-5",
    ]

    private var canSend: Bool {
        !isDisabled && (
            !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !pendingAttachments.isEmpty
        )
    }

    private var modelChoices: [String] {
        var result = presetModels
        if let configured = store.daemonStatus?.agent.model, !configured.isEmpty, !result.contains(configured) {
            result.insert(configured, at: 0)
        }
        if let activeModel, !activeModel.isEmpty, !result.contains(activeModel) {
            result.insert(activeModel, at: 0)
        }
        return result
    }

    private var effectiveModelLabel: String {
        if let activeModel, !activeModel.isEmpty {
            return SkyFormatters.shortModelName(activeModel)
        }
        if let configured = store.daemonStatus?.agent.model, !configured.isEmpty {
            return SkyFormatters.shortModelName(configured)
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
        }
    }

    var body: some View {
        VStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 0) {
                if !pendingAttachments.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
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

                ZStack(alignment: .topLeading) {
                    if draftText.isEmpty {
                        Text("메시지를 입력하세요")
                            .font(.system(size: 14))
                            .foregroundStyle(SkyPalette.tertiaryInk)
                            .padding(.horizontal, 16)
                            .padding(.top, 14)
                            .allowsHitTesting(false)
                    }

                    SkyPromptTextView(
                        text: $draftText,
                        measuredHeight: $editorHeight,
                        isEditable: !isDisabled,
                        onSubmit: {
                            if canSend && !isRunning {
                                onSend()
                            }
                        },
                        onEscape: {
                            if isRunning {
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
                    .padding(.horizontal, 12)
                    .padding(.top, 12)
                    .padding(.bottom, 6)
                }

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

                    if isRunning {
                        Button(action: onAbort) {
                            Image(systemName: "stop.fill")
                                .font(.system(size: 11, weight: .bold))
                                .foregroundStyle(.white)
                                .frame(width: 32, height: 32)
                                .background(Circle().fill(SkyPalette.statusRed))
                        }
                        .buttonStyle(.plain)
                        .help("중단")
                    } else {
                        Button(action: onSend) {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(SkyPalette.primaryButtonForeground)
                                .frame(width: 32, height: 32)
                                .background(
                                    Circle()
                                        .fill(SkyPalette.primaryButtonFill.opacity(canSend ? 1.0 : 0.25))
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(!canSend)
                        .help("보내기")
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
            .onDrop(of: [UTType.fileURL], isTargeted: $isDropTargeted) { providers in
                handleDroppedFiles(providers)
                return true
            }

            composerContextStrip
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
                Button {
                    onSelectModel(candidate)
                } label: {
                    if activeModel == candidate {
                        Label(candidate, systemImage: "checkmark")
                    } else {
                        Text(candidate)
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

private final class ComposerNSTextView: NSTextView {
    var onSubmit: (() -> Void)?
    var onEscape: (() -> Void)?
    var onPasteImage: ((Data) -> Void)?

    override func keyDown(with event: NSEvent) {
        if hasMarkedText() {
            super.keyDown(with: event)
            return
        }

        let isReturn = event.keyCode == 36 || event.keyCode == 76
        if isReturn {
            let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if modifiers.contains(.shift) || modifiers.contains(.option) {
                insertNewline(nil)
                return
            }
            if modifiers.isEmpty || modifiers == .numericPad {
                onSubmit?()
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
    let isEditable: Bool
    let onSubmit: () -> Void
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
        textView.textContainerInset = NSSize(width: 2, height: 2)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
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
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let textView = context.coordinator.textView else { return }

        textView.isEditable = isEditable
        textView.onSubmit = onSubmit
        textView.onEscape = onEscape
        textView.onPasteImage = onPasteImage

        if textView.string != text && !textView.hasMarkedText() {
            textView.string = text
            context.coordinator.recalculateHeight()
        }
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: SkyPromptTextView
        weak var textView: ComposerNSTextView?

        init(parent: SkyPromptTextView) {
            self.parent = parent
        }

        func textDidChange(_ notification: Notification) {
            guard let textView else { return }
            parent.text = textView.string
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
