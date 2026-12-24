import AppKit
import SkyKit
import SwiftUI

struct LocalHostControlCard: View {
    @ObservedObject var hostModel: HostServiceModel
    var isActiveRole: Bool = false
    var onActivate: (() -> Void)? = nil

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

        SkyCard(padding: 18) {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .center, spacing: 12) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .fill(SkyPalette.subtleFill)
                            .frame(width: 38, height: 38)
                        Image(systemName: "desktopcomputer")
                            .font(.system(size: 17, weight: .medium))
                            .foregroundStyle(SkyPalette.primaryInk)
                    }

                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 7) {
                            Text(Host.current().localizedName ?? "이 Mac")
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundStyle(SkyPalette.primaryInk)

                            Text("로컬 호스트")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(SkyPalette.secondaryInk)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(SkyPalette.subtleFill))
                        }

                        HStack(spacing: 6) {
                            if let host {
                                SkyStatusDot(
                                    color: stateColor(host.hostState),
                                    size: 6.5,
                                    isPulsing: host.hostState == .starting || host.hostState == .stopping
                                )
                                Text(hostStateLabel(host.hostState))
                                    .font(.system(size: 12))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                                Text("·")
                                    .foregroundStyle(SkyPalette.tertiaryInk)
                                Text(host.hostState == .notRegistered ? "미등록" : registrationLabel(host.registration))
                                    .font(.system(size: 12))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                                if let daemon = host.daemon {
                                    Text("·")
                                        .foregroundStyle(SkyPalette.tertiaryInk)
                                    Text("PID \(daemon.process.pid)")
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(SkyPalette.tertiaryInk)
                                }
                            } else if hostModel.errorMessage != nil {
                                SkyStatusDot(color: SkyPalette.statusRed, size: 6.5)
                                Text("사용 불가")
                                    .font(.system(size: 12))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                            } else {
                                ProgressView()
                                    .controlSize(.small)
                            }
                        }
                    }

                    Spacer()

                    if isActiveRole {
                        Text("활성")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(SkyPalette.statusGreen)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(Capsule().fill(SkyPalette.statusGreen.opacity(0.14)))
                    } else if let onActivate {
                        Button("연결") {
                            onActivate()
                        }
                        .buttonStyle(SkyPillButtonStyle(prominent: true))
                    }
                }

                if let detail = host?.detail {
                    Text(detail)
                        .font(.system(size: 12))
                        .foregroundStyle(SkyPalette.statusRed)
                        .textSelection(.enabled)
                }

                if let recoveryDetail = host?.recoveryDetail {
                    Text(recoveryDetail)
                        .font(.system(size: 12))
                        .foregroundStyle(SkyPalette.statusRed)
                        .textSelection(.enabled)
                }

                if let errorMessage = hostModel.errorMessage {
                    Text(errorMessage)
                        .font(.system(size: 12))
                        .foregroundStyle(SkyPalette.statusRed)
                        .textSelection(.enabled)
                }

                SkyActionFlowLayout(spacing: 8) {
                    if host?.hostState == .startupFailed {
                        Button("서비스 복구") {
                            Task { await hostModel.perform(.recover) }
                        }
                        .buttonStyle(SkyPillButtonStyle(prominent: true))
                        .disabled(busy || !(host?.canRecover ?? false))
                    }

                    if host?.registration == .requiresApproval {
                        Button("로그인 항목 설정") {
                            Task { await hostModel.perform(.openSettings) }
                        }
                        .buttonStyle(SkyPillButtonStyle(prominent: true))
                        .disabled(busy)
                    }

                    Button(registration == .enabled ? "호스트 시작" : "서비스 등록") {
                        Task { await hostModel.perform(registration == .enabled ? .start : .register) }
                    }
                    .buttonStyle(SkyPillButtonStyle(prominent: !isStartOrRegisterDisabled))
                    .disabled(isStartOrRegisterDisabled)

                    Button("재시작") {
                        Task { await hostModel.perform(.restart) }
                    }
                    .buttonStyle(SkyPillButtonStyle())
                    .disabled(isRestartDisabled)

                    Button("호스트 중지") {
                        Task { await hostModel.perform(.stop) }
                    }
                    .buttonStyle(SkyPillButtonStyle())
                    .disabled(isStopDisabled)

                    Button("등록 해제") {
                        Task { await hostModel.perform(.unregister) }
                    }
                    .buttonStyle(SkyPillButtonStyle(destructive: true))
                    .disabled(isUnregisterDisabled)

                    Button {
                        Task { await hostModel.perform(.status) }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .buttonStyle(SkyPillButtonStyle())
                    .disabled(busy)
                    .help("새로고침")
                }
            }
        }
    }

    private func stateColor(_ state: HostState) -> Color {
        switch state {
        case .running:
            return SkyPalette.statusGreen
        case .starting, .stopping, .approvalRequired:
            return SkyPalette.statusAmber
        case .stopped, .notRegistered:
            return SkyPalette.tertiaryInk
        case .startupFailed, .connectionFailed, .conflict:
            return SkyPalette.statusRed
        }
    }

    private func hostStateLabel(_ state: HostState) -> String {
        switch state {
        case .notRegistered:
            return "미등록"
        case .approvalRequired:
            return "승인 대기"
        case .running:
            return "실행 중"
        case .starting:
            return "기동 중"
        case .stopping:
            return "정리 중"
        case .stopped:
            return "중지됨"
        case .startupFailed:
            return "기동 실패"
        case .connectionFailed:
            return "제어 연결 실패"
        case .conflict:
            return "설치 충돌"
        }
    }

    private func registrationLabel(_ registration: HostRegistration) -> String {
        switch registration {
        case .notRegistered:
            return "미등록"
        case .enabled:
            return "등록됨"
        case .requiresApproval:
            return "승인 필요"
        case .notFound:
            return "미발견"
        }
    }
}

