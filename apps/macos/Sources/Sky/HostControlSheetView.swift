import AppKit
import SkyKit
import SwiftUI

struct HostControlSection: View {
    @ObservedObject var hostModel: HostServiceModel

    var body: some View {
        let host = hostModel.snapshot
        let busy = hostModel.isBusy
        let conflict = host?.hostState == .conflict
        let canManage = host?.canManage ?? false
        let registration = host?.registration
        let hostState = host?.hostState
        let isStartOrRegisterDisabled = busy
            || !canManage
            || conflict
            || registration == .requiresApproval
            || hostState == .running
            || hostState == .starting
            || hostState == .stopping
        let isRestartDisabled = busy || !canManage || host?.daemon == nil || conflict
        let isStopDisabled = busy
            || !canManage
            || conflict
            || hostState == nil
            || hostState == .notRegistered
            || hostState == .stopped
            || hostState == .approvalRequired
        let isUnregisterDisabled = busy
            || !canManage
            || conflict
            || (registration != .enabled && registration != .requiresApproval)

        GroupBox {
            VStack(alignment: .leading, spacing: 12) {
                Text("로컬 호스트")
                    .font(.headline)

                if let host {
                    VStack(alignment: .leading, spacing: 6) {
                        LabeledContent(
                            "서비스 등록",
                            value: host.hostState == .notRegistered ? "미등록" : registrationLabel(host.registration)
                        )
                        LabeledContent("호스트 상태", value: hostStateLabel(host.hostState))
                        if let daemon = host.daemon {
                            LabeledContent("프로세스", value: String(daemon.process.pid))
                            LabeledContent("실행 중 작업", value: String(daemon.activeWorkCount))
                        }
                    }
                } else {
                    ProgressView()
                        .controlSize(.small)
                }

                if let detail = host?.detail {
                    Text(detail)
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                }

                if let recoveryDetail = host?.recoveryDetail {
                    Text(recoveryDetail)
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                }

                if let errorMessage = hostModel.errorMessage {
                    Text(errorMessage)
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                }

                HostActionFlowLayout(spacing: 8) {
                    Button("새로고침") {
                        Task { await hostModel.perform(.status) }
                    }
                    .disabled(busy)

                    if host?.hostState == .startupFailed {
                        Button("서비스 복구") {
                            Task { await hostModel.perform(.recover) }
                        }
                        .disabled(busy || !(host?.canRecover ?? false))
                    }

                    if host?.registration == .requiresApproval {
                        Button("로그인 항목 설정") {
                            Task { await hostModel.perform(.openSettings) }
                        }
                        .disabled(busy)
                    }

                    Button(registration == .enabled ? "호스트 시작" : "서비스 등록") {
                        Task { await hostModel.perform(registration == .enabled ? .start : .register) }
                    }
                    .disabled(isStartOrRegisterDisabled)

                    Button("재시작") {
                        Task { await hostModel.perform(.restart) }
                    }
                    .disabled(isRestartDisabled)

                    Button("호스트 중지") {
                        Task { await hostModel.perform(.stop) }
                    }
                    .disabled(isStopDisabled)

                    Button("등록 해제") {
                        Task { await hostModel.perform(.unregister) }
                    }
                    .disabled(isUnregisterDisabled)
                }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func hostStateLabel(_ state: HostState) -> String {
        switch state {
        case .notRegistered:
            return "미등록"
        case .approvalRequired:
            return "사용자 승인 대기"
        case .running:
            return "실행 중"
        case .starting:
            return "기동 중"
        case .stopping:
            return "작업 정리 중"
        case .stopped:
            return "중지됨"
        case .startupFailed:
            return "호스트 기동 실패"
        case .connectionFailed:
            return "제어 연결 실패"
        case .conflict:
            return "기존 설치와 충돌"
        }
    }

    private func registrationLabel(_ registration: HostRegistration) -> String {
        switch registration {
        case .notRegistered:
            return "미등록"
        case .enabled:
            return "활성화됨"
        case .requiresApproval:
            return "승인 필요"
        case .notFound:
            return "서비스를 찾을 수 없음"
        }
    }
}

struct HostControlSheetView: View {
    @ObservedObject var hostModel: HostServiceModel
    @ObservedObject var store: SkyAppStore
    @Environment(\.dismiss) private var dismiss

    private var activeGrant: PairingCodeGrant? {
        hostModel.pairingGrant ?? store.latestPairingGrant
    }

    private var endpoints: [String] {
        if !hostModel.hostEndpoints.isEmpty {
            return hostModel.hostEndpoints
        }
        guard let host = store.daemonStatus?.host else {
            return []
        }
        var items: [String] = []
        if let dns = host.magicDnsName, !dns.isEmpty {
            items.append("http://\(dns):\(host.port)")
        }
        for ip in host.tailscaleIps where !ip.isEmpty {
            let formatted = ip.contains(":") ? "http://[\(ip)]:\(host.port)" : "http://\(ip):\(host.port)"
            if !items.contains(formatted) {
                items.append(formatted)
            }
        }
        return items
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("호스트 및 페어링")
                    .font(.headline)
                Spacer()
                Button("닫기") {
                    dismiss()
                }
                .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 14)

            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HostControlSection(hostModel: hostModel)

                    if !endpoints.isEmpty {
                        endpointsSection
                    }

                    pairingSection

                    buildInfoSection
                }
                .padding(20)
            }
        }
        .frame(minWidth: 540, minHeight: 560)
    }

    private var endpointsSection: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 8) {
                Text("접속 주소")
                    .font(.headline)

                ForEach(endpoints, id: \.self) { endpoint in
                    HStack {
                        Text(endpoint)
                            .font(.system(.body, design: .monospaced))
                            .textSelection(.enabled)
                        Spacer()
                        Button {
                            copyToClipboard(endpoint)
                        } label: {
                            Image(systemName: "doc.on.doc")
                        }
                        .buttonStyle(.borderless)
                    }
                }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var pairingSection: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("기기 페어링")
                        .font(.headline)
                    Spacer()
                    Button("페어링 코드 생성") {
                        Task {
                            if hostModel.snapshot?.hostState == .running {
                                await hostModel.createPairingCode()
                            } else if store.isConnected {
                                await store.createPairingCode()
                            }
                        }
                    }
                    .disabled(
                        hostModel.isCreatingPairingCode
                            || (hostModel.snapshot?.hostState != .running && !store.isConnected)
                    )
                }

                if let grant = activeGrant {
                    let primaryEndpoint = grant.endpoints.first ?? "http://127.0.0.1:\(grant.port)"
                    let qrPayload = PairingQRPayload(
                        endpoint: primaryEndpoint,
                        code: grant.code,
                        hostId: grant.hostId
                    )

                    HStack {
                        Spacer()
                        QRCodeView(payload: qrPayload.toURI(), size: 180)
                        Spacer()
                    }
                    .padding(.vertical, 6)

                    LabeledContent("코드") {
                        HStack(spacing: 8) {
                            Text(grant.code)
                                .font(.system(.body, design: .monospaced))
                                .textSelection(.enabled)
                            Button {
                                copyToClipboard(grant.code)
                            } label: {
                                Image(systemName: "doc.on.doc")
                            }
                            .buttonStyle(.borderless)
                        }
                    }

                    LabeledContent("만료") {
                        Text(grant.expiresAt)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }

                    ForEach(grant.endpoints, id: \.self) { endpoint in
                        HStack {
                            Text(endpoint)
                                .font(.system(.caption, design: .monospaced))
                                .textSelection(.enabled)
                            Spacer()
                            Button {
                                copyToClipboard(endpoint)
                            } label: {
                                Image(systemName: "doc.on.doc")
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var buildInfoSection: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 6) {
                Text("빌드 정보")
                    .font(.headline)
                if let buildInfoError = hostModel.buildInfoError {
                    Text(buildInfoError)
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                } else if let info = hostModel.buildInfo {
                    LabeledContent("앱 버전", value: info.appVersion)
                    LabeledContent("호스트 버전", value: info.hostVersion)
                    LabeledContent("대상", value: info.target)
                    LabeledContent("빌드", value: info.revision)
                    LabeledContent("실행 모드", value: info.mode == "development" ? "개발" : "앱 번들")
                } else {
                    ProgressView()
                        .controlSize(.small)
                }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func copyToClipboard(_ value: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(value, forType: .string)
    }
}

private struct HostActionFlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var currentX: CGFloat = 0
        var currentY: CGFloat = 0
        var lineHeight: CGFloat = 0
        var totalWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > 0 && currentX + size.width > maxWidth {
                currentX = 0
                currentY += lineHeight + spacing
                lineHeight = 0
            }
            currentX += size.width + spacing
            lineHeight = max(lineHeight, size.height)
            totalWidth = max(totalWidth, currentX - spacing)
        }

        return CGSize(width: min(totalWidth, maxWidth), height: currentY + lineHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var currentX = bounds.minX
        var currentY = bounds.minY
        var lineHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > bounds.minX && currentX + size.width > bounds.maxX {
                currentX = bounds.minX
                currentY += lineHeight + spacing
                lineHeight = 0
            }
            subview.place(
                at: CGPoint(x: currentX, y: currentY),
                proposal: ProposedViewSize(size)
            )
            currentX += size.width + spacing
            lineHeight = max(lineHeight, size.height)
        }
    }
}
