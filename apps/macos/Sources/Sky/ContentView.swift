import AppKit
import SkyKit
import SwiftUI

struct ContentView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @ObservedObject var hostModel: HostServiceModel

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Group {
                if model.role == nil {
                    onboardingView
                } else {
                    workspaceShell
                }
            }

            if let error = store.lastError, !error.isEmpty {
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12.5))
                        .foregroundStyle(SkyPalette.statusRed)
                    Text(error)
                        .font(.system(size: 12.5))
                        .foregroundStyle(SkyPalette.primaryInk)
                        .lineLimit(2)
                    Button {
                        store.lastError = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(SkyPalette.secondaryInk)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(SkyPalette.cardBackground)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(SkyPalette.cardBorder, lineWidth: 1)
                )
                .shadow(color: Color.black.opacity(0.08), radius: 12, y: 4)
                .padding(20)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .sheet(isPresented: $model.isShowingAddHostSheet) {
            AddRemoteHostSheet(model: model, store: store)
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

    private var onboardingView: some View {
        ZStack {
            SkyPalette.settingsCanvasBackground
                .ignoresSafeArea()

            VStack(spacing: 32) {
                VStack(spacing: 14) {
                    Text("S")
                        .font(.system(size: 28, weight: .bold, design: .rounded))
                        .foregroundStyle(SkyPalette.primaryButtonForeground)
                        .frame(width: 58, height: 58)
                        .background(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .fill(SkyPalette.primaryButtonFill)
                        )
                        .accessibilityHidden(true)

                    Text("Sky")
                        .font(.system(size: 30, weight: .bold))
                        .foregroundStyle(SkyPalette.primaryInk)
                }

                HStack(spacing: 16) {
                    OnboardingRoleCard(
                        icon: "desktopcomputer",
                        title: "이 Mac을 호스트로 사용"
                    ) {
                        model.selectRole(.host)
                    }

                    OnboardingRoleCard(
                        icon: "network",
                        title: "원격 호스트에 연결"
                    ) {
                        model.selectRole(.remote)
                    }
                }
            }
            .padding(36)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var workspaceShell: some View {
        HStack(spacing: 0) {
            if model.isSidebarVisible {
                DesktopSidebarView(
                    model: model,
                    store: store,
                    hostModel: hostModel
                )
                .transition(.move(edge: .leading))

                Rectangle()
                    .fill(SkyPalette.hairline)
                    .frame(width: 1)
            }

            detailCanvas
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .ignoresSafeArea(edges: .top)
    }

    @ViewBuilder
    private var detailCanvas: some View {
        switch model.destination {
        case .settings(let section):
            DesktopSettingsView(
                model: model,
                store: store,
                hostModel: hostModel,
                section: section
            )
        case .chat:
            if model.role == .remote && shouldShowRemotePairing {
                remotePairingCanvas
            } else if model.role == .host && shouldShowHostStartup {
                localHostStartupCanvas
            } else {
                DesktopChatView(
                    model: model,
                    store: store,
                    hostModel: hostModel
                )
            }
        }
    }

    private var remotePairingCanvas: some View {
        ZStack(alignment: .top) {
            SkyPalette.settingsCanvasBackground
                .ignoresSafeArea()

            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Color.clear
                        .frame(height: 52)

                    HStack {
                        Text("원격 호스트 연결")
                            .font(.system(size: 26, weight: .bold))
                            .foregroundStyle(SkyPalette.primaryInk)
                        Spacer()
                        if store.connectionState == .revoked {
                            Text("기기 해제됨")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(SkyPalette.statusRed)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 4)
                                .background(Capsule().fill(SkyPalette.statusRed.opacity(0.14)))
                        }
                    }

                    InlineRemotePairingCard(
                        model: model,
                        initialEndpoint: store.currentProfile?.endpoint ?? "",
                        onSwitchToLocalHost: {
                            model.activateLocalHost()
                        }
                    )

                    if !store.savedProfiles.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            SkySectionHeader(title: "저장된 호스트")
                            SkyCard {
                                ForEach(Array(store.savedProfiles.enumerated()), id: \.element.id) { index, profile in
                                    if index > 0 {
                                        SkyCardDivider(leadingInset: 18)
                                    }
                                    HStack {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(profile.hostname ?? profile.endpoint)
                                                .font(.system(size: 14, weight: .semibold))
                                                .foregroundStyle(SkyPalette.primaryInk)
                                            Text(profile.endpoint)
                                                .font(.system(size: 12, design: .monospaced))
                                                .foregroundStyle(SkyPalette.secondaryInk)
                                        }
                                        Spacer()
                                        Button("연결") {
                                            model.activateRemoteProfile(profile)
                                        }
                                        .buttonStyle(SkyPillButtonStyle(prominent: true))
                                    }
                                    .padding(.horizontal, 18)
                                    .padding(.vertical, 13)
                                }
                            }
                        }
                    }
                }
                .frame(maxWidth: 520)
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity)
            }

            HStack {
                if !model.isSidebarVisible {
                    Color.clear
                        .frame(width: 68, height: 1)
                }
                SkyFloatingCircleButton(systemImage: "line.3.horizontal") {
                    model.toggleSidebar()
                }
                Spacer()
            }
            .padding(.horizontal, 18)
            .padding(.top, 14)
        }
    }

    private var localHostStartupCanvas: some View {
        ZStack(alignment: .top) {
            SkyPalette.settingsCanvasBackground
                .ignoresSafeArea()

            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Color.clear
                        .frame(height: 52)

                    Text("로컬 호스트")
                        .font(.system(size: 26, weight: .bold))
                        .foregroundStyle(SkyPalette.primaryInk)

                    LocalHostControlCard(
                        hostModel: hostModel,
                        isActiveRole: true
                    )

                    if let localError = model.localConnectionError {
                        Text(localError)
                            .font(.system(size: 12.5))
                            .foregroundStyle(SkyPalette.statusRed)
                            .padding(.horizontal, 4)
                    }

                    HStack {
                        Spacer()
                        Button("원격 호스트에 연결") {
                            model.openAddRemoteHost()
                        }
                        .buttonStyle(SkyPillButtonStyle())
                    }
                }
                .frame(maxWidth: 560)
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity)
            }

            HStack {
                if !model.isSidebarVisible {
                    Color.clear
                        .frame(width: 68, height: 1)
                }
                SkyFloatingCircleButton(systemImage: "line.3.horizontal") {
                    model.toggleSidebar()
                }
                Spacer()
            }
            .padding(.horizontal, 18)
            .padding(.top, 14)
        }
    }
}

