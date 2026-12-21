import SwiftUI
import UniformTypeIdentifiers
#if os(iOS)
import PhotosUI
import UIKit
#elseif os(macOS)
import AppKit
#endif

public struct SkyPendingAttachment: Identifiable, Sendable {
    public let id: UUID
    public let filename: String
    public let mimeType: String
    public let data: Data

    public init(
        id: UUID = UUID(),
        filename: String,
        mimeType: String,
        data: Data
    ) {
        self.id = id
        self.filename = filename
        self.mimeType = mimeType
        self.data = data
    }

    public var isImage: Bool {
        mimeType.hasPrefix("image/")
    }
}

public struct SkyComposerView: View {
    @Binding private var draftText: String
    @Binding private var pendingAttachments: [SkyPendingAttachment]
    private let editingAttachments: [ConversationAttachment]
    private let isEditingQueuedMessage: Bool
    private let isRunning: Bool
    private let isSending: Bool
    private let isDisabled: Bool
    private let placeholder: String
    private let activeModel: String?
    private let defaultModel: String?
    private let availableModels: [String]
    private var isFocused: FocusState<Bool>.Binding
    private let onSelectModel: ((String?) -> Void)?
    private let onSend: (MessageDispatchMode) -> Void
    private let onSaveQueuedEdit: ((Bool) -> Void)?
    private let onCancelQueuedEdit: (() -> Void)?
    private let onRemoveEditingAttachment: ((String) -> Void)?
    private let onAbort: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @State private var isShowingFileImporter = false
    @State private var isShowingCustomModelAlert = false
    @State private var customModelDraft = ""
    #if os(iOS)
    @State private var isShowingPhotoPicker = false
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var isLoadingPhotos = false
    #endif

    public init(
        draftText: Binding<String>,
        pendingAttachments: Binding<[SkyPendingAttachment]>,
        editingAttachments: [ConversationAttachment] = [],
        isEditingQueuedMessage: Bool = false,
        isRunning: Bool = false,
        isSending: Bool = false,
        isDisabled: Bool = false,
        placeholder: String = "메시지를 입력하세요",
        activeModel: String? = nil,
        defaultModel: String? = nil,
        availableModels: [String] = [
            "anthropic/claude-opus-5-5",
            "anthropic/claude-sonnet-4-5",
            "openai/gpt-5",
        ],
        isFocused: FocusState<Bool>.Binding,
        onSelectModel: ((String?) -> Void)? = nil,
        onSend: @escaping (MessageDispatchMode) -> Void,
        onSaveQueuedEdit: ((Bool) -> Void)? = nil,
        onCancelQueuedEdit: (() -> Void)? = nil,
        onRemoveEditingAttachment: ((String) -> Void)? = nil,
        onAbort: (() -> Void)? = nil
    ) {
        _draftText = draftText
        _pendingAttachments = pendingAttachments
        self.editingAttachments = editingAttachments
        self.isEditingQueuedMessage = isEditingQueuedMessage
        self.isRunning = isRunning
        self.isSending = isSending
        self.isDisabled = isDisabled
        self.placeholder = placeholder
        self.activeModel = activeModel
        self.defaultModel = defaultModel
        self.availableModels = availableModels
        self.isFocused = isFocused
        self.onSelectModel = onSelectModel
        self.onSend = onSend
        self.onSaveQueuedEdit = onSaveQueuedEdit
        self.onCancelQueuedEdit = onCancelQueuedEdit
        self.onRemoveEditingAttachment = onRemoveEditingAttachment
        self.onAbort = onAbort
    }

    private var canSend: Bool {
        !isDisabled && !isSending && (
            !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !pendingAttachments.isEmpty
                || !editingAttachments.isEmpty
        )
    }

    private var hasAnyAttachments: Bool {
        !editingAttachments.isEmpty || !pendingAttachments.isEmpty
    }

    private var showsDualActionButtons: Bool {
        canSend && (isEditingQueuedMessage || isRunning)
    }

    private var showsModelPicker: Bool {
        onSelectModel != nil && !showsDualActionButtons
    }

