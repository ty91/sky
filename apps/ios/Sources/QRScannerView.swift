import AVFoundation
import SkyKit
import SwiftUI
import UIKit

private enum QRScannerCameraState: Equatable {
    case checking
    case ready
    case unavailable
    case denied
}

struct QRScannerView: View {
    @Environment(\.dismiss) private var dismiss
    let onScanned: (PairingQRPayload) -> Void

    @State private var cameraState: QRScannerCameraState = .checking

    var body: some View {
        NavigationStack {
            ZStack {
                switch cameraState {
                case .checking:
                    ProgressView()
                case .ready:
                    QRScannerCameraRepresentable { payload in
                        onScanned(payload)
                        dismiss()
                    }
                    .ignoresSafeArea()

                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .stroke(Color.white.opacity(0.85), lineWidth: 2)
                        .frame(width: 240, height: 240)
                        .allowsHitTesting(false)
                case .unavailable:
                    Image(systemName: "camera")
                        .font(.system(size: 44))
                        .foregroundStyle(.secondary)
                case .denied:
                    VStack(spacing: 16) {
                        Image(systemName: "camera.slash")
                            .font(.system(size: 44))
                            .foregroundStyle(.secondary)
                        Button("설정") {
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        }
                        .buttonStyle(SkyProminentButtonStyle())
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(cameraState == .ready ? Color.black : Color(uiColor: .systemBackground))
            .navigationTitle("QR 스캔")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button("닫기") {
                        dismiss()
                    }
                }
            }
        }
        .task {
            await resolveCameraAccess()
        }
    }

    @MainActor
    private func resolveCameraAccess() async {
        #if targetEnvironment(simulator)
        cameraState = .unavailable
        #else
        guard AVCaptureDevice.default(for: .video) != nil else {
            cameraState = .unavailable
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            cameraState = .ready
        case .notDetermined:
            let granted = await AVCaptureDevice.requestAccess(for: .video)
            cameraState = granted ? .ready : .denied
        case .denied, .restricted:
            cameraState = .denied
        @unknown default:
            cameraState = .unavailable
        }
        #endif
    }
}

private final class CaptureSessionController: @unchecked Sendable {
    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "com.jakdo.sky.ios.qr-scanner")

    func start() {
        queue.async { [self] in
            if !session.isRunning {
                session.startRunning()
            }
        }
    }

    func stop() {
        queue.async { [self] in
            if session.isRunning {
                session.stopRunning()
            }
        }
    }
}

private struct QRScannerCameraRepresentable: UIViewControllerRepresentable {
    let onScanned: (PairingQRPayload) -> Void

    func makeUIViewController(context: Context) -> QRScannerViewController {
        let controller = QRScannerViewController()
        controller.onScanned = onScanned
        return controller
    }

    func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {
        uiViewController.onScanned = onScanned
    }

    static func dismantleUIViewController(_ uiViewController: QRScannerViewController, coordinator: ()) {
        uiViewController.stopScanning()
    }
}

private final class QRScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onScanned: ((PairingQRPayload) -> Void)?

    private let sessionController = CaptureSessionController()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var isConfigured = false
    private var hasScanned = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        configureCaptureSession()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if isConfigured && !hasScanned {
            sessionController.start()
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        sessionController.stop()
    }

    func stopScanning() {
        sessionController.stop()
    }

    private func configureCaptureSession() {
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device)
        else {
            return
        }

        let session = sessionController.session
        session.beginConfiguration()

        guard session.canAddInput(input) else {
            session.commitConfiguration()
            return
        }
        session.addInput(input)

        let metadataOutput = AVCaptureMetadataOutput()
        guard session.canAddOutput(metadataOutput) else {
            session.commitConfiguration()
            return
        }
        session.addOutput(metadataOutput)
        metadataOutput.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
        if metadataOutput.availableMetadataObjectTypes.contains(.qr) {
            metadataOutput.metadataObjectTypes = [.qr]
        }

        session.commitConfiguration()

        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        previewLayer = layer
        isConfigured = true
    }

    nonisolated func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        let values = metadataObjects.compactMap { object -> String? in
            (object as? AVMetadataMachineReadableCodeObject)?.stringValue
        }
        guard !values.isEmpty else { return }
        Task { @MainActor [weak self] in
            self?.handleScannedValues(values)
        }
    }

    private func handleScannedValues(_ values: [String]) {
        guard !hasScanned else { return }
        for raw in values {
            if let payload = try? PairingQRPayload.parse(raw) {
                hasScanned = true
                sessionController.stop()
                onScanned?(payload)
                return
            }
        }
    }
}
