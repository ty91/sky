import SkyKit
import SwiftUI

struct MobileRoutinesView: View {
    @ObservedObject var store: SkyAppStore
    @State private var isRollingOver = false
    @State private var isShowingRolloverConfirmation = false
    @State private var cancellingTaskIds: Set<String> = []
    @State private var cancellingJobIds: Set<String> = []

    private var activeSegment: ActiveSegmentSummary? {
        store.mainConversation?.activeSegment
    }

    var body: some View {
        List {
            Section("메인 세그먼트") {
                if let segment = activeSegment {
                    let contextCapacity = 200_000.0
                    let contextRatio = min(1.0, max(0.0, Double(segment.lastInputTokens) / contextCapacity))
                    let hitRate = segment.cacheHitRate ?? 0

                    LabeledContent("세그먼트", value: "#\(segment.segmentIndex)")
                    LabeledContent("턴", value: "\(segment.turnCount)")

                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("컨텍스트")
                            Spacer()
                            Text("\(SkyUIFormatters.tokenCount(segment.lastInputTokens)) / 200K")
                                .font(.subheadline.monospaced())
                                .foregroundStyle(.secondary)
                        }
                        MobileGaugeBar(
                            value: contextRatio,
                            tint: contextRatio > 0.8 ? SkyPalette.statusAmber : SkyPalette.primaryInk
                        )
                    }
                    .padding(.vertical, 2)

                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("캐시 적중률")
                            Spacer()
                            Text(formattedCacheHitRate(segment.cacheHitRate))
                                .font(.subheadline.monospaced())
                                .foregroundStyle(.secondary)
                        }
                        MobileGaugeBar(
                            value: min(1.0, max(0.0, hitRate)),
                            tint: SkyPalette.statusGreen
                        )
                    }
                    .padding(.vertical, 2)

                    if segment.lastCacheReadTokens > 0 || segment.lastCacheWriteTokens > 0 {
                        LabeledContent(
                            "캐시 읽기 / 쓰기",
                            value: "\(formattedNumber(segment.lastCacheReadTokens)) / \(formattedNumber(segment.lastCacheWriteTokens))"
                        )
                    }

                    if let lastTurn = formatRelativeMillis(segment.lastTurnAt) {
                        LabeledContent("최근 턴", value: lastTurn)
                    }

                    if let started = formatRelativeMillis(segment.startedAt) {
                        LabeledContent("시작", value: started)
                    }
                } else {
                    LabeledContent("상태", value: "활성 세그먼트 없음")
                }

                Button {
                    isShowingRolloverConfirmation = true
                } label: {
                    HStack {
                        Label("새 세그먼트로 넘기기", systemImage: "arrow.triangle.2.circlepath")
                        Spacer()
                        if isRollingOver {
                            ProgressView()
                                .controlSize(.small)
                        }
                    }
                }
                .disabled(!store.isConnected || isRollingOver || activeSegment == nil)
            }

            Section("백그라운드 작업") {
                if store.activeTasks.isEmpty {
                    Text("작업 없음")
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(store.activeTasks) { task in
                        backgroundTaskRow(task)
                    }
                }
            }

            Section("예약된 리마인더") {
                if store.scheduledJobs.isEmpty {
                    Text("예약 없음")
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(store.scheduledJobs) { job in
                        scheduledJobRow(job)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("예약 · 루틴")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Button {
                    Task {
                        await reloadAll()
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
            }
        }
        .refreshable {
            await reloadAll()
        }
        .task {
            await reloadAll()
        }
        .confirmationDialog("새 세그먼트로 넘기기", isPresented: $isShowingRolloverConfirmation) {
            Button("새 세그먼트로 넘기기") {
                Task {
                    await triggerRollover()
                }
            }
            Button("취소", role: .cancel) {}
        }
    }

    private func backgroundTaskRow(_ task: BackgroundTaskSummary) -> some View {
        HStack(alignment: .top, spacing: 10) {
            taskStatusIcon(task.status)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(task.title)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(2)

                    Spacer(minLength: 4)

                    Text(taskStatusLabel(task.status))
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(taskStatusColor(task.status).opacity(0.16)))
                        .foregroundStyle(taskStatusColor(task.status))
                }

                if let error = task.error, !error.isEmpty {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(SkyPalette.statusRed)
                        .lineLimit(2)
                } else if let summary = task.summary, !summary.isEmpty {
                    Text(summary)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }

                if let started = formatRelativeMillis(task.startedAt) {
                    Text(started)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }

            if task.status == .running {
                Button("취소", role: .destructive) {
                    Task {
                        await cancelTask(task.id)
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(cancellingTaskIds.contains(task.id))
            }
        }
        .padding(.vertical, 2)
    }

    private func scheduledJobRow(_ job: ScheduledJobSummary) -> some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(job.title)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)

                    Text(job.kind == .cron ? "반복" : "1회")
                        .font(.caption2)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Color.secondary.opacity(0.15)))

                    Text(jobStatusLabel(job.status))
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(jobStatusColor(job.status).opacity(0.18)))
                        .foregroundStyle(jobStatusColor(job.status))
                }

                Text("\(job.nextRunAt) · \(job.timezone) · #\(job.runCount)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                if let error = job.errorSummary, !error.isEmpty {
                    Text(error)
                        .font(.caption2)
                        .foregroundStyle(SkyPalette.statusRed)
                        .lineLimit(2)
                }
            }

            Spacer(minLength: 4)

            if job.status == .pending {
                Button("취소", role: .destructive) {
                    Task {
                        await cancelJob(job.id)
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(cancellingJobIds.contains(job.id))
            }
        }
        .padding(.vertical, 2)
    }

    private func reloadAll() async {
        async let tasks: Void = store.refreshBackgroundTasks()
        async let jobs: Void = store.refreshScheduledJobs()
        _ = await (tasks, jobs)
    }

    private func triggerRollover() async {
        isRollingOver = true
        defer { isRollingOver = false }
        _ = await store.rolloverMainSegment(reason: "manual")
    }

    private func cancelTask(_ taskId: String) async {
        cancellingTaskIds.insert(taskId)
        defer { cancellingTaskIds.remove(taskId) }
        if await store.cancelBackgroundTask(taskId) {
            await store.refreshBackgroundTasks()
        }
    }

    private func cancelJob(_ jobId: String) async {
        cancellingJobIds.insert(jobId)
        defer { cancellingJobIds.remove(jobId) }
        await store.cancelScheduledJob(jobId)
    }

    private func formattedNumber(_ value: Int) -> String {
        NumberFormatter.localizedString(from: NSNumber(value: value), number: .decimal)
    }

    private func formattedCacheHitRate(_ rate: Double?) -> String {
        guard let rate else { return "-" }
        return "\(Int((rate * 100).rounded()))%"
    }

    @ViewBuilder
    private func taskStatusIcon(_ status: BackgroundTaskStatus) -> some View {
        switch status {
        case .running:
            ProgressView()
                .controlSize(.small)
                .frame(width: 16, height: 16)
        case .completed:
            Image(systemName: "checkmark.circle.fill")
                .font(.subheadline)
                .foregroundStyle(SkyPalette.statusGreen)
        case .failed:
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.subheadline)
                .foregroundStyle(SkyPalette.statusRed)
        case .cancelled:
            Image(systemName: "slash.circle")
                .font(.subheadline)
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

private struct MobileGaugeBar: View {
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
