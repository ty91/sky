import AppKit
import SkyKit
import SwiftUI

enum DesktopSettingsSection: String, CaseIterable, Identifiable, Sendable {
    case connections
    case agent
    case prompts
    case scheduler
    case devices
    case logs

    var id: String { rawValue }

    var title: String {
        switch self {
        case .connections:
            return "호스트 및 연결"
        case .agent:
            return "에이전트"
        case .prompts:
            return "프롬프트"
        case .scheduler:
            return "스케줄러"
        case .devices:
            return "기기 및 페어링"
        case .logs:
            return "로그 및 진단"
        }
    }

    var systemImage: String {
        switch self {
        case .connections:
            return "network"
        case .agent:
            return "cpu"
        case .prompts:
            return "doc.text"
        case .scheduler:
            return "calendar.badge.clock"
        case .devices:
            return "laptopcomputer.and.iphone"
        case .logs:
            return "terminal"
        }
    }

    var requiresConnection: Bool {
        switch self {
        case .connections:
            return false
        case .agent, .prompts, .scheduler, .devices, .logs:
            return true
        }
    }
}

struct DesktopSettingsView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @ObservedObject var hostModel: HostServiceModel
    let section: DesktopSettingsSection

    var body: some View {
        ZStack(alignment: .top) {
            SkyPalette.settingsCanvasBackground
                .ignoresSafeArea()

            SkyScrollView(topIndicatorInset: 52, bottomIndicatorInset: 4) {
                VStack(alignment: .leading, spacing: 22) {
                    Color.clear
                        .frame(height: 44)

                    Text(section.title)
                        .font(.system(size: 26, weight: .bold))
                        .foregroundStyle(SkyPalette.primaryInk)
                        .padding(.horizontal, 4)

                    switch section {
                    case .connections:
                        ConnectionsSettingsSectionView(
                            model: model,
                            store: store,
                            hostModel: hostModel
                        )
                    case .agent:
                        AgentSettingsSectionView(store: store)
                    case .prompts:
                        PromptsSettingsSectionView(store: store)
                    case .scheduler:
                        SchedulerSettingsSectionView(store: store)
                    case .devices:
                        DevicesSettingsSectionView(
                            model: model,
                            store: store,
                            hostModel: hostModel
                        )
                    case .logs:
                        LogsDiagnosticsSectionView(store: store)
                    }

                    Color.clear
                        .frame(height: 36)
                }
                .frame(maxWidth: 680)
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
            }
            .padding(.horizontal, 18)
            .padding(.top, 14)
        }
    }
}

