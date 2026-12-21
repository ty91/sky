import SwiftUI

public struct PairingConnectView: View {
    @ObservedObject private var store: SkyAppStore
    private let deviceName: String
    private let platform: String
    private let onTapScanQR: (() -> Void)?
    @Binding private var scannedPayload: PairingQRPayload?

    @State private var endpoint: String
    @State private var code: String
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    public init(
        store: SkyAppStore,
        deviceName: String,
        platform: String,
        initialEndpoint: String = "",
        initialCode: String = "",
        scannedPayload: Binding<PairingQRPayload?> = .constant(nil),
        onTapScanQR: (() -> Void)? = nil
    ) {
        self.store = store
        self.deviceName = deviceName
        self.platform = platform
        self._endpoint = State(initialValue: initialEndpoint)
        self._code = State(initialValue: initialCode)
        self._scannedPayload = scannedPayload
        self.onTapScanQR = onTapScanQR
    }

    public var body: some View {
        Form {
            Section {
                TextField("호스트 주소", text: $endpoint)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .keyboardType(.URL)
                    #endif

                TextField("페어링 코드", text: $code)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
            }

            if let errorMessage, !errorMessage.isEmpty {
                Section {
                    Text(errorMessage)
                        .foregroundStyle(SkyPalette.statusRed)
                }
            }

            Section {
                Button {
                    Task {
                        await submit()
                    }
                } label: {
                    HStack {
                        Spacer()
                        if isSubmitting {
                            ProgressView()
                        } else {
                            Text("연결")
                        }
                        Spacer()
                    }
                }
                .disabled(isSubmitting || endpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                if let onTapScanQR {
                    Button {
                        onTapScanQR()
                    } label: {
                        HStack {
                            Spacer()
                            Label("QR 스캔", systemImage: "qrcode.viewfinder")
                            Spacer()
                        }
                    }
                    .disabled(isSubmitting)
                }
            }
        }
        .formStyle(.grouped)
        .onChange(of: scannedPayload) { payload in
            guard let payload else { return }
            endpoint = payload.endpoint
            code = payload.code
            scannedPayload = nil
        }
    }

    private func submit() async {
        errorMessage = nil
        isSubmitting = true
        defer { isSubmitting = false }
        do {
            try await store.pairAndConnect(
                endpoint: endpoint.trimmingCharacters(in: .whitespacesAndNewlines),
                code: code.trimmingCharacters(in: .whitespacesAndNewlines),
                deviceName: deviceName,
                platform: platform
            )
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
