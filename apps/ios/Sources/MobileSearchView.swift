import SkyKit
import SwiftUI

struct MobileSearchView: View {
    @ObservedObject var store: SkyAppStore
    let onSelectResult: (MessageSearchResult) -> Void

    @State private var query: String = ""
    @State private var scope: MessageSearchScope = .all

    private var trimmedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker("범위", selection: $scope) {
                Text("전체").tag(MessageSearchScope.all)
                Text("메인").tag(MessageSearchScope.main)
                Text("사이드챗").tag(MessageSearchScope.side)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16)
            .padding(.vertical, 8)

            Divider()

            Group {
                if store.isSearchingMessages && store.messageSearchResults.isEmpty {
                    VStack {
                        Spacer()
                        ProgressView()
                        Spacer()
                    }
                } else if trimmedQuery.isEmpty {
                    VStack {
                        Spacer()
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 32))
                            .foregroundStyle(.tertiary)
                        Spacer()
                    }
                } else if store.messageSearchResults.isEmpty {
                    VStack {
                        Spacer()
                        Text("결과 없음")
                            .foregroundStyle(.secondary)
                        Spacer()
                    }
                } else {
                    List(store.messageSearchResults) { result in
                        Button {
                            onSelectResult(result)
                        } label: {
                            searchResultRow(result)
                        }
                        .buttonStyle(.plain)
                    }
                    .listStyle(.plain)
                }
            }
        }
        .navigationTitle("검색")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(
            text: $query,
            placement: .navigationBarDrawer(displayMode: .always),
            prompt: "메시지 검색"
        )
        .onSubmit(of: .search) {
            let currentQuery = trimmedQuery
            let currentScope = scope
            Task {
                await store.searchMessages(query: currentQuery, scope: currentScope)
            }
        }
        .task(id: "\(scope.rawValue):\(query)") {
            let currentQuery = trimmedQuery
            guard !currentQuery.isEmpty else {
                store.clearMessageSearch()
                return
            }
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
            await store.searchMessages(query: currentQuery, scope: scope)
        }
    }

    private func searchResultRow(_ result: MessageSearchResult) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text(result.conversationKind == .main ? "메인" : "사이드챗")
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        Capsule().fill(
                            result.conversationKind == .main
                                ? Color.accentColor.opacity(0.16)
                                : Color.secondary.opacity(0.15)
                        )
                    )
                    .foregroundStyle(result.conversationKind == .main ? Color.accentColor : Color.secondary)

                Text(conversationTitle(for: result))
                    .font(.subheadline.weight(.medium))
                    .lineLimit(1)

                Spacer(minLength: 4)

                if let timestamp = formatRelativeMillis(Double(result.message.createdAt)) {
                    Text(timestamp)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }

            HStack(alignment: .top, spacing: 6) {
                Text(roleLabel(result.message.role))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.secondary)

                Text(result.snippet)
                    .font(.subheadline)
                    .foregroundStyle(.primary)
                    .lineLimit(3)
            }
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }

    private func conversationTitle(for result: MessageSearchResult) -> String {
        if result.conversationKind == .main {
            return "메인 채팅"
        }
        if let title = result.conversationTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        return "사이드챗"
    }

    private func roleLabel(_ role: ChatMessageRole) -> String {
        switch role {
        case .user:
            return "나"
        case .assistant:
            return "Sky"
        case .system:
            return "시스템"
        }
    }
}