struct HostSwitcherPopover: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @ObservedObject var hostModel: HostServiceModel
    let onDismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("호스트")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(SkyPalette.secondaryInk)
                .padding(.horizontal, 10)
                .padding(.top, 4)

            if SkyAppVariant.current.supportsLocalHost {
                hostOptionRow(
                    icon: "desktopcomputer",
                    title: Host.current().localizedName ?? "이 Mac",
                    subtitle: localSubtitle,
                    dotColor: localDotColor,
                    isSelected: model.role == .host
                ) {
                    model.activateLocalHost()
                    onDismiss()
                }
            }

            if !store.savedProfiles.isEmpty {
                if SkyAppVariant.current.supportsLocalHost {
                    Rectangle()
                        .fill(SkyPalette.hairline)
                        .frame(height: 1)
                        .padding(.vertical, 3)
                }

                ForEach(store.savedProfiles) { profile in
                    let isSelected = model.role == .remote && store.currentProfile?.id == profile.id
                    hostOptionRow(
                        icon: "network",
                        title: profile.hostname ?? profile.endpoint,
                        subtitle: profile.endpoint,
                        dotColor: isSelected ? model.connectionStatusColor : SkyPalette.tertiaryInk,
                        isSelected: isSelected
                    ) {
                        model.activateRemoteProfile(profile)
                        onDismiss()
                    }
                }
            }

            Rectangle()
                .fill(SkyPalette.hairline)
                .frame(height: 1)
                .padding(.vertical, 3)

            popoverActionRow(icon: "plus", title: "원격 호스트 연결") {
                onDismiss()
                model.openAddRemoteHost()
            }

            popoverActionRow(icon: "slider.horizontal.3", title: "호스트 및 연결 설정") {
                onDismiss()
                model.openSettings(.connections)
            }
        }
        .padding(8)
        .frame(width: 276)
        .background(SkyPalette.cardBackground)
    }

    private var localSubtitle: String {
        guard let state = hostModel.snapshot?.hostState else {
            return "로컬 호스트"
        }
        switch state {
        case .running:
            return "로컬 호스트 · 실행 중"
        case .stopped:
            return "로컬 호스트 · 중지됨"
        case .notRegistered:
            return "로컬 호스트 · 미등록"
        default:
            return "로컬 호스트"
        }
    }

    private var localDotColor: Color {
        if model.role == .host {
            return model.connectionStatusColor
        }
        if hostModel.snapshot?.hostState == .running {
            return SkyPalette.statusGreen
        }
        return SkyPalette.tertiaryInk
    }

    private func hostOptionRow(
        icon: String,
        title: String,
        subtitle: String,
        dotColor: Color,
        isSelected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: icon)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(SkyPalette.primaryInk)
                    .frame(width: 22)

                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 6) {
                        Text(title)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(SkyPalette.primaryInk)
                            .lineLimit(1)
                        SkyStatusDot(color: dotColor, size: 6)
                    }
                    Text(subtitle)
                        .font(.system(size: 11))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                Spacer(minLength: 4)

                if isSelected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(SkyPalette.primaryInk)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(isSelected ? SkyPalette.sidebarSelection : Color.clear)
            )
        }
        .buttonStyle(.plain)
    }

    private func popoverActionRow(
        icon: String,
        title: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: icon)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(SkyPalette.secondaryInk)
                    .frame(width: 22)
                Text(title)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(SkyPalette.primaryInk)
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
    }
}