private struct ConnectionsSettingsSectionView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @ObservedObject var hostModel: HostServiceModel

    private var advertisedEndpoints: [String] {
        if !hostModel.hostEndpoints.isEmpty {
            return hostModel.hostEndpoints
        }
        guard let host = store.daemonStatus?.host else {
            return []
        }
        var items: [String] = []
        if let dns = host.magicDnsName, !dns.isEmpty {
            items.append("http://\(dns):\(host.port)")
        }
        for ip in host.tailscaleIps where !ip.isEmpty {
            let formatted = ip.contains(":") ? "http://[\(ip)]:\(host.port)" : "http://\(ip):\(host.port)"
            if !items.contains(formatted) {
                items.append(formatted)
            }
        }
        return items
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            if SkyAppVariant.current.supportsLocalHost {
                VStack(alignment: .leading, spacing: 8) {
                    SkySectionHeader(title: "로컬 호스트")
                    LocalHostControlCard(
                        hostModel: hostModel,
                        isActiveRole: model.role == .host,
                        onActivate: {
                            model.activateLocalHost()
                        }
                    )
                }
            }

            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    SkySectionHeader(title: "원격 호스트")
                    Spacer()
                    Button {
                        model.openAddRemoteHost()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "plus")
                            Text("호스트 연결")
                        }
                    }
                    .buttonStyle(SkyPillButtonStyle(prominent: true))
                }

                SkyCard {
                    if store.savedProfiles.isEmpty {
                        HStack {
                            Text("연결된 원격 호스트 없음")
                                .font(.system(size: 13.5))
                                .foregroundStyle(SkyPalette.secondaryInk)
                            Spacer()
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 16)
                    } else {
                        ForEach(Array(store.savedProfiles.enumerated()), id: \.element.id) { index, profile in
                            let isActive = model.role == .remote && store.currentProfile?.id == profile.id

                            if index > 0 {
                                SkyCardDivider(leadingInset: 18)
                            }

                            HStack(spacing: 12) {
                                ZStack {
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .fill(SkyPalette.subtleFill)
                                        .frame(width: 34, height: 34)
                                    Image(systemName: "network")
                                        .font(.system(size: 15, weight: .medium))
                                        .foregroundStyle(SkyPalette.primaryInk)
                                }

                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(profile.hostname ?? profile.endpoint)
                                            .font(.system(size: 14, weight: .semibold))
                                            .foregroundStyle(SkyPalette.primaryInk)
                                        if isActive {
                                            SkyStatusDot(
                                                color: model.connectionStatusColor,
                                                size: 6.5,
                                                isPulsing: store.connectionState == .connecting
                                            )
                                        }
                                    }
                                    Text(profile.endpoint)
                                        .font(.system(size: 12, design: .monospaced))
                                        .foregroundStyle(SkyPalette.secondaryInk)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }

                                Spacer()

                                if isActive {
                                    Text(model.connectionStatusLabel)
                                        .font(.system(size: 11.5, weight: .semibold))
                                        .foregroundStyle(model.connectionStatusColor)
                                        .padding(.horizontal, 9)
                                        .padding(.vertical, 4)
                                        .background(Capsule().fill(model.connectionStatusColor.opacity(0.14)))
                                } else {
                                    Button("연결") {
                                        model.activateRemoteProfile(profile)
                                    }
                                    .buttonStyle(SkyPillButtonStyle(prominent: true))
                                }

                                Button("제거") {
                                    model.removeRemoteProfile(profile)
                                }
                                .buttonStyle(SkyPillButtonStyle(destructive: true))
                            }
                            .padding(.horizontal, 18)
                            .padding(.vertical, 14)
                        }
                    }
                }
            }

            if !advertisedEndpoints.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    SkySectionHeader(title: "접속 주소")
                    SkyCard {
                        ForEach(Array(advertisedEndpoints.enumerated()), id: \.element) { index, endpoint in
                            if index > 0 {
                                SkyCardDivider(leadingInset: 18)
                            }
                            CopyableValueRow(value: endpoint)
                                .padding(.horizontal, 18)
                                .padding(.vertical, 12)
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: 8) {
                SkySectionHeader(title: "빌드 정보")
                SkyCard {
                    if let buildInfoError = hostModel.buildInfoError {
                        Text(buildInfoError)
                            .font(.system(size: 12.5))
                            .foregroundStyle(SkyPalette.statusRed)
                            .padding(18)
                    } else if let info = hostModel.buildInfo {
                        settingsKeyValueRow("앱 버전", value: info.appVersion)
                        SkyCardDivider(leadingInset: 18)
                        settingsKeyValueRow("호스트 버전", value: info.hostVersion)
                        SkyCardDivider(leadingInset: 18)
                        settingsKeyValueRow("대상", value: info.target)
                        SkyCardDivider(leadingInset: 18)
                        settingsKeyValueRow("빌드", value: info.revision, monospaced: true)
                        SkyCardDivider(leadingInset: 18)
                        settingsKeyValueRow("실행 모드", value: info.mode == "development" ? "개발" : "앱 번들")
                    } else {
                        HStack {
                            ProgressView()
                                .controlSize(.small)
                            Spacer()
                        }
                        .padding(18)
                    }
                }
            }
        }
        .onAppear {
            hostModel.ensureStatusLoaded()
        }
    }

    private func settingsKeyValueRow(_ label: String, value: String, monospaced: Bool = false) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(SkyPalette.primaryInk)
            Spacer()
            Text(value)
                .font(monospaced ? .system(size: 12.5, design: .monospaced) : .system(size: 13))
                .foregroundStyle(SkyPalette.secondaryInk)
                .textSelection(.enabled)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 13)
    }
}