    private var modelChoices: [String] {
        var result = availableModels
        if let defaultModel, !defaultModel.isEmpty, !result.contains(defaultModel) {
            result.insert(defaultModel, at: 0)
        }
        if let activeModel, !activeModel.isEmpty, !result.contains(activeModel) {
            result.insert(activeModel, at: 0)
        }
        return result
    }

    private var effectiveModelLabel: String {
        if let activeModel, !activeModel.isEmpty {
            return SkyUIFormatters.shortModelName(activeModel)
        }
        if let defaultModel, !defaultModel.isEmpty {
            return SkyUIFormatters.shortModelName(defaultModel)
        }
        return "기본 모델"
    }

    private var defaultModelMenuLabel: String {
        if let defaultModel, !defaultModel.isEmpty {
            return "기본 모델 (\(SkyUIFormatters.shortModelName(defaultModel)))"
        }
        return "기본 모델"
    }

    private var primaryButtonFill: Color {
        if colorScheme == .dark {
            return Color(red: 0.945, green: 0.945, blue: 0.960)
        }
        return Color(red: 0.110, green: 0.110, blue: 0.125)
    }

    private var primaryButtonForeground: Color {
        if colorScheme == .dark {
            return Color(red: 0.085, green: 0.085, blue: 0.095)
        }
        return Color.white
    }

    private var disabledButtonFill: Color {
        Color.primary.opacity(colorScheme == .dark ? 0.12 : 0.09)
    }

    private var disabledButtonForeground: Color {
        Color.primary.opacity(colorScheme == .dark ? 0.34 : 0.30)
    }

    private var secondaryButtonFill: Color {
        Color.primary.opacity(colorScheme == .dark ? 0.14 : 0.08)
    }

    private var abortButtonFill: Color {
        Color(red: 0.88, green: 0.28, blue: 0.28)
    }

    public var body: some View {
        composerCard
            .modifier(SkyComposerSurfaceModifier(cornerRadius: 24))
            .animation(.easeOut(duration: 0.18), value: hasAnyAttachments)
            .animation(.easeOut(duration: 0.18), value: isEditingQueuedMessage)
            .animation(.easeOut(duration: 0.16), value: canSend)
            .animation(.easeOut(duration: 0.16), value: isRunning)
            .fileImporter(
                isPresented: $isShowingFileImporter,
                allowedContentTypes: [.item],
                allowsMultipleSelection: true
            ) { result in
                if case .success(let urls) = result {
                    loadSelectedFiles(urls)
                }
            }
            .modifier(photoPickerModifier)
            .alert("모델 지정", isPresented: $isShowingCustomModelAlert) {
                TextField("provider/model", text: $customModelDraft)
                Button("취소", role: .cancel) {}
                Button("적용") {
                    let trimmed = customModelDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                    onSelectModel?(trimmed.isEmpty ? nil : trimmed)
                }
            }
    }

    private var composerCard: some View {
        VStack(alignment: .leading, spacing: 0) {
            if isEditingQueuedMessage {
                editingHeaderStrip
            }

            if hasAnyAttachments {
                attachmentTray
            }

            HStack(alignment: .bottom, spacing: 4) {
                attachmentTrigger

                TextField(placeholder, text: $draftText, axis: .vertical)
                    .font(.system(size: 16))
                    .lineLimit(1...6)
                    .textFieldStyle(.plain)
                    .focused(isFocused)
                    .disabled(isDisabled || isSending)
                    .padding(.vertical, 7.5)
                    .frame(minHeight: 36)
                    .padding(.leading, 2)
                    .padding(.trailing, 4)

                if showsModelPicker {
                    modelPickerButton
                }

                trailingActionButtons
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 6)
        }
    }

