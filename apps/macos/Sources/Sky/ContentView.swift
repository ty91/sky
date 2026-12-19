import SkyHostMacOSFFI
import SkyKit
import SwiftUI

struct ContentView: View {
    @StateObject private var hostModel = HostServiceModel()
    @StateObject private var connectionModel = SkyConnectionModel(secretStore: KeychainSecretStore())

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                header
                hostSection
                GroupBox {
                    ConnectionPanelView(model: connectionModel)
                }
                buildInfoSection
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var header: some View {
        HStack(spacing: 14) {
            Text("S")
                .font(.system(size: 28, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 48, height: 48)
                .background(Color.accentColor, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .accessibilityHidden(true)
            Text("Sky")
                .font(.largeTitle.weight(.bold))
        }
    }

    private var hostSection: some View {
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

        return GroupBox {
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

                ActionFlowLayout(spacing: 8) {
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

    private var buildInfoSection: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 6) {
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
                    Text("빌드 정보 불러오는 중")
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

private struct ActionFlowLayout: Layout {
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