private struct AgentSettingsSectionView: View {
    @ObservedObject var store: SkyAppStore

    @State private var backend: AgentBackend = .pi
    @State private var modelName = ""
    @State private var modelSelection = "__custom__"
    @State private var effortChoice = "none"
    @State private var workspace = ""
    @State private var oauthTokenDraft = ""
    @State private var isSaving = false

    private static let claudeSecretName = "claudeAgentSdk.oauthToken"
    private static let customModelTag = "__custom__"

    private var catalogModels: [ModelCatalogEntry] {
        store.models(for: backend)
    }

    private var selectedCatalogEntry: ModelCatalogEntry? {
        catalogModels.first(where: { $0.id == modelName })
    }

    private var availableEfforts: [AgentEffort] {
        selectedCatalogEntry?.supportedEfforts ?? AgentEffort.allCases
    }

    private var showsCustomModelField: Bool {
        modelSelection == Self.customModelTag || catalogModels.isEmpty
    }

    private func displayName(for entry: ModelCatalogEntry) -> String {
        let trimmed = entry.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? SkyFormatters.shortModelName(entry.id) : trimmed
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 8) {
                SkySectionHeader(title: "기본 구성")
                SkyCard {
                    HStack {
                        Text("백엔드")
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(SkyPalette.primaryInk)
                        Spacer()
                        Picker("", selection: $backend) {
                            Text("Pi").tag(AgentBackend.pi)
                            Text("Claude Agent SDK").tag(AgentBackend.claudeAgentSDK)
                            Text("Antigravity ACP").tag(AgentBackend.agyAcp)
                        }
                        .labelsHidden()
                        .frame(width: 200)
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 12)

                    SkyCardDivider(leadingInset: 18)

                    HStack(spacing: 8) {
                        Text("모델")
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(SkyPalette.primaryInk)
                        Spacer()
                        Picker("", selection: $modelSelection) {
                            ForEach(catalogModels) { entry in
                                Text(displayName(for: entry)).tag(entry.id)
                            }
                            Text("직접 입력...").tag(Self.customModelTag)
                        }
                        .labelsHidden()
                        .frame(width: 220)

                        Button {
                            let targetBackend = backend
                            Task {
                                await store.refreshModels(backend: targetBackend, refresh: true)
                                guard backend == targetBackend else { return }
                                syncModelSelectionWithCatalog(allowAutoSwitch: true)
                            }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                        }
                        .buttonStyle(SkyPillButtonStyle())
                        .disabled(store.loadingModelBackends.contains(backend))
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 12)

                    if showsCustomModelField {
                        SkyCardDivider(leadingInset: 18)

                        HStack {
                            Text("모델 ID")
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(SkyPalette.primaryInk)
                                .frame(width: 96, alignment: .leading)
                            TextField("provider/model", text: $modelName)
                                .textFieldStyle(.plain)
                                .font(.system(size: 13.5, design: .monospaced))
                                .multilineTextAlignment(.trailing)
                                .autocorrectionDisabled()
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 13)
                    }

                    SkyCardDivider(leadingInset: 18)

                    HStack {
                        Text("Effort")
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(SkyPalette.primaryInk)
                        Spacer()
                        Picker("", selection: $effortChoice) {
                            Text("기본값").tag("none")
                            ForEach(availableEfforts, id: \.rawValue) { level in
                                Text(level.rawValue).tag(level.rawValue)
                            }
                        }
                        .labelsHidden()
                        .frame(width: 140)
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 12)

                    SkyCardDivider(leadingInset: 18)

                    HStack {
                        Text("워크스페이스")
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(SkyPalette.primaryInk)
                            .frame(width: 96, alignment: .leading)
                        TextField("/path/to/workspace", text: $workspace)
                            .textFieldStyle(.plain)
                            .font(.system(size: 13, design: .monospaced))
                            .multilineTextAlignment(.trailing)
                            .autocorrectionDisabled()
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 13)

                    SkyCardDivider(leadingInset: 18)

                    HStack {
                        Button("저장") {
                            Task { await saveSettings() }
                        }
                        .buttonStyle(SkyPillButtonStyle(prominent: true))
                        .disabled(isSaving || store.configuration == nil)

                        if store.configuration?.restartRequired == true {
                            Spacer()
                            Button("호스트 재시작") {
                                Task { await store.requestRestart() }
                            }
                            .buttonStyle(SkyPillButtonStyle(prominent: true))
                        } else {
                            Spacer()
                        }
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 12)
                }
            }