    private var editingHeaderStrip: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "pencil")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(Color.accentColor)

                Text("대기 메시지 편집 중")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(.secondary)

                Spacer(minLength: 8)

                Button("취소") {
                    onCancelQueuedEdit?()
                }
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(.secondary)
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.top, 10)
            .padding(.bottom, 7)

            Rectangle()
                .fill(Color.primary.opacity(colorScheme == .dark ? 0.10 : 0.07))
                .frame(height: 0.5)
                .padding(.horizontal, 12)
        }
    }

    private var attachmentTray: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(editingAttachments) { item in
                    attachmentFileChip(
                        filename: item.filename,
                        isImage: item.mimeType.hasPrefix("image/")
                    ) {
                        onRemoveEditingAttachment?(item.id)
                    }
                }

                ForEach(pendingAttachments) { item in
                    if item.isImage {
                        attachmentImageThumbnail(item) {
                            pendingAttachments.removeAll(where: { $0.id == item.id })
                        }
                    } else {
                        attachmentFileChip(
                            filename: item.filename,
                            isImage: false
                        ) {
                            pendingAttachments.removeAll(where: { $0.id == item.id })
                        }
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, isEditingQueuedMessage ? 8 : 10)
            .padding(.bottom, 2)
        }
    }

    @ViewBuilder
    private func attachmentImageThumbnail(_ item: SkyPendingAttachment, onRemove: @escaping () -> Void) -> some View {
        ZStack(alignment: .topTrailing) {
            thumbnailImageView(for: item.data)
                .frame(width: 56, height: 56)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(Color.primary.opacity(0.10), lineWidth: 0.5)
                )

            Button(action: onRemove) {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 18, height: 18)
                    .background(Circle().fill(Color.black.opacity(0.68)))
            }
            .buttonStyle(.plain)
            .padding(4)
            .accessibilityLabel("첨부 제거")
        }
    }

    @ViewBuilder
    private func thumbnailImageView(for data: Data) -> some View {
        #if os(iOS)
        if let uiImage = UIImage(data: data) {
            Image(uiImage: uiImage)
                .resizable()
                .scaledToFill()
        } else {
            placeholderThumbnail
        }
        #elseif os(macOS)
        if let nsImage = NSImage(data: data) {
            Image(nsImage: nsImage)
                .resizable()
                .scaledToFill()
        } else {
            placeholderThumbnail
        }
        #else
        placeholderThumbnail
        #endif
    }

    private var placeholderThumbnail: some View {
        ZStack {
            Color.primary.opacity(0.06)
            Image(systemName: "photo")
                .font(.system(size: 18))
                .foregroundStyle(.secondary)
        }
    }

    private func attachmentFileChip(
        filename: String,
        isImage: Bool,
        onRemove: @escaping () -> Void
    ) -> some View {
        HStack(spacing: 6) {
            Image(systemName: isImage ? "photo" : "doc")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(.secondary)

            Text(filename)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(.primary)
                .lineLimit(1)
                .frame(maxWidth: 136, alignment: .leading)

            Button(action: onRemove) {
                Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(.secondary)
                    .frame(width: 18, height: 18)
                    .background(Circle().fill(Color.primary.opacity(0.08)))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("첨부 제거")
        }
        .padding(.leading, 10)
        .padding(.trailing, 6)
        .frame(height: 34)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color.primary.opacity(colorScheme == .dark ? 0.10 : 0.055))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Color.primary.opacity(colorScheme == .dark ? 0.12 : 0.08), lineWidth: 0.5)
        )
    }

    @ViewBuilder
    private var attachmentTrigger: some View {
        #if os(iOS)
        if isLoadingPhotos {
            ProgressView()
                .controlSize(.small)
                .frame(width: 36, height: 36)
        } else if #available(iOS 17.0, *) {
            Menu {
                Button {
                    isShowingPhotoPicker = true
                } label: {
                    Label("사진 보관함", systemImage: "photo.on.rectangle")
                }

                Button {
                    isShowingFileImporter = true
                } label: {
                    Label("파일 선택", systemImage: "doc")
                }
            } label: {
                plusButtonLabel
            }
            .buttonStyle(.plain)
            .disabled(isDisabled || isSending)
            .accessibilityLabel("첨부 추가")
        } else {
            Button {
                isShowingFileImporter = true
            } label: {
                plusButtonLabel
            }
            .buttonStyle(.plain)
            .disabled(isDisabled || isSending)
            .accessibilityLabel("파일 첨부")
        }
        #else
        Button {
            isShowingFileImporter = true
        } label: {
            plusButtonLabel
        }
        .buttonStyle(.plain)
        .disabled(isDisabled || isSending)
        .accessibilityLabel("파일 첨부")
        #endif
    }

    private var plusButtonLabel: some View {
        Image(systemName: "plus")
            .font(.system(size: 18, weight: .regular))
            .foregroundStyle(Color.primary.opacity(isDisabled || isSending ? 0.28 : 0.82))
            .frame(width: 36, height: 36)
            .contentShape(Circle())
    }

    private var modelPickerButton: some View {
        Menu {
            Section(effectiveModelLabel) {
                Button {
                    onSelectModel?(nil)
                } label: {
                    if activeModel == nil {
                        Label(defaultModelMenuLabel, systemImage: "checkmark")
                    } else {
                        Text(defaultModelMenuLabel)
                    }
                }
            }

            Divider()

            ForEach(modelChoices, id: \.self) { candidate in
                Button {
                    onSelectModel?(candidate)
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
            HStack(spacing: 3) {
                Image(systemName: "sparkles")
                    .font(.system(size: 14, weight: .medium))
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
            }
            .foregroundStyle(
                activeModel != nil
                    ? Color.primary.opacity(isDisabled ? 0.30 : 0.90)
                    : Color.secondary.opacity(isDisabled ? 0.40 : 0.88)
            )
            .padding(.horizontal, 7)
            .frame(height: 36)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled || isSending)
        .accessibilityLabel("모델 선택: \(effectiveModelLabel)")
    }

    @ViewBuilder
    private var trailingActionButtons: some View {
        if isSending {
            ProgressView()
                .controlSize(.small)
                .frame(width: 36, height: 36)
        } else if isEditingQueuedMessage {
            HStack(spacing: 5) {
                Button {
                    triggerLightHaptic()
                    onSaveQueuedEdit?(true)
                } label: {
                    Image(systemName: "arrow.turn.up.right")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(canSend ? Color.primary : disabledButtonForeground)
                        .frame(width: 34, height: 34)
                        .background(Circle().fill(canSend ? secondaryButtonFill : disabledButtonFill))
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel("수정 후 바로 보내기")

                Button {
                    triggerLightHaptic()
                    onSaveQueuedEdit?(false)
                } label: {
                    Image(systemName: "checkmark")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(canSend ? primaryButtonForeground : disabledButtonForeground)
                        .frame(width: 36, height: 36)
                        .background(Circle().fill(canSend ? primaryButtonFill : disabledButtonFill))
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel("수정 저장")
            }
        } else if isRunning {
            if canSend {
                HStack(spacing: 5) {
                    Button {
                        triggerLightHaptic()
                        onSend(.steer)
                    } label: {
                        Image(systemName: "arrow.turn.up.right")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(Color.primary)
                            .frame(width: 34, height: 34)
                            .background(Circle().fill(secondaryButtonFill))
                    }
                    .buttonStyle(.plain)
                    .disabled(isDisabled)
                    .accessibilityLabel("바로 끼어들기")

                    Button {
                        triggerLightHaptic()
                        onSend(.queue)
                    } label: {
                        Image(systemName: "text.badge.plus")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(primaryButtonForeground)
                            .frame(width: 36, height: 36)
                            .background(Circle().fill(primaryButtonFill))
                    }
                    .buttonStyle(.plain)
                    .disabled(isDisabled)
                    .accessibilityLabel("대기열에 추가")
                }
            } else {
                Button {
                    triggerLightHaptic()
                    onAbort?()
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 36, height: 36)
                        .background(Circle().fill(abortButtonFill))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("중단")
            }
        } else {
            Button {
                triggerLightHaptic()
                onSend(.queue)
            } label: {
                Image(systemName: "arrow.up")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(canSend ? primaryButtonForeground : disabledButtonForeground)
                    .frame(width: 36, height: 36)
                    .background(Circle().fill(canSend ? primaryButtonFill : disabledButtonFill))
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityLabel("보내기")
        }
    }

    private func triggerLightHaptic() {
        #if os(iOS)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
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
                SkyPendingAttachment(
                    filename: url.lastPathComponent,
                    mimeType: mimeType,
                    data: data
                )
            )
        }
    }

    #if os(iOS)
    private var photoPickerModifier: some ViewModifier {
        SkyComposerPhotoPickerModifier(
            isPresented: $isShowingPhotoPicker,
            selection: $selectedPhotoItems,
            onPicked: { items in
                Task {
                    await appendPhotos(items)
                }
            }
        )
    }

    private func appendPhotos(_ items: [PhotosPickerItem]) async {
        isLoadingPhotos = true
        defer { isLoadingPhotos = false }

        let baseIndex = pendingAttachments.count
        for (offset, item) in items.enumerated() {
            guard let data = try? await item.loadTransferable(type: Data.self) else {
                continue
            }
            let contentType = item.supportedContentTypes.first ?? .jpeg
            let fileExtension = contentType.preferredFilenameExtension ?? "jpg"
            let mimeType = contentType.preferredMIMEType ?? "image/jpeg"
            let filename = "photo-\(baseIndex + offset + 1).\(fileExtension)"
            pendingAttachments.append(
                SkyPendingAttachment(
                    filename: filename,
                    mimeType: mimeType,
                    data: data
                )
            )
        }
    }
    #else
    private var photoPickerModifier: some ViewModifier {
        EmptyViewModifier()
    }
    #endif
}

public struct SkyComposerDockBackdrop: View {
    public init() {}

    private var canvasColor: Color {
        #if os(iOS)
        Color(uiColor: .systemBackground)
        #elseif os(macOS)
        Color(nsColor: .windowBackgroundColor)
        #else
        Color.clear
        #endif
    }

    public var body: some View {
        LinearGradient(
            stops: [
                .init(color: canvasColor.opacity(0), location: 0),
                .init(color: canvasColor.opacity(0.68), location: 0.35),
                .init(color: canvasColor.opacity(0.94), location: 1),
            ],
            startPoint: .top,
            endPoint: .bottom
        )
        .ignoresSafeArea(edges: .bottom)
        .allowsHitTesting(false)
    }
}

private struct SkyComposerSurfaceModifier: ViewModifier {
    let cornerRadius: CGFloat
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        #if os(iOS)
        if #available(iOS 26.0, *) {
            content
                .glassEffect(.regular, in: shape)
        } else {
            fallbackSurface(content: content, shape: shape)
        }
        #else
        fallbackSurface(content: content, shape: shape)
        #endif
    }

    private func fallbackSurface(
        content: Content,
        shape: RoundedRectangle
    ) -> some View {
        let fill: Color = colorScheme == .dark
            ? Color(red: 0.125, green: 0.125, blue: 0.140)
            : Color.white
        let border = Color.primary.opacity(colorScheme == .dark ? 0.14 : 0.10)
        let shadow = Color.black.opacity(colorScheme == .dark ? 0.34 : 0.08)

        return content
            .background(shape.fill(fill))
            .overlay(shape.strokeBorder(border, lineWidth: 1))
            .shadow(color: shadow, radius: 14, y: 4)
    }
}

#if os(iOS)
private struct SkyComposerPhotoPickerModifier: ViewModifier {
    @Binding var isPresented: Bool
    @Binding var selection: [PhotosPickerItem]
    let onPicked: ([PhotosPickerItem]) -> Void

    func body(content: Content) -> some View {
        if #available(iOS 17.0, *) {
            content
                .photosPicker(
                    isPresented: $isPresented,
                    selection: $selection,
                    maxSelectionCount: 5,
                    matching: .images
                )
                .onChange(of: selection) { _, items in
                    guard !items.isEmpty else { return }
                    selection = []
                    onPicked(items)
                }
        } else {
            content
        }
    }
}
#else
private struct EmptyViewModifier: ViewModifier {
    func body(content: Content) -> some View {
        content
    }
}
#endif
