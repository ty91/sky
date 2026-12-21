import SkyKit
import SwiftUI

struct DesktopSearchSheet: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @Environment(\.dismiss) private var dismiss

    @State private var query = ""
    @State private var scope: MessageSearchScope = .all
    @State private var searchTask: Task<Void, Never>?
    @FocusState private var isFieldFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(SkyPalette.secondaryInk)

                TextField("메시지 검색", text: $query)
                    .textFieldStyle(.plain)
                    .font(.system(size: 14.5))
                    .focused($isFieldFocused)
                    .onSubmit {
                        triggerImmediateSearch()
                    }

                if store.isSearchingMessages {
                    ProgressView()
                        .controlSize(.small)
                } else if !query.isEmpty {
                    Button {
                        query = ""
                        store.clearMessageSearch()
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(SkyPalette.tertiaryInk)
                    }
                    .buttonStyle(.plain)
                }

                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .frame(width: 24, height: 24)
                        .background(Circle().fill(SkyPalette.subtleFill))
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 14)

            HStack(spacing: 6) {
                scopePill(title: "전체", target: .all)
                scopePill(title: "메인", target: .main)
                scopePill(title: "사이드챗", target: .side)
                Spacer()
            }
            .padding(.horizontal, 18)
            .padding(.bottom, 12)

            Rectangle()
                .fill(SkyPalette.hairline)
                .frame(height: 1)

            Group {
                let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty {
                    Spacer()
                } else if !store.isSearchingMessages && store.messageSearchResults.isEmpty {
                    VStack {
                        Spacer()
                        Text("검색 결과 없음")
                            .font(.system(size: 13.5))
                            .foregroundStyle(SkyPalette.secondaryInk)
                        Spacer()
                    }
                } else {
                    SkyScrollView(topIndicatorInset: 4, bottomIndicatorInset: 4) {
                        LazyVStack(alignment: .leading, spacing: 4) {
                            ForEach(store.messageSearchResults) { result in
                                SearchResultRow(result: result) {
                                    openResult(result)
                                }
                            }
                        }
                        .padding(12)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(width: 560, height: 460)
        .background(SkyPalette.settingsCanvasBackground)
        .onAppear {
            DispatchQueue.main.async {
                isFieldFocused = true
            }
        }
        .onDisappear {
            searchTask?.cancel()
            store.clearMessageSearch()
        }
        .onChange(of: query) { _ in
            scheduleDebouncedSearch()
        }
        .onChange(of: scope) { _ in
            triggerImmediateSearch()
        }
    }

    private func scopePill(title: String, target: MessageSearchScope) -> some View {
        Button(title) {
            scope = target
        }
        .buttonStyle(SkyPillButtonStyle(prominent: scope == target))
    }

    private func scheduleDebouncedSearch() {
        searchTask?.cancel()
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            store.clearMessageSearch()
            return
        }
        let currentScope = scope
        searchTask = Task {
            try? await Task.sleep(for: .milliseconds(220))
            guard !Task.isCancelled else { return }
            await store.searchMessages(query: trimmed, scope: currentScope)
        }
    }

    private func triggerImmediateSearch() {
        searchTask?.cancel()
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            store.clearMessageSearch()
            return
        }
        let currentScope = scope
        searchTask = Task {
            await store.searchMessages(query: trimmed, scope: currentScope)
        }
    }

    private func openResult(_ result: MessageSearchResult) {
        if result.conversationKind == .main {
            model.openMainChat()
        } else {
            model.openSideChat(result.conversationId)
        }
        dismiss()
    }
}

private struct SearchResultRow: View {
    let result: MessageSearchResult
    let onTap: () -> Void
    @State private var isHovering = false

    private var conversationLabel: String {
        if result.conversationKind == .main {
            return "메인 채팅"
        }
        if let title = result.conversationTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        return "사이드챗"
    }

    private var roleLabel: String {
        switch result.message.role {
        case .user:
            return "나"
        case .assistant:
            return "Sky"
        case .system:
            return "시스템"
        }
    }

    var body: some View {
        Button(action: onTap) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    Image(
                        systemName: result.conversationKind == .main
                            ? "bubble.left.and.bubble.right.fill"
                            : "bubble.left"
                    )
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(SkyPalette.secondaryInk)

                    Text(conversationLabel)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(SkyPalette.primaryInk)
                        .lineLimit(1)

                    Text(roleLabel)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(SkyPalette.subtleFill))

                    Spacer()

                    if let timestamp = SkyFormatters.relativeTimestamp(fromMillis: result.message.createdAt) {
                        Text(timestamp)
                            .font(.system(size: 11))
                            .foregroundStyle(SkyPalette.tertiaryInk)
                    }
                }

                Text(result.snippet)
                    .font(.system(size: 12.5))
                    .foregroundStyle(SkyPalette.secondaryInk)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(isHovering ? SkyPalette.cardBackground : SkyPalette.cardBackground.opacity(0.65))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(
                        isHovering ? SkyPalette.primaryInk.opacity(0.16) : SkyPalette.cardBorder,
                        lineWidth: 1
                    )
            )
        }
        .buttonStyle(.plain)
        .onHover { isHovering = $0 }
    }
}