            if backend == .claudeAgentSDK {
                VStack(alignment: .leading, spacing: 8) {
                    SkySectionHeader(title: "Claude OAuth")
                    SkyCard {
                        if let metadata = store.configuration?.secrets[Self.claudeSecretName] {
                            HStack {
                                Text("상태")
                                    .font(.system(size: 13.5, weight: .medium))
                                    .foregroundStyle(SkyPalette.primaryInk)
                                Spacer()
                                Text(metadata.configured ? (metadata.source?.rawValue ?? "configured") : "미설정")
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(metadata.configured ? SkyPalette.statusGreen : SkyPalette.secondaryInk)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(
                                        Capsule().fill(
                                            (metadata.configured ? SkyPalette.statusGreen : SkyPalette.secondaryInk)
                                                .opacity(0.12)
                                        )
                                    )
                            }
                            .padding(.horizontal, 18)
                            .padding(.vertical, 13)

                            SkyCardDivider(leadingInset: 18)
                        }

                        HStack {
                            Text("토큰")
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(SkyPalette.primaryInk)
                                .frame(width: 96, alignment: .leading)
                            SecureField("sk-ant-...", text: $oauthTokenDraft)
                                .textFieldStyle(.plain)
                                .font(.system(size: 13, design: .monospaced))
                                .multilineTextAlignment(.trailing)
                                .autocorrectionDisabled()
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 13)

                        SkyCardDivider(leadingInset: 18)

                        HStack {
                            Button("토큰 저장") {
                                let token = oauthTokenDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                                guard !token.isEmpty else { return }
                                oauthTokenDraft = ""
                                Task {
                                    await store.setSecret(name: Self.claudeSecretName, value: token)
                                }
                            }
                            .buttonStyle(SkyPillButtonStyle(prominent: true))
                            .disabled(oauthTokenDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                            Spacer()

                            if store.configuration?.secrets[Self.claudeSecretName]?.configured == true {
                                Button("토큰 삭제") {
                                    Task {
                                        await store.deleteSecret(name: Self.claudeSecretName)
                                    }
                                }
                                .buttonStyle(SkyPillButtonStyle(destructive: true))
                            }
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 12)
                    }
                }
            }
        }
        .task {
            await store.refreshConfiguration()
            syncDrafts()
            await store.refreshModels(backend: backend)
            syncModelSelectionWithCatalog(allowAutoSwitch: false)
        }
        .onChange(of: store.configuration) { _ in
            syncDrafts()
        }
        .onChange(of: backend) { newBackend in
            if store.modelCatalogs[newBackend] == nil {
                syncModelSelectionWithCatalog(allowAutoSwitch: false)
                Task {
                    await store.refreshModels(backend: newBackend)
                    guard backend == newBackend else { return }
                    syncModelSelectionWithCatalog(allowAutoSwitch: true)
                }
            } else {
                syncModelSelectionWithCatalog(allowAutoSwitch: true)
            }
        }
        .onChange(of: store.modelCatalogs[backend]) { _ in
            syncModelSelectionWithCatalog(allowAutoSwitch: true)
        }
        .onChange(of: modelSelection) { newSelection in
            if newSelection != Self.customModelTag {
                modelName = newSelection
            }
            reconcileEffortChoice()
        }
        .onChange(of: modelName) { _ in
            reconcileEffortChoice()
        }
    }

    private func syncDrafts() {
        guard let config = store.configuration else { return }
        backend = config.settings.agentBackend
        modelName = config.settings.model ?? ""
        effortChoice = config.settings.effort?.rawValue ?? "none"
        workspace = config.settings.workspace
        syncModelSelectionWithCatalog(allowAutoSwitch: false)
    }

    private func syncModelSelectionWithCatalog(allowAutoSwitch: Bool) {
        let models = store.models(for: backend)
        if models.contains(where: { $0.id == modelName }) {
            modelSelection = modelName
        } else if allowAutoSwitch,
                  (modelName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !backend.isModelCompatible(modelName)),
                  let first = models.first {
            modelName = first.id
            modelSelection = first.id
        } else {
            modelSelection = Self.customModelTag
        }
        reconcileEffortChoice()
    }

    private func reconcileEffortChoice() {
        guard effortChoice != "none" else { return }
        if let selected = AgentEffort(rawValue: effortChoice), availableEfforts.contains(selected) {
            return
        }
        effortChoice = "none"
    }

    private func saveSettings() async {
        guard let config = store.configuration else { return }
        isSaving = true
        defer { isSaving = false }
        let effortPatch: PatchField<AgentEffort>
        if effortChoice == "none" {
            effortPatch = .clear
        } else if let parsed = AgentEffort(rawValue: effortChoice) {
            effortPatch = .set(parsed)
        } else {
            effortPatch = .unchanged
        }
        let patch = SettingsPatch(
            agentBackend: backend,
            model: modelName.trimmingCharacters(in: .whitespacesAndNewlines),
            effort: effortPatch,
            workspace: workspace.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        await store.patchConfiguration(expectedRevision: config.revision, patch: patch)
    }
}

