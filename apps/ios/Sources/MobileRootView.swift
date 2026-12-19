import PhotosUI
import SkyKit
import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct MobileRootView: View {
    @ObservedObject var store: SkyAppStore
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var navigationPath: [String] = []
    @State private var scannedPayload: PairingQRPayload?
    @State private var isShowingQRScanner = false
    @State private var isAutoPairing = false
    @State private var pairingErrorMessage: String?
    @State private var isShowingOperations = false

    private var needsPairing: Bool {
        if case .revoked = store.connectionState {
            return true
        }
        return store.currentProfile == nil
    }

    var body: some View {
        Group {
            if needsPairing {
                pairingRoot
            } else {
                workspaceRoot
            }
        }
        .sheet(isPresented: $isShowingQRScanner) {
            QRScannerView { payload in
                handleScannedPayload(payload)
            }
        }
        .sheet(isPresented: $isShowingOperations) {
            MobileOperationsSheetContainer(store: store)
        }
        .alert(
            "연결 오류",
            isPresented: Binding(
                get: { pairingErrorMessage != nil },
                set: { presented in
                    if !presented {
                        pairingErrorMessage = nil
                    }
                }
            )
        ) {
            Button("확인", role: .cancel) {
                pairingErrorMessage = nil
            }
        } message: {
            Text(pairingErrorMessage ?? "")
        }
    }

    private var pairingRoot: some View {
        NavigationStack {
            PairingConnectView(
                store: store,
                deviceName: UIDevice.current.name,
                platform: "ios",
                scannedPayload: $scannedPayload,
                onTapScanQR: {
                    isShowingQRScanner = true
                }
            )
            .navigationTitle("Sky")
            .toolbar {
                if isAutoPairing {
                    ToolbarItem(placement: .navigationBarTrailing) {
                        ProgressView()
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var workspaceRoot: some View {
        if horizontalSizeClass == .regular {
            NavigationSplitView {
                conversationList
            } detail: {
                if let conversationId = store.selectedConversationId {
                    MobileConversationDetailContainer(
                        store: store,
                        conversationId: conversationId
                    )
                    .id(conversationId)
                } else {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.system(size: 36))
                        .foregroundStyle(.tertiary)
                }
            }
        } else {
            NavigationStack(path: $navigationPath) {
                conversationList
                    .navigationDestination(for: String.self) { conversationId in
                        MobileConversationDetailContainer(
                            store: store,
                            conversationId: conversationId
                        )
                        .id(conversationId)
                    }
            }
            .onChange(of: navigationPath) { path in
                if path.isEmpty && store.selectedConversationId != nil {
                    Task {
                        await store.selectConversation(nil)
                    }
                }
            }
            .onChange(of: store.selectedConversationId) { selectedId in
                if selectedId == nil && !navigationPath.isEmpty {
                    navigationPath = []
                }
            }
            .onChange(of: horizontalSizeClass) { newSizeClass in
                if newSizeClass != .regular,
                   let selectedId = store.selectedConversationId,
                   navigationPath.last != selectedId {
                    navigationPath = [selectedId]
                }
            }
        }
    }

    private var conversationList: some View {
        ConversationListView(store: store) { conversationId in
            if horizontalSizeClass != .regular, navigationPath.last != conversationId {
                navigationPath = [conversationId]
            }
        }
        .navigationTitle("Sky")
        .toolbar {
            ToolbarItem(placement: .navigationBarLeading) {
                connectionStatusButton
            }
            ToolbarItem(placement: .navigationBarTrailing) {
                Button {
                    isShowingOperations = true
                } label: {
                    Image(systemName: "gearshape")
                }
            }
        }
    }

    private var connectionStatusButton: some View {
        Button {
            switch store.connectionState {
            case .disconnected, .error:
                Task {
                    await store.connectSavedProfile()
                }
            case .connected, .connecting, .revoked:
                isShowingOperations = true
            }
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 8, height: 8)
                if let hostLabel {
                    Text(hostLabel)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
        .buttonStyle(.plain)
    }

    private var statusColor: Color {
        switch store.connectionState {
        case .connected:
            return .green
        case .connecting:
            return .orange
        case .disconnected:
            return .secondary
        case .error, .revoked:
            return .red
        }
    }

    private var hostLabel: String? {
        switch store.connectionState {
        case .connected(let identity):
            return identity.hostname
        default:
            return store.currentProfile?.hostname
        }
    }

    private func handleScannedPayload(_ payload: PairingQRPayload) {
        scannedPayload = payload
        guard !isAutoPairing else { return }
        let deviceName = UIDevice.current.name
        Task {
            isAutoPairing = true
            defer { isAutoPairing = false }
            do {
                try await store.pairAndConnect(
                    endpoint: payload.endpoint,
                    code: payload.code,
                    deviceName: deviceName,
                    platform: "ios"
                )
            } catch {
                pairingErrorMessage = error.localizedDescription
            }
        }
    }
}

private struct SharedAttachmentItem: Identifiable {
    let id = UUID()
    let fileURL: URL
}

private struct MobileConversationDetailContainer: View {
    @ObservedObject var store: SkyAppStore
    let conversationId: String

    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var isUploadingPhotos = false
    @State private var sharedAttachment: SharedAttachmentItem?

    var body: some View {
        ConversationDetailView(
            store: store,
            conversationId: conversationId,
            onOpenAttachment: { attachment, data in
                openAttachment(attachment, data: data)
            }
        )
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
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
                }
            }
        }
        .onChange(of: selectedPhotoItems) { items in
            guard !items.isEmpty else { return }
            selectedPhotoItems = []
            Task {
                await sendSelectedPhotos(items)
            }
        }
        .sheet(item: $sharedAttachment) { item in
            AttachmentShareSheet(fileURL: item.fileURL)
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

    private func openAttachment(_ attachment: ConversationAttachment, data: Data) {
        let safeFilename = attachment.filename.isEmpty ? "attachment" : attachment.filename
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(
                at: directory,
                withIntermediateDirectories: true
            )
            let fileURL = directory.appendingPathComponent(safeFilename)
            try data.write(to: fileURL, options: [.atomic])
            sharedAttachment = SharedAttachmentItem(fileURL: fileURL)
        } catch {
            store.lastError = error.localizedDescription
        }
    }
}

private struct AttachmentShareSheet: UIViewControllerRepresentable {
    let fileURL: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

private struct MobileOperationsSheetContainer: View {
    @ObservedObject var store: SkyAppStore
    @Environment(\.dismiss) private var dismiss

    @State private var isShowingDisconnectConfirmation = false

    private var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
    }

    private var buildNumber: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
    }

    private var hostTitle: String {
        if case .connected(let identity) = store.connectionState {
            return identity.hostname
        }
        return store.currentProfile?.hostname ?? "Sky"
    }

    private var statusColor: Color {
        switch store.connectionState {
        case .connected:
            return .green
        case .connecting:
            return .orange
        case .disconnected:
            return .secondary
        case .error, .revoked:
            return .red
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Circle()
                        .fill(statusColor)
                        .frame(width: 8, height: 8)

                    if let endpoint = store.currentProfile?.endpoint {
                        Text(endpoint)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }

                    Spacer()

                    Text("v\(appVersion) (\(buildNumber))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)

                Divider()

                OperationsSheetView(store: store)
            }
            .navigationTitle(hostTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button("연결 해제", role: .destructive) {
                        isShowingDisconnectConfirmation = true
                    }
                }
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("닫기") {
                        dismiss()
                    }
                }
            }
            .confirmationDialog(
                "연결 해제",
                isPresented: $isShowingDisconnectConfirmation
            ) {
                Button("연결 해제", role: .destructive) {
                    store.disconnectAndForgetProfile()
                    dismiss()
                }
                Button("취소", role: .cancel) {}
            }
        }
    }
}
