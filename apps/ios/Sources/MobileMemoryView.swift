import SkyKit
import SwiftUI

struct MobileMemoryView: View {
    @ObservedObject var store: SkyAppStore
    @State private var isLoading = false

    private var overview: WorkspaceMemoryOverview? {
        store.memoryOverview
    }

    var body: some View {
        Group {
            if let overview {
                List {
                    Section("작업 기억 (L2)") {
                        memoryDocumentLink(
                            title: "_working.md",
                            snapshot: overview.workingState
                        )
                    }

                    Section("핵심 기억") {
                        memoryDocumentLink(
                            title: "MEMORY.md",
                            snapshot: overview.coreMemory
                        )
                    }

                    Section("일간 에피소드 (L3)") {
                        if overview.dailyEpisodes.isEmpty {
                            Text("항목 없음")
                                .foregroundStyle(.secondary)
                        } else {
                            ForEach(overview.dailyEpisodes) { episode in
                                episodeLink(episode)
                            }
                        }
                    }

                    if !overview.weeklyEpisodes.isEmpty {
                        Section("주간 에피소드 (L4)") {
                            ForEach(overview.weeklyEpisodes) { episode in
                                episodeLink(episode)
                            }
                        }
                    }

                    if !overview.monthlyEpisodes.isEmpty {
                        Section("월간 에피소드 (L4)") {
                            ForEach(overview.monthlyEpisodes) { episode in
                                episodeLink(episode)
                            }
                        }
                    }
                }
                .listStyle(.insetGrouped)
            } else if isLoading {
                ProgressView()
            } else {
                Text("항목 없음")
                    .foregroundStyle(.secondary)
            }
        }
        .navigationTitle("기억")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Button {
                    Task {
                        await reload()
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .disabled(isLoading)
            }
        }
        .refreshable {
            await reload()
        }
        .task {
            await reload()
        }
    }

    private func memoryDocumentLink(title: String, snapshot: MemoryDocumentSnapshot) -> some View {
        NavigationLink {
            MobileMemoryDocumentView(
                store: store,
                relativePath: snapshot.relativePath,
                title: title,
                initialSnapshot: snapshot
            )
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Image(systemName: "doc.text")
                        .foregroundStyle(.secondary)
                    Text(title)
                        .font(.subheadline.weight(.medium))
                    Spacer()
                    statusBadge(snapshot.status)
                }

                if let meta = formatMetadata(sizeBytes: snapshot.sizeBytes, modifiedAt: snapshot.modifiedAt) {
                    Text(meta)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 2)
        }
    }

    private func episodeLink(_ episode: MemoryEpisodeSummary) -> some View {
        NavigationLink {
            MobileMemoryDocumentView(
                store: store,
                relativePath: episode.relativePath,
                title: episode.title.isEmpty ? episode.date : episode.title,
                initialSnapshot: nil
            )
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(episode.title.isEmpty ? episode.key : episode.title)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)
                    Spacer()
                    Text(episode.date)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }

                if !episode.preview.isEmpty {
                    Text(episode.preview)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }
            .padding(.vertical, 2)
        }
    }

    private func statusBadge(_ status: MemoryDocumentStatus) -> some View {
        Text(statusLabel(status))
            .font(.caption2.weight(.medium))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Capsule().fill(statusColor(status).opacity(0.16)))
            .foregroundStyle(statusColor(status))
    }

    private func statusLabel(_ status: MemoryDocumentStatus) -> String {
        switch status {
        case .available:
            return "사용 가능"
        case .missing:
            return "없음"
        case .unreadable:
            return "읽기 오류"
        case .tooLarge:
            return "용량 초과"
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

    private func formatMetadata(sizeBytes: Int64?, modifiedAt: String?) -> String? {
        var parts: [String] = []
        if let sizeBytes {
            parts.append(ByteCountFormatter.string(fromByteCount: sizeBytes, countStyle: .file))
        }
        if let modifiedAt, !modifiedAt.isEmpty {
            parts.append(modifiedAt)
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func reload() async {
        isLoading = true
        defer { isLoading = false }
        await store.refreshMemoryOverview()
    }
}

struct MobileMemoryDocumentView: View {
    @ObservedObject var store: SkyAppStore
    let relativePath: String
    let title: String
    let initialSnapshot: MemoryDocumentSnapshot?

    @State private var document: MemoryDocumentSnapshot?
    @State private var isLoading = false
    @State private var copied = false

    private var activeDocument: MemoryDocumentSnapshot? {
        document ?? initialSnapshot
    }

    var body: some View {
        Group {
            if let activeDocument, let content = activeDocument.content, !content.isEmpty {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(spacing: 8) {
                            Text(activeDocument.relativePath)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            if let sizeBytes = activeDocument.sizeBytes {
                                Text(ByteCountFormatter.string(fromByteCount: sizeBytes, countStyle: .file))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }

                        Divider()

                        SkyMarkdownView(source: content, copyText: content)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(16)
                }
            } else if isLoading {
                ProgressView()
            } else {
                Text(activeDocument?.status == .missing ? "파일 없음" : "내용 없음")
                    .foregroundStyle(.secondary)
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .navigationBarTrailing) {
                if let content = activeDocument?.content, !content.isEmpty {
                    Button {
                        SkyUIFormatters.copyToClipboard(content)
                        copied = true
                        Task {
                            try? await Task.sleep(for: .seconds(1.4))
                            copied = false
                        }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    }
                }

                Button {
                    Task {
                        await loadDocument()
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .disabled(isLoading)
            }
        }
        .task {
            await loadDocument()
        }
    }

    private func loadDocument() async {
        isLoading = true
        defer { isLoading = false }
        if let loaded = await store.loadMemoryFile(path: relativePath) {
            document = loaded
        }
    }
}