private struct PromptsSettingsSectionView: View {
    @ObservedObject var store: SkyAppStore
    @State private var selectedRole: WorkspacePromptRole = .soul
    @State private var isLoading = false

    private var prompts: [WorkspacePromptEntry] {
        store.prompts?.prompts ?? []
    }

    private var displayedRoles: [WorkspacePromptRole] {
        prompts.isEmpty ? WorkspacePromptRole.allCases : prompts.map(\.role)
    }

    private var selectedPrompt: WorkspacePromptEntry? {
        prompts.first(where: { $0.role == selectedRole }) ?? prompts.first
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                ForEach(displayedRoles, id: \.self) { role in
                    let isSelected = (selectedPrompt?.role ?? selectedRole) == role
                    Button(label(for: role)) {
                        selectedRole = role
                    }
                    .buttonStyle(SkyPillButtonStyle(prominent: isSelected))
                }

                Spacer()

                Button {
                    Task { await reloadPrompts() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(SkyPillButtonStyle())
                .disabled(isLoading)
            }

            SkyCard(padding: 18) {
                if let entry = selectedPrompt {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Text(entry.filename)
                                .font(.system(size: 14, weight: .semibold, design: .monospaced))
                                .foregroundStyle(SkyPalette.primaryInk)
                            Spacer()
                            Text(entry.status.rawValue)
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(SkyPalette.secondaryInk)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Capsule().fill(SkyPalette.subtleFill))
                        }

                        Rectangle()
                            .fill(SkyPalette.hairline)
                            .frame(height: 1)

                        Text(entry.content ?? "")
                            .font(.system(size: 12.5, design: .monospaced))
                            .foregroundStyle(SkyPalette.primaryInk)
                            .lineSpacing(4)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                } else if isLoading {
                    HStack {
                        Spacer()
                        ProgressView()
                            .controlSize(.small)
                        Spacer()
                    }
                    .padding(.vertical, 24)
                } else {
                    HStack {
                        Text("프롬프트 없음")
                            .font(.system(size: 13.5))
                            .foregroundStyle(SkyPalette.secondaryInk)
                        Spacer()
                    }
                }
            }
        }
        .task {
            await reloadPrompts()
        }
    }

    private func reloadPrompts() async {
        isLoading = true
        defer { isLoading = false }
        await store.refreshPrompts()
    }

    private func label(for role: WorkspacePromptRole) -> String {
        if case .unknown = role,
           let filename = prompts.first(where: { $0.role == role })?.filename {
            return filename
        }
        return role.defaultFilename
    }
}

