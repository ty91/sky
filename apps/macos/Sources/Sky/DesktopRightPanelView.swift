import SkyKit
import SwiftUI

struct DesktopRightPanelView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @ObservedObject var hostModel: HostServiceModel
    let mode: DesktopRightPanelMode

    var body: some View {
        Group {
            switch mode {
            case .sideChat(let id):
                DesktopChatView(
                    model: model,
                    store: store,
                    hostModel: hostModel,
                    target: .sideChat(id),
                    isSplitPane: true
                )
            case .sideChatDraft(let parentMessageId, let parentPreview):
                DesktopChatView(
                    model: model,
                    store: store,
                    hostModel: hostModel,
                    target: .sideChatDraft(
                        parentMessageId: parentMessageId,
                        parentPreview: parentPreview
                    ),
                    isSplitPane: true
                )
            case .inspector:
                DesktopInspectorView(
                    model: model,
                    store: store
                )
            }
        }
    }
}

private struct DesktopInspectorView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore

    @State private var isRollingOver = false

    private var activeSegment: ActiveSegmentSummary? {
        store.mainConversation?.activeSegment
    }

    private var backendLabel: String {
        guard let backend = store.daemonStatus?.agent.backend else {
            return "-"
        }
        switch backend {
        case .claudeAgentSDK:
            return "Claude Agent SDK"
        case .pi:
            return "Pi"
        }
    }

    private var modelLabel: String {
        SkyFormatters.shortModelName(store.daemonStatus?.agent.model)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text("인스펙터")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(SkyPalette.primaryInk)

                Spacer()

                Button {
                    Task {
                        await store.refreshBackgroundTasks()
                        await store.refreshScheduledJobs()
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .frame(width: 28, height: 28)
                        .background(Circle().fill(SkyPalette.subtleFill))
                }
                .buttonStyle(.plain)
                .disabled(!store.isConnected)
                .help("새로고침")

                Button {
                    model.closeRightPanel()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .frame(width: 28, height: 28)
                        .background(Circle().fill(SkyPalette.subtleFill))
                }
                .buttonStyle(.plain)
                .help("닫기")
            }
            .padding(.horizontal, 14)
            .padding(.top, 14)
            .padding(.bottom, 10)
            .background(SkyPalette.settingsCanvasBackground)

            Rectangle()
                .fill(SkyPalette.hairline)
                .frame(height: 1)

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    hostBackendCard
                    activeSegmentCard
                    backgroundTasksCard
                    scheduledRemindersCard
                }
                .padding(14)
            }
            .background(SkyPalette.settingsCanvasBackground)
        }
        .task {
            guard store.isConnected else { return }
            await store.refreshBackgroundTasks()
            await store.refreshScheduledJobs()
        }
    }

    private var hostBackendCard: some View {
        VStack(alignment: .leading, spacing: 7) {
            SkySectionHeader(title: "호스트 · 백엔드")
            SkyCard(padding: 14) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        SkyStatusDot(
                            color: model.connectionStatusColor,
                            size: 7,
                            isPulsing: store.connectionState == .connecting
                        )
                        Text(model.activeHostDisplayName)
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(SkyPalette.primaryInk)
                            .lineLimit(1)
                        Spacer()
                        Text(model.connectionStatusLabel)
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(model.connectionStatusColor)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2.5)
                            .background(Capsule().fill(model.connectionStatusColor.opacity(0.14)))
                    }

                    Rectangle()
                        .fill(SkyPalette.hairline)
                        .frame(height: 1)

                    inspectorKeyValue("백엔드", value: backendLabel)
                    inspectorKeyValue("모델", value: modelLabel)
                    if let activeWork = store.daemonStatus?.activeWorkCount, activeWork > 0 {
                        inspectorKeyValue("진행 작업", value: "\(activeWork)")
                    }
                }
            }
        }
    }

    private var activeSegmentCard: some View {
        VStack(alignment: .leading, spacing: 7) {
            SkySectionHeader(title: "활성 세그먼트")
            SkyCard(padding: 14) {
                VStack(alignment: .leading, spacing: 12) {
                    if let segment = activeSegment {
                        HStack {
                            Text("세그먼트 #\(segment.segmentIndex)")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(SkyPalette.primaryInk)
                            Spacer()
                            Text("\(segment.turnCount)턴")
                                .font(.system(size: 11.5, weight: .semibold, design: .rounded))
                                .foregroundStyle(SkyPalette.secondaryInk)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(SkyPalette.subtleFill))
                        }

                        let contextCapacity = 200_000.0
                        let contextRatio = min(1.0, max(0.0, Double(segment.lastInputTokens) / contextCapacity))
                        VStack(alignment: .leading, spacing: 5) {
                            HStack {
                                Text("컨텍스트")
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                                Spacer()
                                Text("\(SkyFormatters.tokenCount(segment.lastInputTokens)) / 200K")
                                    .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                    .foregroundStyle(SkyPalette.primaryInk)
                            }
                            InspectorGaugeBar(
                                value: contextRatio,
                                tint: contextRatio > 0.8 ? SkyPalette.statusAmber : SkyPalette.primaryInk
                            )
                        }

                        let hitRate = segment.cacheHitRate ?? 0
                        VStack(alignment: .leading, spacing: 5) {
                            HStack {
                                Text("캐시 적중률")
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                                Spacer()
                                Text(segment.cacheHitRate != nil ? "\(Int((hitRate * 100).rounded()))%" : "-")
                                    .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                    .foregroundStyle(SkyPalette.primaryInk)
                            }
                            InspectorGaugeBar(
                                value: min(1.0, max(0.0, hitRate)),
                                tint: SkyPalette.statusGreen
                            )
                        }

                        if let lastTurn = SkyFormatters.relativeTimestamp(fromMillis: segment.lastTurnAt) {
                            inspectorKeyValue("최근 턴", value: lastTurn)
                        }
                    } else {
                        Text("활성 세그먼트 없음")
                            .font(.system(size: 12.5))
                            .foregroundStyle(SkyPalette.secondaryInk)
                    }

                    Button {
                        guard !isRollingOver else { return }
                        isRollingOver = true
                        Task {
                            _ = await store.rolloverMainSegment()
                            isRollingOver = false
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if isRollingOver {
                                ProgressView()
                                    .controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.triangle.2.circlepath")
                                    .font(.system(size: 11, weight: .semibold))
                            }
                            Text("새 세그먼트로 넘기기")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(SkyPillButtonStyle())
                    .disabled(!store.isConnected || isRollingOver || activeSegment == nil)
                }
            }
        }
    }

    private var backgroundTasksCard: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                SkySectionHeader(title: "백그라운드 작업 \(store.activeTasks.count)")
                Spacer()
            }

            SkyCard {
                if store.activeTasks.isEmpty {
                    Text("실행 중인 작업 없음")
                        .font(.system(size: 12.5))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .padding(14)
                } else {
                    ForEach(Array(store.activeTasks.prefix(8).enumerated()), id: \.element.id) { index, task in
                        if index > 0 {
                            SkyCardDivider(leadingInset: 14)
                        }
                        HStack(alignment: .center, spacing: 10) {
                            taskStatusIcon(task.status)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(task.title)
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundStyle(SkyPalette.primaryInk)
                                    .lineLimit(1)

                                HStack(spacing: 5) {
                                    Text(taskStatusLabel(task.status))
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundStyle(taskStatusColor(task.status))
                                    if let started = SkyFormatters.relativeTimestamp(fromMillis: task.startedAt) {
                                        Text("· \(started)")
                                            .font(.system(size: 11))
                                            .foregroundStyle(SkyPalette.tertiaryInk)
                                    }
                                }
                            }

                            Spacer(minLength: 4)

                            if task.status == .running {
                                Button("취소") {
                                    Task {
                                        _ = await store.cancelBackgroundTask(task.id)
                                    }
                                }
                                .buttonStyle(SkyPillButtonStyle(destructive: true))
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                    }
                }
            }
        }
    }

    private var scheduledRemindersCard: some View {
        VStack(alignment: .leading, spacing: 7) {
            SkySectionHeader(title: "예약 알림 \(store.scheduledJobs.count)")

            SkyCard {
                if store.scheduledJobs.isEmpty {
                    Text("예약된 알림 없음")
                        .font(.system(size: 12.5))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .padding(14)
                } else {
                    ForEach(Array(store.scheduledJobs.prefix(8).enumerated()), id: \.element.id) { index, job in
                        if index > 0 {
                            SkyCardDivider(leadingInset: 14)
                        }
                        HStack(alignment: .center, spacing: 10) {
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 5) {
                                    Text(job.title)
                                        .font(.system(size: 12.5, weight: .semibold))
                                        .foregroundStyle(SkyPalette.primaryInk)
                                        .lineLimit(1)
                                    Text(job.kind == .cron ? "반복" : "1회")
                                        .font(.system(size: 10, weight: .medium))
                                        .foregroundStyle(SkyPalette.secondaryInk)
                                        .padding(.horizontal, 5.5)
                                        .padding(.vertical, 1.5)
                                        .background(Capsule().fill(SkyPalette.subtleFill))
                                }

                                Text(job.nextRunAt)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                                    .lineLimit(1)
                            }

                            Spacer(minLength: 4)

                            if job.status == .pending {
                                Button("취소") {
                                    Task {
                                        await store.cancelScheduledJob(job.id)
                                    }
                                }
                                .buttonStyle(SkyPillButtonStyle(destructive: true))
                            } else {
                                Text(jobStatusLabel(job.status))
                                    .font(.system(size: 10.5, weight: .semibold))
                                    .foregroundStyle(jobStatusColor(job.status))
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                    }
                }
            }
        }
    }

    private func inspectorKeyValue(_ label: String, value: String) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(SkyPalette.secondaryInk)
            Spacer()
            Text(value)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(SkyPalette.primaryInk)
                .lineLimit(1)
        }
    }

    @ViewBuilder
    private func taskStatusIcon(_ status: BackgroundTaskStatus) -> some View {
        switch status {
        case .running:
            ProgressView()
                .controlSize(.mini)
                .frame(width: 14, height: 14)
        case .completed:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 13))
                .foregroundStyle(SkyPalette.statusGreen)
        case .failed:
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 13))
                .foregroundStyle(SkyPalette.statusRed)
        case .cancelled:
            Image(systemName: "slash.circle")
                .font(.system(size: 13))
                .foregroundStyle(SkyPalette.tertiaryInk)
        }
    }

    private func taskStatusLabel(_ status: BackgroundTaskStatus) -> String {
        switch status {
        case .running:
            return "실행 중"
        case .completed:
            return "완료"
        case .failed:
            return "실패"
        case .cancelled:
            return "취소됨"
        }
    }

    private func taskStatusColor(_ status: BackgroundTaskStatus) -> Color {
        switch status {
        case .running:
            return SkyPalette.statusAmber
        case .completed:
            return SkyPalette.statusGreen
        case .failed:
            return SkyPalette.statusRed
        case .cancelled:
            return SkyPalette.tertiaryInk
        }
    }

    private func jobStatusLabel(_ status: ScheduledJobStatus) -> String {
        switch status {
        case .pending:
            return "대기"
        case .running:
            return "실행 중"
        case .done:
            return "완료"
        case .cancelled:
            return "취소됨"
        case .failed:
            return "실패"
        }
    }

    private func jobStatusColor(_ status: ScheduledJobStatus) -> Color {
        switch status {
        case .pending:
            return SkyPalette.primaryInk
        case .running:
            return SkyPalette.statusAmber
        case .done:
            return SkyPalette.statusGreen
        case .cancelled:
            return SkyPalette.tertiaryInk
        case .failed:
            return SkyPalette.statusRed
        }
    }
}

private struct InspectorGaugeBar: View {
    let value: Double
    let tint: Color

    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .leading) {
                Capsule(style: .continuous)
                    .fill(SkyPalette.subtleFill)

                Capsule(style: .continuous)
                    .fill(tint)
                    .frame(width: max(value > 0 ? 4 : 0, geometry.size.width * value))
            }
        }
        .frame(height: 6)
    }
}
