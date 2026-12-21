import SkyKit
import SwiftUI

private enum MemorySectionTab: String, CaseIterable, Identifiable {
    case working
    case core
    case daily
    case periodic

    var id: String { rawValue }

    var title: String {
        switch self {
        case .working:
            return "작업 기억"
        case .core:
            return "핵심 기억"
        case .daily:
            return "일간"
        case .periodic:
            return "주간 · 월간"
        }
    }
}

struct DesktopMemoryView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore

    @State private var selectedTab: MemorySectionTab = .working
    @State private var selectedEpisodePath: String?
    @State private var isLoadingOverview = false
    @State private var isLoadingDocument = false

    private var overview: WorkspaceMemoryOverview? {
        store.memoryOverview
    }

    private var activeEpisodes: [MemoryEpisodeSummary] {
        guard let overview else { return [] }
        switch selectedTab {
        case .daily:
            return overview.dailyEpisodes
        case .periodic:
            return overview.weeklyEpisodes + overview.monthlyEpisodes
        case .working, .core:
            return []
        }
    }

    private var activeDocument: MemoryDocumentSnapshot? {
        guard let overview else { return nil }
        switch selectedTab {
        case .working:
            return overview.workingState
        case .core:
            return overview.coreMemory
        case .daily, .periodic:
            if let path = selectedEpisodePath,
               let opened = store.openedMemoryDocument,
               opened.relativePath == path {
                return opened
            }
            return nil
        }
    }

    var body: some View {
        ZStack(alignment: .top) {
            SkyPalette.settingsCanvasBackground
                .ignoresSafeArea()

            VStack(spacing: 0) {
                Color.clear
                    .frame(height: 58)

                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 8) {
                        ForEach(MemorySectionTab.allCases) { tab in
                            Button(tabTitle(for: tab)) {
                                selectedTab = tab
                            }
                            .buttonStyle(SkyPillButtonStyle(prominent: selectedTab == tab))
                        }

                        Spacer()

                        Button {
                            Task { await refreshAll() }
                        } label: {
                            if isLoadingOverview {
                                ProgressView()
                                    .controlSize(.mini)
                            } else {
                                Image(systemName: "arrow.clockwise")
                            }
                        }
                        .buttonStyle(SkyPillButtonStyle())
                        .disabled(isLoadingOverview || !store.isConnected)
                        .help("새로고침")
                    }

                    if overview == nil {
                        SkyCard(padding: 24) {
                            HStack {
                                Spacer()
                                if isLoadingOverview {
                                    ProgressView()
                                        .controlSize(.small)
                                } else {
                                    Text("기억 데이터 없음")
                                        .font(.system(size: 13.5))
                                        .foregroundStyle(SkyPalette.secondaryInk)
                                }
                                Spacer()
                            }
                        }
                        Spacer()
                    } else if selectedTab == .working || selectedTab == .core {
                        SkyScrollView(topIndicatorInset: 4, bottomIndicatorInset: 4) {
                            documentCard(activeDocument)
                                .padding(.bottom, 28)
                        }
                    } else {
                        episodesWorkspace
                    }
                }
                .frame(maxWidth: 880)
                .padding(.horizontal, 28)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            }

            topBar
        }
        .task {
            await refreshAll()
        }
        .onChange(of: selectedTab) { _ in
            selectDefaultEpisodeIfNeeded()
        }
    }

    private var topBar: some View {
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

            Text("기억")
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(SkyPalette.primaryInk)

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

    private var episodesWorkspace: some View {
        Group {
            if activeEpisodes.isEmpty {
                SkyCard(padding: 20) {
                    Text("기록 없음")
                        .font(.system(size: 13.5))
                        .foregroundStyle(SkyPalette.secondaryInk)
                }
                Spacer()
            } else {
                HStack(alignment: .top, spacing: 14) {
                    SkyScrollView(topIndicatorInset: 4, bottomIndicatorInset: 4) {
                        LazyVStack(alignment: .leading, spacing: 6) {
                            if selectedTab == .periodic, let overview {
                                if !overview.weeklyEpisodes.isEmpty {
                                    SkySectionHeader(title: "주간 \(overview.weeklyEpisodes.count)")
                                        .padding(.top, 2)
                                    ForEach(overview.weeklyEpisodes) { episode in
                                        episodeRow(episode)
                                    }
                                }
                                if !overview.monthlyEpisodes.isEmpty {
                                    SkySectionHeader(title: "월간 \(overview.monthlyEpisodes.count)")
                                        .padding(.top, overview.weeklyEpisodes.isEmpty ? 2 : 10)
                                    ForEach(overview.monthlyEpisodes) { episode in
                                        episodeRow(episode)
                                    }
                                }
                            } else {
                                ForEach(activeEpisodes) { episode in
                                    episodeRow(episode)
                                }
                            }
                        }
                        .padding(.bottom, 28)
                    }
                    .frame(width: 244)

                    SkyScrollView(topIndicatorInset: 4, bottomIndicatorInset: 4) {
                        if isLoadingDocument {
                            SkyCard(padding: 24) {
                                HStack {
                                    Spacer()
                                    ProgressView()
                                        .controlSize(.small)
                                    Spacer()
                                }
                            }
                        } else {
                            documentCard(activeDocument)
                        }
                    }
                    .padding(.bottom, 28)
                    .frame(maxWidth: .infinity)
                }
            }
        }
    }

    private func episodeRow(_ episode: MemoryEpisodeSummary) -> some View {
        let isSelected = selectedEpisodePath == episode.relativePath
        return Button {
            selectEpisode(episode)
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(episode.title)
                        .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
                        .foregroundStyle(SkyPalette.primaryInk)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(episode.date)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(SkyPalette.tertiaryInk)
                }

                if !episode.preview.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(episode.preview)
                        .font(.system(size: 11.5))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .lineLimit(2)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .fill(isSelected ? SkyPalette.cardBackground : SkyPalette.subtleFill.opacity(0.6))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .strokeBorder(
                        isSelected ? SkyPalette.primaryInk.opacity(0.22) : SkyPalette.cardBorder,
                        lineWidth: 1
                    )
            )
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func documentCard(_ document: MemoryDocumentSnapshot?) -> some View {
        SkyCard(padding: 20) {
            if let document {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 8) {
                        Text(document.relativePath)
                            .font(.system(size: 13, weight: .semibold, design: .monospaced))
                            .foregroundStyle(SkyPalette.primaryInk)
                            .lineLimit(1)
                            .truncationMode(.middle)

                        Spacer()

                        if let sizeBytes = document.sizeBytes {
                            Text(SkyFormatters.byteSize(sizeBytes))
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(SkyPalette.tertiaryInk)
                        }

                        Text(statusLabel(document.status))
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(statusColor(document.status))
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2.5)
                            .background(Capsule().fill(statusColor(document.status).opacity(0.14)))
                    }

                    Rectangle()
                        .fill(SkyPalette.hairline)
                        .frame(height: 1)

                    if let content = document.content?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !content.isEmpty {
                        SkyMarkdownContentView(source: content)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        Text("비어 있음")
                            .font(.system(size: 13))
                            .foregroundStyle(SkyPalette.secondaryInk)
                    }
                }
            } else {
                Text("문서를 선택하세요")
                    .font(.system(size: 13))
                    .foregroundStyle(SkyPalette.secondaryInk)
            }
        }
    }

    private func tabTitle(for tab: MemorySectionTab) -> String {
        guard let overview else { return tab.title }
        switch tab {
        case .working, .core:
            return tab.title
        case .daily:
            return overview.dailyEpisodes.isEmpty ? tab.title : "\(tab.title) \(overview.dailyEpisodes.count)"
        case .periodic:
            let total = overview.weeklyEpisodes.count + overview.monthlyEpisodes.count
            return total == 0 ? tab.title : "\(tab.title) \(total)"
        }
    }

    private func refreshAll() async {
        guard store.isConnected else { return }
        isLoadingOverview = true
        await store.refreshMemoryOverview()
        isLoadingOverview = false
        selectDefaultEpisodeIfNeeded()
    }

    private func selectDefaultEpisodeIfNeeded() {
        guard selectedTab == .daily || selectedTab == .periodic else { return }
        if let current = selectedEpisodePath,
           activeEpisodes.contains(where: { $0.relativePath == current }) {
            return
        }
        if let first = activeEpisodes.first {
            selectEpisode(first)
        } else {
            selectedEpisodePath = nil
        }
    }

    private func selectEpisode(_ episode: MemoryEpisodeSummary) {
        selectedEpisodePath = episode.relativePath
        isLoadingDocument = true
        Task {
            _ = await store.loadMemoryFile(path: episode.relativePath)
            isLoadingDocument = false
        }
    }

    private func statusLabel(_ status: MemoryDocumentStatus) -> String {
        switch status {
        case .available:
            return "사용 가능"
        case .missing:
            return "없음"
        case .unreadable:
            return "읽기 불가"
        case .tooLarge:
            return "크기 초과"
        }
    }

    private func statusColor(_ status: MemoryDocumentStatus) -> Color {
        switch status {
        case .available:
            return SkyPalette.statusGreen
        case .missing:
            return SkyPalette.secondaryInk
        case .unreadable, .tooLarge:
            return SkyPalette.statusAmber
        }
    }
}