struct AddRemoteHostSheet: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @Environment(\.dismiss) private var dismiss

    @State private var endpoint: String = SkyAppVariant.current.defaultEndpoint
    @State private var code: String = ""
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                Text("원격 호스트 연결")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(SkyPalette.primaryInk)
                Spacer()
                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .frame(width: 26, height: 26)
                        .background(Circle().fill(SkyPalette.subtleFill))
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
            }

            SkyCard(padding: 0) {
                VStack(spacing: 0) {
                    HStack(spacing: 12) {
                        Text("호스트 주소")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(SkyPalette.secondaryInk)
                            .frame(width: 84, alignment: .leading)
                        TextField("http://100.x.y.z:4815", text: $endpoint)
                            .textFieldStyle(.plain)
                            .font(.system(size: 13.5))
                            .autocorrectionDisabled()
                            .onChange(of: endpoint) { newValue in
                                tryParsePairingURI(newValue)
                            }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)

                    SkyCardDivider(leadingInset: 16)

                    HStack(spacing: 12) {
                        Text("페어링 코드")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(SkyPalette.secondaryInk)
                            .frame(width: 84, alignment: .leading)
                        TextField("XXXX-XXXX", text: $code)
                            .textFieldStyle(.plain)
                            .font(.system(size: 13.5, design: .monospaced))
                            .autocorrectionDisabled()
                            .onChange(of: code) { newValue in
                                tryParsePairingURI(newValue)
                            }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
            }

            if let errorMessage, !errorMessage.isEmpty {
                Text(errorMessage)
                    .font(.system(size: 12.5))
                    .foregroundStyle(SkyPalette.statusRed)
            }

            HStack {
                Spacer()
                Button("취소") {
                    dismiss()
                }
                .buttonStyle(SkyPillButtonStyle())
                .disabled(isSubmitting)

                Button {
                    Task { await submit() }
                } label: {
                    HStack(spacing: 6) {
                        if isSubmitting {
                            ProgressView()
                                .controlSize(.small)
                        }
                        Text("연결")
                    }
                }
                .buttonStyle(SkyPillButtonStyle(prominent: true))
                .disabled(isSubmitting || !canSubmit)
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(22)
        .frame(width: 440)
        .background(SkyPalette.settingsCanvasBackground)
    }

    private var canSubmit: Bool {
        !endpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func tryParsePairingURI(_ candidate: String) {
        let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("sky://pair") || trimmed.hasPrefix("{") else { return }
        if let parsed = try? PairingQRPayload.parse(trimmed) {
            endpoint = parsed.endpoint
            code = parsed.code
        }
    }

    private func submit() async {
        errorMessage = nil
        isSubmitting = true
        defer { isSubmitting = false }
        do {
            try await model.pairAndActivateRemoteHost(
                endpoint: endpoint.trimmingCharacters(in: .whitespacesAndNewlines),
                code: code.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

struct CopyableValueRow: View {
    let value: String
    var monospaced: Bool = true
    @State private var copied = false

    var body: some View {
        HStack(spacing: 10) {
            Text(value)
                .font(monospaced ? .system(size: 12.5, design: .monospaced) : .system(size: 13))
                .foregroundStyle(SkyPalette.primaryInk)
                .textSelection(.enabled)
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer()
            Button {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(value, forType: .string)
                copied = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                    copied = false
                }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(copied ? SkyPalette.statusGreen : SkyPalette.secondaryInk)
                    .frame(width: 26, height: 26)
                    .background(Circle().fill(SkyPalette.subtleFill))
            }
            .buttonStyle(.plain)
        }
    }
}
