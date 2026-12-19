import AppKit
import SkyKit
import SwiftUI

struct ContentView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @ObservedObject var hostModel: HostServiceModel

    var body: some View {
        Group {
            switch model.role {
            case nil:
                roleSelectionView
            case .remote:
                if shouldShowRemotePairing {
                    remotePairingView
                } else {
                    workspaceView
                }
            case .host:
                if shouldShowHostStartup {
                    hostStartupView
                } else {
                    workspaceView
                }
            }
        }
        .sheet(isPresented: $model.isShowingHostSheet) {
            HostControlSheetView(hostModel: hostModel, store: store)
        }
        .sheet(isPresented: $model.isShowingOperationsSheet) {
            OperationsModalWrapper(store: store)
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            model.handleForegroundWakeup()
        }
    }

    private var shouldShowRemotePairing: Bool {
        if store.connectionState == .revoked {
            return true
        }
        if store.currentProfile == nil && !store.isConnected {
            return true
        }
        return false
    }

    private var shouldShowHostStartup: Bool {
        if store.isConnected {
            return false
        }
        if hostModel.snapshot?.hostState == .running && store.connectionState == .connecting {
            return false
        }
        return true
    }

    private var roleSelectionView: some View {
        VStack(spacing: 28) {
            Spacer()

            VStack(spacing: 12) {
                Text("S")
                    .font(.system(size: 30, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 56, height: 56)
                    .background(Color.accentColor, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .accessibilityHidden(true)

                Text("Sky")
                    .font(.largeTitle.weight(.bold))
            }

            HStack(spacing: 16) {
                Button {
                    model.selectRole(.host)
                } label: {
                    VStack(spacing: 12) {
                        Image(systemName: "desktopcomputer")
                            .font(.system(size: 28))
                        Text("이 Mac을 호스트로 사용")
                            .font(.headline)
                    }
                    .frame(width: 200, height: 112)
                }
                .buttonStyle(.bordered)

                Button {
                    model.selectRole(.remote)
                } label: {
                    VStack(spacing: 12) {
                        Image(systemName: "network")
                            .font(.system(size: 28))
                        Text("원격 호스트에 연결")
                            .font(.headline)
                    }
                    .frame(width: 200, height: 112)
                }
                .buttonStyle(.bordered)
            }

            Spacer()
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var remotePairingView: some View {
        VStack(spacing: 0) {
            HStack {
                Text("원격 호스트 연결")
                    .font(.headline)
                Spacer()
                if store.connectionState == .revoked {
                    Label("기기 해제됨", systemImage: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundStyle(.red)
                }
                Button("이 Mac을 호스트로 사용") {
                    model.selectRole(.host)
                }
                .buttonStyle(.bordered)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 14)

            Divider()

            PairingConnectView(
                store: store,
                deviceName: Host.current().localizedName ?? "Mac",
                platform: "macos",
                initialEndpoint: store.currentProfile?.endpoint ?? ""
            )
            .frame(maxWidth: 460)
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private var hostStartupView: some View {
        VStack(spacing: 0) {
            HStack {
                Text("로컬 호스트")
                    .font(.headline)
                Spacer()
                if let localError = model.localConnectionError {
                    Text(localError)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .lineLimit(1)
                }
                Button("원격 호스트에 연결") {
                    model.selectRole(.remote)
                }
                .buttonStyle(.bordered)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 14)

            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HostControlSection(hostModel: hostModel)
                }
                .frame(maxWidth: 520)
                .padding(24)
                .frame(maxWidth: .infinity)
            }
        }
    }

    private var workspaceView: some View {
        NavigationSplitView {
            ConversationListView(store: store)
                .navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 340)
        } detail: {
            if let selectedId = store.selectedConversationId {
                ConversationDetailView(store: store, conversationId: selectedId)
            } else {
                VStack(spacing: 16) {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.system(size: 36))
                        .foregroundStyle(.secondary)
                    Button("새 대화") {
                        model.createNewConversation()
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!store.isConnected)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .toolbar {
            ToolbarItemGroup(placement: .automatic) {
                connectionStatusPill

                if model.role == .host {
                    Button {
                        model.isShowingHostSheet = true
                    } label: {
                        Label("호스트", systemImage: "server.rack")
                    }
                }

                Button {
                    model.isShowingOperationsSheet = true
                } label: {
                    Label("설정", systemImage: "slider.horizontal.3")
                }
                .disabled(!store.isConnected)

                modeSwitcherMenu
            }
        }
    }

    private var connectionStatusPill: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(statusColor)
                .frame(width: 8, height: 8)
            Text(statusText)
                .font(.caption.weight(.medium))
                .lineLimit(1)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(Capsule().fill(Color.secondary.opacity(0.14)))
    }

    private var statusColor: Color {
        switch store.connectionState {
        case .connected:
            return .green
        case .connecting:
            return .orange
        case .disconnected:
            return .secondary
        case .revoked, .error:
            return .red
        }
    }

    private var statusText: String {
        switch store.connectionState {
        case .connected(let identity):
            return identity.hostname
        case .connecting:
            return "연결 중"
        case .disconnected:
            return "연결 끊김"
        case .revoked:
            return "기기 해제됨"
        case .error:
            return "연결 오류"
        }
    }

    private var modeSwitcherMenu: some View {
        Menu {
            ForEach(SkyAppRole.allCases) { candidate in
                Button {
                    model.selectRole(candidate)
                } label: {
                    if model.role == candidate {
                        Label(candidate.title, systemImage: "checkmark")
                    } else {
                        Text(candidate.title)
                    }
                }
            }

            if model.role == .remote && store.currentProfile != nil {
                Divider()
                Button("연결 해제", role: .destructive) {
                    store.disconnectAndForgetProfile()
                }
            }
        } label: {
            Label(model.role?.title ?? "모드", systemImage: model.role == .host ? "desktopcomputer" : "network")
        }
    }
}

private struct OperationsModalWrapper: View {
    @ObservedObject var store: SkyAppStore
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("설정")
                    .font(.headline)
                Spacer()
                Button("닫기") {
                    dismiss()
                }
                .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)

            Divider()

            OperationsSheetView(store: store)
        }
    }
}
