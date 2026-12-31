import SkyKit
import SwiftUI

struct DesktopUpdateBanner: View {
    @ObservedObject var updater: SkyFleetUpdater
    @State private var isShowingPopover = false
    @State private var isHovering = false

    private var isInProgress: Bool {
        updater.machines.contains { $0.state.isInProgress }
    }

    private var hasFailure: Bool {
        updater.machines.contains { machine in
            if case .failed = machine.state { return true }
            return false
        }
    }

    private var title: String {
        if isInProgress {
            return "업데이트 중"
        }
        if hasFailure {
            return "업데이트 실패"
        }
        if !updater.needsAttention {
            return "업데이트 완료"
        }
        return "Sky \(updater.latestVersion ?? "") 업데이트"
    }

    private var iconName: String {
        if hasFailure {
            return "exclamationmark.circle"
        }
        return updater.needsAttention ? "arrow.down.circle" : "checkmark.circle"
    }

    var body: some View {
        if updater.needsAttention || isShowingPopover {
            Button {
                isShowingPopover.toggle()
            } label: {
                HStack(spacing: 8) {
                    Group {
                        if isInProgress {
                            ProgressView()
                                .controlSize(.mini)
                        } else {
                            Image(systemName: iconName)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(hasFailure ? SkyPalette.statusRed : SkyPalette.primaryInk)
                        }
                    }
                    .frame(width: 16)
                    Text(title)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(SkyPalette.primaryInk)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(isHovering ? SkyPalette.sidebarSelection : SkyPalette.subtleFill)
                )
                .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
            .buttonStyle(.plain)
            .onHover { isHovering = $0 }
            .popover(isPresented: $isShowingPopover, arrowEdge: .top) {
                DesktopUpdatePopover(updater: updater)
            }
            .padding(.horizontal, 12)
            .padding(.top, 10)
        }
    }
}

private struct DesktopUpdatePopover: View {
    @ObservedObject var updater: SkyFleetUpdater

    private var isRetry: Bool {
        let updatable = updater.machines.filter { $0.state.isUpdatable }
        return !updatable.isEmpty && updatable.allSatisfy { $0.state != .outdated }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Sky \(updater.latestVersion ?? "")")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(SkyPalette.primaryInk)

            VStack(alignment: .leading, spacing: 10) {
                ForEach(updater.machines) { machine in
                    UpdateMachineRow(machine: machine, latestVersion: updater.latestVersion)
                }
            }

            Button {
                Task {
                    await updater.updateAll()
                }
            } label: {
                Text(isRetry ? "다시 시도" : "모두 업데이트")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(SkyPillButtonStyle(prominent: true))
            .disabled(!updater.canUpdate)
        }
        .padding(14)
        .frame(width: 290)
        .background(SkyPalette.cardBackground)
        .task {
            await updater.refresh()
        }
    }
}

private struct UpdateMachineRow: View {
    let machine: SkyUpdateMachine
    let latestVersion: String?

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: machine.isLocal ? "desktopcomputer" : "network")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(SkyPalette.primaryInk)
                .frame(width: 20)
            VStack(alignment: .leading, spacing: 2) {
                Text(machine.name)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(SkyPalette.primaryInk)
                    .lineLimit(1)
                Text(detail)
                    .font(.system(size: 11.5))
                    .foregroundStyle(detailColor)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 4)
            if case .updating = machine.state {
                ProgressView()
                    .controlSize(.mini)
                    .padding(.top, 2)
            } else if machine.state == .upToDate {
                Image(systemName: "checkmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(SkyPalette.statusGreen)
                    .padding(.top, 2)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var detailColor: Color {
        if case .failed = machine.state {
            return SkyPalette.statusRed
        }
        return SkyPalette.secondaryInk
    }

    private var versionChange: String {
        "\(machine.version ?? "?") → \(latestVersion ?? "?")"
    }

    private var detail: String {
        switch machine.state {
        case .checking:
            return "확인 중"
        case .upToDate:
            return machine.version ?? "최신 버전"
        case .outdated:
            return machine.activeWorkCount > 0
                ? "\(versionChange) · 작업 \(machine.activeWorkCount)개 진행 중"
                : versionChange
        case .manualUpdateRequired:
            return "\(versionChange) · 직접 업데이트 필요"
        case .unreachable:
            return "연결 안 됨"
        case .unauthorized:
            return "다시 연결 필요"
        case .waiting:
            return "대기 중"
        case .updating(.downloading):
            return "다운로드 중"
        case .updating(.verifying):
            return "검증 중"
        case .updating(.installing):
            return "설치 중"
        case .updating:
            return machine.activeWorkCount > 0
                ? "작업 \(machine.activeWorkCount)개 마무리 중"
                : "다시 시작 중"
        case .failed(let failure):
            return Self.message(for: failure)
        }
    }

    private static func message(for failure: SkyUpdateFailure) -> String {
        switch failure.code {
        case "release_unavailable":
            return "릴리즈를 다운로드하지 못했습니다."
        case "verification_failed":
            return "다운로드한 앱의 검증에 실패했습니다."
        case "app_not_writable":
            return "앱이 설치된 폴더에 쓸 수 없습니다."
        case "update_in_progress":
            return "다른 업데이트가 진행 중입니다."
        case "update_unsupported":
            return "직접 업데이트해야 합니다."
        case "restart_failed":
            return "새 버전으로 다시 시작하지 못했습니다."
        case "restart_timeout":
            return "다시 시작한 뒤 연결되지 않았습니다."
        case "daemon_draining":
            return "호스트가 다시 시작하는 중입니다."
        case "connection_failed":
            return "호스트에 연결할 수 없습니다."
        case "unauthorized":
            return "호스트를 다시 연결해야 합니다."
        default:
            return failure.message.isEmpty ? "설치하지 못했습니다." : "설치하지 못했습니다. \(failure.message)"
        }
    }
}