private struct SchedulerSettingsSectionView: View {
    @ObservedObject var store: SkyAppStore

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                SkySectionHeader(title: "예약 작업 \(store.scheduledJobs.count)")
                Spacer()
                Button {
                    Task { await store.refreshScheduledJobs() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(SkyPillButtonStyle())
            }

            SkyCard {
                if store.scheduledJobs.isEmpty {
                    HStack {
                        Text("예약된 작업 없음")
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
                                    Text(job.kind.rawValue)
                                        .font(.system(size: 10.5, weight: .medium))
                                        .foregroundStyle(SkyPalette.secondaryInk)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Capsule().fill(SkyPalette.subtleFill))
                                    Text(job.status.rawValue)
                                        .font(.system(size: 10.5, weight: .semibold))
                                        .foregroundStyle(statusColor(job.status))
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Capsule().fill(statusColor(job.status).opacity(0.14)))
                                }

                                Text("\(job.nextRunAt) · \(job.timezone) · #\(job.runCount)")
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                            }

                            Spacer()

                            if job.status == .pending {
                                Button("취소") {
                                    Task { await store.cancelScheduledJob(job.id) }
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
        .task {
            await store.refreshScheduledJobs()
        }
    }

    private func statusColor(_ status: ScheduledJobStatus) -> Color {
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

private struct DevicesSettingsSectionView: View {
    @ObservedObject var model: SkyDesktopModel
    @ObservedObject var store: SkyAppStore
    @ObservedObject var hostModel: HostServiceModel

    private var activeGrant: PairingCodeGrant? {
        if model.role == .host {
            return hostModel.pairingGrant ?? store.latestPairingGrant
        }
        return store.latestPairingGrant
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    SkySectionHeader(title: "새 기기 페어링")
                    Spacer()
                    Button("페어링 코드 생성") {
                        Task {
                            if model.role == .host && hostModel.snapshot?.hostState == .running {
                                await hostModel.createPairingCode()
                            } else {
                                await store.createPairingCode()
                            }
                        }
                    }
                    .buttonStyle(SkyPillButtonStyle(prominent: true))
                    .disabled(hostModel.isCreatingPairingCode || (!store.isConnected && hostModel.snapshot?.hostState != .running))
                }

                if let grant = activeGrant {
                    let primaryEndpoint = grant.endpoints.first ?? "http://127.0.0.1:\(grant.port)"
                    let qrPayload = PairingQRPayload(
                        endpoint: primaryEndpoint,
                        code: grant.code,
                        hostId: grant.hostId
                    )

                    SkyCard(padding: 18) {
                        VStack(alignment: .leading, spacing: 14) {
                            HStack {
                                Spacer()
                                QRCodeView(payload: qrPayload.toURI(), size: 176)
                                    .padding(12)
                                    .background(
                                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                                            .fill(Color.white)
                                    )
                                Spacer()
                            }

                            SkyCardDivider(leadingInset: 0)

                            HStack {
                                Text("코드")
                                    .font(.system(size: 13, weight: .medium))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                                    .frame(width: 60, alignment: .leading)
                                CopyableValueRow(value: grant.code)
                            }

                            HStack {
                                Text("만료")
                                    .font(.system(size: 13, weight: .medium))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                                    .frame(width: 60, alignment: .leading)
                                Text(grant.expiresAt)
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(SkyPalette.secondaryInk)
                                Spacer()
                            }

                            ForEach(grant.endpoints, id: \.self) { endpoint in
                                CopyableValueRow(value: endpoint)
                            }
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    SkySectionHeader(title: "연결된 기기 \(store.devices.count)")
                    Spacer()
                    Button {
                        Task { await store.refreshDevices() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .buttonStyle(SkyPillButtonStyle())
                }

                SkyCard {
                    if store.devices.isEmpty {
                        HStack {
                            Text("연결된 기기 없음")
                                .font(.system(size: 13.5))
                                .foregroundStyle(SkyPalette.secondaryInk)
                            Spacer()
                        }
                        .padding(18)
                    } else {
                        ForEach(Array(store.devices.enumerated()), id: \.element.id) { index, device in
                            if index > 0 {
                                SkyCardDivider(leadingInset: 18)
                            }
                            HStack(spacing: 12) {
                                Image(systemName: platformIcon(device.platform))
                                    .font(.system(size: 15, weight: .medium))
                                    .foregroundStyle(SkyPalette.primaryInk)
                                    .frame(width: 24)

                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(device.name)
                                            .font(.system(size: 13.5, weight: .semibold))
                                            .foregroundStyle(SkyPalette.primaryInk)
                                        Text(device.platform.rawValue)
                                            .font(.system(size: 10.5, weight: .medium))
                                            .foregroundStyle(SkyPalette.secondaryInk)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(Capsule().fill(SkyPalette.subtleFill))
                                        if device.isLocal {
                                            Text("Local")
                                                .font(.system(size: 10.5, weight: .semibold))
                                                .foregroundStyle(SkyPalette.statusGreen)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(Capsule().fill(SkyPalette.statusGreen.opacity(0.14)))
                                        }
                                    }
                                    Text(device.id)
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(SkyPalette.tertiaryInk)
                                }

                                Spacer()

                                Button("해제") {
                                    Task { await store.revokeDevice(device.id) }
                                }
                                .buttonStyle(SkyPillButtonStyle(destructive: true))
                            }
                            .padding(.horizontal, 18)
                            .padding(.vertical, 13)
                        }
                    }
                }
            }
        }
        .task {
            await store.refreshDevices()
        }
    }

    private func platformIcon(_ platform: DevicePlatform) -> String {
        switch platform {
        case .macos:
            return "laptopcomputer"
        case .ios:
            return "iphone"
        case .cli:
            return "terminal"
        case .other:
            return "desktopcomputer"
        }
    }
}

private struct LogsDiagnosticsSectionView: View {
    @ObservedObject var store: SkyAppStore
    @State private var selectedTab = 0
    @State private var levelFilter: LogLevel? = nil

    private var filteredLogs: [LogRecord] {
        guard let levelFilter else { return store.logs }
        return store.logs.filter { $0.level == levelFilter }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Button("로그") {
                    selectedTab = 0
                }
                .buttonStyle(SkyPillButtonStyle(prominent: selectedTab == 0))

                Button("진단") {
                    selectedTab = 1
                }
                .buttonStyle(SkyPillButtonStyle(prominent: selectedTab == 1))

                Spacer()

                if selectedTab == 0 {
                    Picker("", selection: $levelFilter) {
                        Text("전체").tag(LogLevel?.none)
                        ForEach(LogLevel.allCases, id: \.self) { level in
                            Text(level.rawValue).tag(LogLevel?.some(level))
                        }
                    }
                    .labelsHidden()
                    .frame(width: 110)
                } else {
                    Button {
                        Task { await store.refreshDiagnostics() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .buttonStyle(SkyPillButtonStyle())
                }
            }

            if selectedTab == 0 {
                SkyCard {
                    if filteredLogs.isEmpty {
                        HStack {
                            Text("로그 없음")
                                .font(.system(size: 13.5))
                                .foregroundStyle(SkyPalette.secondaryInk)
                            Spacer()
                        }
                        .padding(18)
                    } else {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(filteredLogs.reversed().prefix(200).enumerated()), id: \.element.id) { index, record in
                                if index > 0 {
                                    SkyCardDivider(leadingInset: 16)
                                }
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(record.level.rawValue.uppercased())
                                            .font(.system(size: 10, weight: .bold, design: .monospaced))
                                            .foregroundStyle(logLevelColor(record.level))
                                        Text(record.scope)
                                            .font(.system(size: 11.5, weight: .semibold))
                                            .foregroundStyle(SkyPalette.primaryInk)
                                        Spacer()
                                        Text(record.timestamp)
                                            .font(.system(size: 10.5, design: .monospaced))
                                            .foregroundStyle(SkyPalette.tertiaryInk)
                                    }
                                    Text(record.message)
                                        .font(.system(size: 12, design: .monospaced))
                                        .foregroundStyle(SkyPalette.primaryInk)
                                        .textSelection(.enabled)
                                }
                                .padding(.horizontal, 16)
                                .padding(.vertical, 10)
                            }
                        }
                    }
                }
            } else {
                SkyCard {
                    let checks = store.diagnostics?.checks ?? []
                    if checks.isEmpty {
                        HStack {
                            ProgressView()
                                .controlSize(.small)
                            Spacer()
                        }
                        .padding(18)
                    } else {
                        ForEach(Array(checks.enumerated()), id: \.element.id) { index, check in
                            if index > 0 {
                                SkyCardDivider(leadingInset: 18)
                            }
                            HStack(alignment: .top, spacing: 10) {
                                Image(systemName: diagnosticIcon(check.status))
                                    .font(.system(size: 14))
                                    .foregroundStyle(diagnosticColor(check.status))
                                    .padding(.top, 2)

                                VStack(alignment: .leading, spacing: 3) {
                                    Text(check.id)
                                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(SkyPalette.secondaryInk)
                                    Text(check.summary)
                                        .font(.system(size: 13.5, weight: .medium))
                                        .foregroundStyle(SkyPalette.primaryInk)
                                    if let detail = check.detail, !detail.isEmpty {
                                        Text(detail)
                                            .font(.system(size: 12))
                                            .foregroundStyle(SkyPalette.secondaryInk)
                                    }
                                    if let remediation = check.remediation, !remediation.isEmpty {
                                        Text(remediation)
                                            .font(.system(size: 12))
                                            .foregroundStyle(SkyPalette.tertiaryInk)
                                    }
                                }
                                Spacer()
                            }
                            .padding(.horizontal, 18)
                            .padding(.vertical, 13)
                        }
                    }
                }
            }
        }
        .task {
            await store.startLogsStream()
            await store.refreshDiagnostics()
        }
        .onDisappear {
            Task {
                await store.stopLogsStream()
            }
        }
    }

    private func logLevelColor(_ level: LogLevel) -> Color {
        switch level {
        case .debug:
            return SkyPalette.tertiaryInk
        case .info:
            return SkyPalette.primaryInk
        case .warn:
            return SkyPalette.statusAmber
        case .error:
            return SkyPalette.statusRed
        }
    }

    private func diagnosticIcon(_ status: DiagnosticStatus) -> String {
        switch status {
        case .pass:
            return "checkmark.circle.fill"
        case .warn:
            return "exclamationmark.triangle.fill"
        case .fail:
            return "xmark.octagon.fill"
        }
    }

    private func diagnosticColor(_ status: DiagnosticStatus) -> Color {
        switch status {
        case .pass:
            return SkyPalette.statusGreen
        case .warn:
            return SkyPalette.statusAmber
        case .fail:
            return SkyPalette.statusRed
        }
    }
}
