import SkyKit
import SwiftUI

struct DesktopRoutinesView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore

    @State private var isRefreshing = false

    var body: some View {
        ZStack(alignment: .top) {
            SkyPalette.settingsCanvasBackground
                .ignoresSafeArea()

            SkyScrollView(topIndicatorInset: 52, bottomIndicatorInset: 4) {
                VStack(alignment: .leading, spacing: 22) {
                    Color.clear
                        .frame(height: 52)

                    HStack {
                        Text("예약 · 루틴")
                            .font(.system(size: 26, weight: .bold))
                            .foregroundStyle(SkyPalette.primaryInk)
                            .padding(.horizontal, 4)

                        Spacer()

                        Button {
                            Task { await refreshAll() }
                        } label: {
                            if isRefreshing {
                                ProgressView()
                                    .controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.clockwise")
                            }
                        }
                        .buttonStyle(SkyPillButtonStyle())
                        .disabled(isRefreshing || !store.isConnected)
                        .help("새로고침")
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        SkySectionHeader(title: "백그라운드 작업 \(store.activeTasks.count)")

                        SkyCard {
                            if store.activeTasks.isEmpty {
                                HStack {
                                    Text("실행 중인 작업 없음")
                                        .font(.system(size: 13.5))
                                        .foregroundStyle(SkyPalette.secondaryInk)
                                    Spacer()
                                }
                                .padding(18)
                            } else {
                                ForEach(Array(store.activeTasks.enumerated()), id: \.element.id) { index, task in
                                    if index > 0 {
                                        SkyCardDivider(leadingInset: 18)
                                    }

                                    HStack(alignment: .center, spacing: 12) {
                                        taskStatusIcon(task.status)

                                        VStack(alignment: .leading, spacing: 4) {
                                            HStack(spacing: 6) {
                                                Text(task.title)
                                                    .font(.system(size: 13.5, weight: .semibold))
                                                    .foregroundStyle(SkyPalette.primaryInk)
                                                    .lineLimit(1)

                                                Text(taskStatusLabel(task.status))
                                                    .font(.system(size: 10.5, weight: .semibold))
                                                    .foregroundStyle(taskStatusColor(task.status))
                                                    .padding(.horizontal, 6.5)
                                                    .padding(.vertical, 2)
                                                    .background(
                                                        Capsule().fill(taskStatusColor(task.status).opacity(0.14))
                                                    )

                                                if let started = SkyFormatters.relativeTimestamp(fromMillis: task.startedAt) {
                                                    Text(started)
                                                        .font(.system(size: 11))
                                                        .foregroundStyle(SkyPalette.tertiaryInk)
                                                }
                                            }

                                            if let error = task.error?.trimmingCharacters(in: .whitespacesAndNewlines),
                                               !error.isEmpty {
                                                Text(error)
                                                    .font(.system(size: 12))
                                                    .foregroundStyle(SkyPalette.statusRed)
                                                    .lineLimit(2)
                                            } else if let summary = task.summary?.trimmingCharacters(in: .whitespacesAndNewlines),
                                                      !summary.isEmpty {
                                                Text(summary)
                                                    .font(.system(size: 12))
                                                    .foregroundStyle(SkyPalette.secondaryInk)
                                                    .lineLimit(2)
                                            }
                                        }

                                        Spacer(minLength: 8)

                                        if task.status == .running {
                                            Button("취소") {
                                                Task {
                                                    _ = await store.cancelBackgroundTask(task.id)
                                                }
                                            }
                                            .buttonStyle(SkyPillButtonStyle(destructive: true))
                                        }
                                    }
                                    .padding(.horizontal, 18)
                                    .padding(.vertical, 13)
                                }
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        SkySectionHeader(title: "예약 알림 \(store.scheduledJobs.count)")

                        SkyCard {
                            if store.scheduledJobs.isEmpty {
                                HStack {
                                    Text("예약된 알림 없음")
                                        .font(.system(size: 13.5))
                                        .foregroundStyle(SkyPalette.secondaryInk)
                                    Spacer()
                                }
                                .padding(18)
                            } else {
                                ForEach(Array(store.scheduledJobs.enumerated()), id: \.element.id) { index, job in
                                    if index > 0 {
                                        SkyCardDivider(leadingInset: 18)
                                    }

                                    HStack(alignment: .center, spacing: 12) {
                                        VStack(alignment: .leading, spacing: 4) {
                                            HStack(spacing: 6) {
                                                Text(job.title)
                                                    .font(.system(size: 13.5, weight: .semibold))
                                                    .foregroundStyle(SkyPalette.primaryInk)
                                                    .lineLimit(1)

                                                Text(job.kind == .cron ? "반복" : "1회")
                                                    .font(.system(size: 10.5, weight: .medium))
                                                    .foregroundStyle(SkyPalette.secondaryInk)
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 2)
                                                    .background(Capsule().fill(SkyPalette.subtleFill))

                                                Text(jobStatusLabel(job.status))
                                                    .font(.system(size: 10.5, weight: .semibold))
                                                    .foregroundStyle(jobStatusColor(job.status))
                                                    .padding(.horizontal, 6.5)
                                                    .padding(.vertical, 2)
                                                    .background(
                                                        Capsule().fill(jobStatusColor(job.status).opacity(0.14))
                                                    )
                                            }

                                            Text("\(job.nextRunAt) · \(job.timezone) · #\(job.runCount)")
                                                .font(.system(size: 11.5, design: .monospaced))
                                                .foregroundStyle(SkyPalette.secondaryInk)

                                            if let errorSummary = job.errorSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
                                               !errorSummary.isEmpty {
                                                Text(errorSummary)
                                                    .font(.system(size: 12))
                                                    .foregroundStyle(SkyPalette.statusRed)
                                                    .lineLimit(2)
                                            }
                                        }

                                        Spacer(minLength: 8)

                                        if job.status == .pending {
                                            Button("취소") {
                                                Task {
                                                    await store.cancelScheduledJob(job.id)
                                                }
                                            }
                                            .buttonStyle(SkyPillButtonStyle(destructive: true))
                                        }
                                    }
                                    .padding(.horizontal, 18)
                                    .padding(.vertical, 13)
                                }
                            }
                        }
                    }

                    Color.clear
                        .frame(height: 36)
                }
                .frame(maxWidth: 740)
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity)
            }

            HStack(spacing: 10) {
                if !model.isSidebarVisible {
                    Color.clear
                        .frame(width: 68, height: 1)
                }

                SkyFloatingCircleButton(
                    systemImage: "line.3.horizontal",
                    helpText: model.isSidebarVisible ? "사이드바 숨기기" : "사이드바 보기"
                ) {
                    model.toggleSidebar()
                }

                Spacer()

                SkyFloatingCircleButton(
                    systemImage: "rectangle.righthalf.inset.filled",
                    isActive: model.isSideChatSplitOpen,
                    helpText: "사이드챗 스플릿 (⌘J)",
                    disabled: !store.isConnected
                ) {
                    model.toggleQuickSideChatSplit()
                }

                SkyFloatingCircleButton(
                    systemImage: "sidebar.right",
                    isActive: model.rightPanelMode == .inspector,
                    helpText: "인스펙터 (⌘I)",
                    disabled: !store.isConnected
                ) {
                    model.toggleInspector()
                }
            }
            .padding(.horizontal, 18)
            .padding(.top, 14)
        }
        .task {
            await refreshAll()
        }
    }

    private func refreshAll() async {
        guard store.isConnected else { return }
        isRefreshing = true
        await store.refreshBackgroundTasks()
        await store.refreshScheduledJobs()
        isRefreshing = false
    }

    @ViewBuilder
    private func taskStatusIcon(_ status: BackgroundTaskStatus) -> some View {
        switch status {
        case .running:
            ProgressView()
                .controlSize(.small)
                .frame(width: 18, height: 18)
        case .completed:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 16))
                .foregroundStyle(SkyPalette.statusGreen)
        case .failed:
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 16))
                .foregroundStyle(SkyPalette.statusRed)
        case .cancelled:
            Image(systemName: "slash.circle")
                .font(.system(size: 16))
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