private struct OnboardingRoleCard: View {
    let icon: String
    let title: String
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            VStack(spacing: 14) {
                ZStack {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(SkyPalette.subtleFill)
                        .frame(width: 44, height: 44)
                    Image(systemName: icon)
                        .font(.system(size: 20, weight: .medium))
                        .foregroundStyle(SkyPalette.primaryInk)
                }

                Text(title)
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(SkyPalette.primaryInk)
                    .multilineTextAlignment(.center)
            }
            .frame(width: 220, height: 136)
            .background(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(SkyPalette.cardBackground)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .strokeBorder(
                        isHovering ? SkyPalette.primaryInk.opacity(0.22) : SkyPalette.cardBorder,
                        lineWidth: 1
                    )
            )
            .shadow(color: Color.black.opacity(isHovering ? 0.06 : 0.03), radius: isHovering ? 12 : 6, y: 3)
        }
        .buttonStyle(.plain)
        .onHover { isHovering = $0 }
    }
}

private struct InlineRemotePairingCard: View {
    @ObservedObject var model: SkyDesktopModel
    let onSwitchToLocalHost: () -> Void
    @State private var endpoint: String
    @State private var code: String = ""
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    init(model: SkyDesktopModel, initialEndpoint: String, onSwitchToLocalHost: @escaping () -> Void) {
        self.model = model
        self.onSwitchToLocalHost = onSwitchToLocalHost
        self._endpoint = State(initialValue: initialEndpoint)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            SkyCard {
                HStack(spacing: 12) {
                    Text("호스트 주소")
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .frame(width: 88, alignment: .leading)
                    TextField("http://100.x.y.z:4815", text: $endpoint)
                        .textFieldStyle(.plain)
                        .font(.system(size: 13.5))
                        .autocorrectionDisabled()
                        .onChange(of: endpoint) { newValue in
                            tryParseURI(newValue)
                        }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 14)

                SkyCardDivider(leadingInset: 18)

                HStack(spacing: 12) {
                    Text("페어링 코드")
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(SkyPalette.secondaryInk)
                        .frame(width: 88, alignment: .leading)
                    TextField("XXXX-XXXX", text: $code)
                        .textFieldStyle(.plain)
                        .font(.system(size: 13.5, design: .monospaced))
                        .autocorrectionDisabled()
                        .onChange(of: code) { newValue in
                            tryParseURI(newValue)
                        }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 14)
            }

            if let errorMessage, !errorMessage.isEmpty {
                Text(errorMessage)
                    .font(.system(size: 12.5))
                    .foregroundStyle(SkyPalette.statusRed)
            }

            HStack {
                Button("이 Mac을 호스트로 사용") {
                    onSwitchToLocalHost()
                }
                .buttonStyle(SkyPillButtonStyle())

                Spacer()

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
                .disabled(
                    isSubmitting
                        || endpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        || code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                )
            }
        }
    }

    private func tryParseURI(_ candidate: String) {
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
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
