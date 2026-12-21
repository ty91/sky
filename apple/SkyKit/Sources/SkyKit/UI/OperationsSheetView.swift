import SwiftUI

public enum OperationsTab: String, CaseIterable, Identifiable, Sendable {
    case settings
    case prompts
    case scheduler
    case devices
    case logs

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .settings:
            return "설정"
        case .prompts:
            return "프롬프트"
        case .scheduler:
            return "스케줄러"
        case .devices:
            return "기기"
        case .logs:
            return "로그"
        }
    }

    public var systemImage: String {
        switch self {
        case .settings:
            return "slider.horizontal.3"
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
}

public struct OperationsSheetView: View {
    @ObservedObject private var store: SkyAppStore
    @State private var selectedTab: OperationsTab

    public init(store: SkyAppStore, initialTab: OperationsTab = .settings) {
        self.store = store
        self._selectedTab = State(initialValue: initialTab)
    }

    public var body: some View {
        TabView(selection: $selectedTab) {
            AgentSettingsTabView(store: store)
                .tabItem {
                    Label(OperationsTab.settings.title, systemImage: OperationsTab.settings.systemImage)
                }
                .tag(OperationsTab.settings)

            PromptsTabView(store: store)
                .tabItem {
                    Label(OperationsTab.prompts.title, systemImage: OperationsTab.prompts.systemImage)
                }
                .tag(OperationsTab.prompts)

            SchedulerTabView(store: store)
                .tabItem {
                    Label(OperationsTab.scheduler.title, systemImage: OperationsTab.scheduler.systemImage)
                }
                .tag(OperationsTab.scheduler)

            DevicesTabView(store: store)
                .tabItem {
                    Label(OperationsTab.devices.title, systemImage: OperationsTab.devices.systemImage)
                }
                .tag(OperationsTab.devices)

            LogsDiagnosticsTabView(store: store)
                .tabItem {
                    Label(OperationsTab.logs.title, systemImage: OperationsTab.logs.systemImage)
                }
                .tag(OperationsTab.logs)
        }
        #if os(macOS)
        .frame(minWidth: 640, minHeight: 480)
        #endif
    }
}

private struct AgentSettingsTabView: View {
    @ObservedObject var store: SkyAppStore

    @State private var backend: AgentBackend = .pi
    @State private var model: String = ""
    @State private var modelSelection: String = "__custom__"
    @State private var effortChoice: String = "none"
    @State private var workspace: String = ""
    @State private var oauthTokenDraft: String = ""
    @State private var isSaving = false

    private static let claudeSecretName = "claudeAgentSdk.oauthToken"
    private static let customModelTag = "__custom__"

    private var catalogModels: [ModelCatalogEntry] {
        store.models(for: backend)
    }

    private var selectedCatalogEntry: ModelCatalogEntry? {
        catalogModels.first(where: { $0.id == model })
    }

    private var availableEfforts: [AgentEffort] {
        selectedCatalogEntry?.supportedEfforts ?? AgentEffort.allCases
    }

    private var showsCustomModelField: Bool {
        modelSelection == Self.customModelTag || catalogModels.isEmpty
    }

    private func displayName(for entry: ModelCatalogEntry) -> String {
        let trimmed = entry.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? SkyUIFormatters.shortModelName(entry.id) : trimmed
    }

    var body: some View {
        Form {
            Section("에이전트") {
                Picker("백엔드", selection: $backend) {
                    Text("Pi").tag(AgentBackend.pi)
                    Text("Claude Agent SDK").tag(AgentBackend.claudeAgentSDK)
                    Text("Antigravity ACP").tag(AgentBackend.agyAcp)
                }

                HStack(spacing: 8) {
                    Picker("모델", selection: $modelSelection) {
                        ForEach(catalogModels) { entry in
                            Text(displayName(for: entry)).tag(entry.id)
                        }
                        Text("직접 입력...").tag(Self.customModelTag)
                    }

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
                    .buttonStyle(.borderless)
                    .disabled(store.loadingModelBackends.contains(backend))
                }

                if showsCustomModelField {
                    TextField("provider/model", text: $model)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                }

                Picker("Effort", selection: $effortChoice) {
                    Text("기본값").tag("none")
                    ForEach(availableEfforts, id: \.rawValue) { level in
                        Text(level.rawValue).tag(level.rawValue)
                    }
                }

                TextField("워크스페이스", text: $workspace)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif

                HStack {
                    Button("저장") {
                        Task {
                            await saveSettings()
                        }
                    }
                    .disabled(isSaving || store.configuration == nil)

                    if store.configuration?.restartRequired == true {
                        Spacer()
                        Button("재시작") {
                            Task {
                                await store.requestRestart()
                            }
                        }
                        .buttonStyle(SkyProminentButtonStyle())
                    }
                }
            }

            if backend == .claudeAgentSDK {
                Section("Claude OAuth") {
                    if let metadata = store.configuration?.secrets[Self.claudeSecretName] {
                        LabeledContent("상태") {
                            Text(metadata.configured ? (metadata.source?.rawValue ?? "configured") : "미설정")
                        }
                    }

                    SecureField("토큰", text: $oauthTokenDraft)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif

                    HStack {
                        Button("토큰 저장") {
                            let token = oauthTokenDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !token.isEmpty else { return }
                            oauthTokenDraft = ""
                            Task {
                                await store.setSecret(name: Self.claudeSecretName, value: token)
                            }
                        }
                        .disabled(oauthTokenDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                        Spacer()

                        if store.configuration?.secrets[Self.claudeSecretName]?.configured == true {
                            Button("토큰 삭제", role: .destructive) {
                                Task {
                                    await store.deleteSecret(name: Self.claudeSecretName)
                                }
                            }
                        }
                    }
                }
            }
        }
        .formStyle(.grouped)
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
                model = newSelection
            }
            reconcileEffortChoice()
        }
        .onChange(of: model) { _ in
            reconcileEffortChoice()
        }
    }

    private func syncDrafts() {
        guard let config = store.configuration else { return }
        backend = config.settings.agentBackend
        model = config.settings.model ?? ""
        effortChoice = config.settings.effort?.rawValue ?? "none"
        workspace = config.settings.workspace
        syncModelSelectionWithCatalog(allowAutoSwitch: false)
    }

    private func syncModelSelectionWithCatalog(allowAutoSwitch: Bool) {
        let models = store.models(for: backend)
        if models.contains(where: { $0.id == model }) {
            modelSelection = model
        } else if allowAutoSwitch,
                  (model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !backend.isModelCompatible(model)),
                  let first = models.first {
            model = first.id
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
            model: model.trimmingCharacters(in: .whitespacesAndNewlines),
            effort: effortPatch,
            workspace: workspace.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        await store.patchConfiguration(expectedRevision: config.revision, patch: patch)
    }
}

private struct PromptsTabView: View {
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
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(displayedRoles, id: \.self) { role in
                            let isSelected = (selectedPrompt?.role ?? selectedRole) == role
                            Button {
                                selectedRole = role
                            } label: {
                                Text(label(for: role))
                                    .font(.caption.weight(isSelected ? .semibold : .medium))
                                    .foregroundStyle(isSelected ? SkyPalette.primaryButtonForeground : SkyPalette.primaryInk)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(
                                        Capsule(style: .continuous)
                                            .fill(isSelected ? SkyPalette.primaryButtonFill : SkyPalette.subtleFill)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                Button {
                    Task {
                        await reloadPrompts()
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .disabled(isLoading)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)

            Divider()

            if let entry = selectedPrompt {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text(entry.filename)
                            .font(.headline)
                        Spacer()
                        Text(entry.status.rawValue)
                            .font(.caption)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(Color.secondary.opacity(0.15)))
                    }

                    ScrollView {
                        Text(entry.content ?? "")
                            .font(.system(.body, design: .monospaced))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                }
                .padding()
            } else if isLoading {
                Spacer()
                ProgressView()
                Spacer()
            } else {
                Spacer()
                Text("프롬프트 없음")
                    .foregroundStyle(.secondary)
                Spacer()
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

private struct SchedulerTabView: View {
    @ObservedObject var store: SkyAppStore

    var body: some View {
        List {
            ForEach(store.scheduledJobs) { job in
                HStack(alignment: .center, spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(job.title)
                                .font(.headline)
                            Text(job.kind == .cron ? "반복" : "1회")
                                .font(.caption2)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(Capsule().fill(Color.secondary.opacity(0.15)))
                            Text(job.status.rawValue)
                                .font(.caption2)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(Capsule().fill(statusColor(job.status).opacity(0.2)))
                                .foregroundStyle(statusColor(job.status))
                        }

                        Text("\(job.nextRunAt) · \(job.timezone) · #\(job.runCount)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }

                    Spacer()

                    if job.status == .pending {
                        Button("취소", role: .destructive) {
                            Task {
                                await store.cancelScheduledJob(job.id)
                            }
                        }
                        .buttonStyle(.bordered)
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

private struct DevicesTabView: View {
    @ObservedObject var store: SkyAppStore

    var body: some View {
        Form {
            Section("페어링") {
                Button("페어링 코드 생성") {
                    Task {
                        await store.createPairingCode()
                    }
                }

                if let grant = store.latestPairingGrant {
                    let primaryEndpoint = grant.endpoints.first ?? "http://127.0.0.1:\(grant.port)"
                    let qrPayload = PairingQRPayload(
                        endpoint: primaryEndpoint,
                        code: grant.code,
                        hostId: grant.hostId
                    )

                    HStack {
                        Spacer()
                        QRCodeView(payload: qrPayload.toURI(), size: 180)
                        Spacer()
                    }
                    .padding(.vertical, 8)

                    LabeledContent("코드") {
                        HStack(spacing: 8) {
                            Text(grant.code)
                                .font(.system(.body, design: .monospaced))
                                .textSelection(.enabled)
                            Button {
                                copyToClipboard(grant.code)
                            } label: {
                                Image(systemName: "doc.on.doc")
                            }
                            .buttonStyle(.borderless)
                        }
                    }

                    LabeledContent("만료") {
                        Text(grant.expiresAt)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }

                    ForEach(grant.endpoints, id: \.self) { endpoint in
                        HStack {
                            Text(endpoint)
                                .font(.system(.caption, design: .monospaced))
                                .textSelection(.enabled)
                            Spacer()
                            Button {
                                copyToClipboard(endpoint)
                            } label: {
                                Image(systemName: "doc.on.doc")
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                }
            }

            Section("연결된 기기") {
                ForEach(store.devices) { device in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(device.name)
                                    .font(.headline)
                                Text(device.platform.rawValue)
                                    .font(.caption2)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(Capsule().fill(Color.secondary.opacity(0.15)))
                                if device.isLocal {
                                    Text("Local")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(SkyPalette.statusGreen)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(Capsule().fill(SkyPalette.statusGreen.opacity(0.14)))
                                }
                            }
                            Text(device.id)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }

                        Spacer()

                        Button("해제", role: .destructive) {
                            Task {
                                await store.revokeDevice(device.id)
                            }
                        }
                        .buttonStyle(.bordered)
                    }
                }
            }
        }
        .formStyle(.grouped)
        .task {
            await store.refreshDevices()
        }
    }

    private func copyToClipboard(_ value: String) {
        SkyUIFormatters.copyToClipboard(value)
    }
}

private struct LogsDiagnosticsTabView: View {
    @ObservedObject var store: SkyAppStore
    @State private var selectedSection: Int = 0
    @State private var levelFilter: LogLevel? = nil

    private var filteredLogs: [LogRecord] {
        guard let levelFilter else { return store.logs }
        return store.logs.filter { $0.level == levelFilter }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Picker("", selection: $selectedSection) {
                    Text("로그").tag(0)
                    Text("진단").tag(1)
                }
                .pickerStyle(.segmented)

                if selectedSection == 0 {
                    Picker("레벨", selection: $levelFilter) {
                        Text("전체").tag(LogLevel?.none)
                        ForEach(LogLevel.allCases, id: \.self) { level in
                            Text(level.rawValue).tag(LogLevel?.some(level))
                        }
                    }
                    .frame(maxWidth: 140)
                } else {
                    Button {
                        Task {
                            await store.refreshDiagnostics()
                        }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .buttonStyle(.borderless)
                }
            }
            .padding()

            Divider()

            if selectedSection == 0 {
                List(filteredLogs) { record in
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(record.level.rawValue.uppercased())
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(logLevelColor(record.level))
                            Text(record.scope)
                                .font(.caption.weight(.medium))
                            Spacer()
                            Text(record.timestamp)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        Text(record.message)
                            .font(.system(.caption, design: .monospaced))
                            .textSelection(.enabled)
                    }
                }
            } else {
                List(store.diagnostics?.checks ?? []) { check in
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: diagnosticIcon(check.status))
                            .foregroundStyle(diagnosticColor(check.status))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(check.id)
                                .font(.caption.weight(.semibold))
                            Text(check.summary)
                                .font(.subheadline)
                            if let detail = check.detail, !detail.isEmpty {
                                Text(detail)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            if let remediation = check.remediation, !remediation.isEmpty {
                                Text(remediation)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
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
