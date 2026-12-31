import Combine
import Foundation

public struct SkyUpdateTarget: Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let endpoint: URL
    public let token: String

    public init(id: String, name: String, endpoint: URL, token: String) {
        self.id = id
        self.name = name
        self.endpoint = endpoint
        self.token = token
    }
}

public struct SkyLocalMachine: Sendable, Equatable {
    public let name: String
    public let version: String
    public let activeWorkCount: Int

    public init(name: String, version: String, activeWorkCount: Int = 0) {
        self.name = name
        self.version = version
        self.activeWorkCount = activeWorkCount
    }
}

public enum SkyMachineUpdateState: Sendable, Equatable {
    case checking
    case upToDate
    case outdated
    case manualUpdateRequired
    case unreachable
    case unauthorized
    case waiting
    case updating(SkyUpdatePhase)
    case failed(SkyUpdateFailure)

    public var isUpdatable: Bool {
        switch self {
        case .outdated, .failed:
            return true
        default:
            return false
        }
    }

    public var isInProgress: Bool {
        switch self {
        case .waiting, .updating:
            return true
        default:
            return false
        }
    }
}

public struct SkyUpdateMachine: Sendable, Equatable, Identifiable {
    public static let localId = "local"

    public let id: String
    public let name: String
    public var version: String?
    public var state: SkyMachineUpdateState
    public var activeWorkCount: Int

    public var isLocal: Bool {
        id == Self.localId
    }

    public init(
        id: String,
        name: String,
        version: String? = nil,
        state: SkyMachineUpdateState = .checking,
        activeWorkCount: Int = 0
    ) {
        self.id = id
        self.name = name
        self.version = version
        self.state = state
        self.activeWorkCount = activeWorkCount
    }
}

@MainActor
public final class SkyFleetUpdater: ObservableObject {
    public struct Timing: Sendable {
        public var pollInterval: Duration
        public var restartTimeout: Duration
        public var releaseCacheLifetime: Duration

        public init(
            pollInterval: Duration = .seconds(2),
            restartTimeout: Duration = .seconds(300),
            releaseCacheLifetime: Duration = .seconds(60)
        ) {
            self.pollInterval = pollInterval
            self.restartTimeout = restartTimeout
            self.releaseCacheLifetime = releaseCacheLifetime
        }
    }

    @Published public private(set) var latestVersion: String?
    @Published public private(set) var machines: [SkyUpdateMachine] = []
    @Published public private(set) var isUpdating = false

    public var needsAttention: Bool {
        machines.contains { machine in
            switch machine.state {
            case .outdated, .manualUpdateRequired, .waiting, .updating, .failed:
                return true
            case .checking, .upToDate, .unreachable, .unauthorized:
                return false
            }
        }
    }

    public var canUpdate: Bool {
        !isUpdating && machines.contains { $0.state.isUpdatable }
    }

    private let releases: any SkyReleaseSource
    private let client: any SkyHostUpdateClient
    private let installer: any SkyLocalAppInstaller
    private let timing: Timing
    private let remoteTargets: @MainActor () -> [SkyUpdateTarget]
    private let localMachine: @MainActor () -> SkyLocalMachine?
    private let relaunch: @MainActor () -> Void
    private var refreshTask: Task<Void, Never>?
    private var followTask: Task<Void, Never>?
    private var lastCheckedAt: ContinuousClock.Instant?

    public init(
        releases: any SkyReleaseSource,
        client: any SkyHostUpdateClient,
        installer: any SkyLocalAppInstaller,
        timing: Timing = Timing(),
        remoteTargets: @escaping @MainActor () -> [SkyUpdateTarget],
        localMachine: @escaping @MainActor () -> SkyLocalMachine?,
        relaunch: @escaping @MainActor () -> Void
    ) {
        self.releases = releases
        self.client = client
        self.installer = installer
        self.timing = timing
        self.remoteTargets = remoteTargets
        self.localMachine = localMachine
        self.relaunch = relaunch
    }

    public func refreshIfStale(after interval: Duration) async {
        if let lastCheckedAt, lastCheckedAt.duration(to: .now) < interval { return }
        await refresh()
    }

    public func refresh() async {
        guard !isUpdating else { return }
        if let refreshTask {
            await refreshTask.value
            return
        }
        let task = Task { await performRefresh() }
        refreshTask = task
        await task.value
        refreshTask = nil
    }

    public func updateAll() async {
        guard !isUpdating else { return }
        if let refreshTask {
            await refreshTask.value
        }
        guard canUpdate, let version = latestVersion else { return }
        isUpdating = true
        followTask?.cancel()
        followTask = nil
        defer { isUpdating = false }

        let pending = Set(machines.filter { $0.state.isUpdatable || $0.state.isInProgress }.map(\.id))
        let targets = remoteTargets().filter { pending.contains($0.id) }
        for id in pending {
            setState(.waiting, for: id)
        }
        await withTaskGroup(of: Void.self) { group in
            for target in targets {
                group.addTask { await self.updateRemote(target, to: version) }
            }
        }
        for id in pending where id != SkyUpdateMachine.localId && !targets.contains(where: { $0.id == id }) {
            machines.removeAll { $0.id == id }
        }
        if pending.contains(SkyUpdateMachine.localId) {
            await updateLocal(to: version)
        }
    }

    private func performRefresh() async {
        let latest: String
        if let latestVersion, let lastCheckedAt, lastCheckedAt.duration(to: .now) < timing.releaseCacheLifetime {
            latest = latestVersion
        } else {
            guard let fetched = try? await releases.latestVersion() else { return }
            lastCheckedAt = .now
            latestVersion = fetched
            latest = fetched
        }

        let targets = remoteTargets()
        let previous = Dictionary(machines.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var next: [SkyUpdateMachine] = []
        if let local = localMachine() {
            var machine = SkyUpdateMachine(
                id: SkyUpdateMachine.localId,
                name: local.name,
                version: local.version,
                state: SkyVersion.isOlder(local.version, than: latest) ? .outdated : .upToDate,
                activeWorkCount: local.activeWorkCount
            )
            if machine.state == .outdated, case .failed(let failure) = previous[machine.id]?.state {
                machine.state = .failed(failure)
            }
            next.append(machine)
        }
        next += targets.map { target in
            var machine = previous[target.id] ?? SkyUpdateMachine(id: target.id, name: target.name)
            if machine.name != target.name {
                machine = SkyUpdateMachine(
                    id: target.id,
                    name: target.name,
                    version: machine.version,
                    state: machine.state,
                    activeWorkCount: machine.activeWorkCount
                )
            }
            return machine
        }
        machines = next

        let client = client
        await withTaskGroup(of: SkyUpdateMachine.self) { group in
            for target in targets {
                group.addTask { await Self.inspect(target, latest: latest, client: client) }
            }
            for await machine in group {
                replace(machine)
            }
        }
        followRunningUpdates()
    }

    private func followRunningUpdates() {
        guard followTask == nil, machines.contains(where: { !$0.isLocal && $0.state.isInProgress }) else { return }
        followTask = Task { [weak self, timing] in
            try? await Task.sleep(for: timing.pollInterval)
            guard !Task.isCancelled, let self else { return }
            self.followTask = nil
            await self.refresh()
        }
    }

    private nonisolated static func inspect(
        _ target: SkyUpdateTarget,
        latest: String,
        client: any SkyHostUpdateClient
    ) async -> SkyUpdateMachine {
        var machine = SkyUpdateMachine(id: target.id, name: target.name)
        do {
            let status = try await client.fetchUpdateStatus(baseURL: target.endpoint, token: target.token)
            machine.version = status.currentVersion
            machine.activeWorkCount = status.activeWorkCount
            if status.state.isInProgress {
                machine.state = .updating(status.state)
            } else if !SkyVersion.isOlder(status.currentVersion, than: latest) {
                machine.state = .upToDate
            } else if !status.supported {
                machine.state = .manualUpdateRequired
            } else if status.state == .failed, status.targetVersion == latest, let error = status.error {
                machine.state = .failed(error)
            } else {
                machine.state = .outdated
            }
        } catch SkyClientError.httpError(statusCode: 404, _, _) {
            do {
                let status = try await client.fetchStatus(baseURL: target.endpoint, token: target.token)
                machine.version = status.productVersion
                machine.activeWorkCount = status.activeWorkCount
                machine.state = SkyVersion.isOlder(status.productVersion, than: latest)
                    ? .manualUpdateRequired
                    : .upToDate
            } catch {
                machine.state = connectionState(for: error)
            }
        } catch {
            machine.state = connectionState(for: error)
        }
        return machine
    }

    private nonisolated static func connectionState(for error: Error) -> SkyMachineUpdateState {
        switch error {
        case SkyClientError.unauthorized, SkyClientError.deviceRevoked:
            return .unauthorized
        default:
            return .unreachable
        }
    }

    private func updateRemote(_ target: SkyUpdateTarget, to version: String) async {
        do {
            let status = try await client.startUpdate(
                baseURL: target.endpoint,
                token: target.token,
                version: version
            )
            apply(status, to: target.id)
        } catch SkyClientError.httpError(_, let code?, _) where code == "update_not_newer" {
            setState(.updating(.restarting), for: target.id)
        } catch {
            setState(.failed(Self.failure(from: error)), for: target.id)
            return
        }

        var waitingSince: ContinuousClock.Instant?
        while !Task.isCancelled {
            try? await Task.sleep(for: timing.pollInterval)
            do {
                let status = try await client.fetchUpdateStatus(baseURL: target.endpoint, token: target.token)
                apply(status, to: target.id)
                if !SkyVersion.isOlder(status.currentVersion, than: version) {
                    setState(.upToDate, for: target.id)
                    return
                }
                switch status.state {
                case .downloading, .verifying, .installing:
                    waitingSince = nil
                case .restarting:
                    waitingSince = waitingSince ?? .now
                case .failed:
                    setState(
                        .failed(status.error ?? SkyUpdateFailure(code: "install_failed", message: "")),
                        for: target.id
                    )
                    return
                case .idle:
                    setState(
                        .failed(
                            SkyUpdateFailure(
                                code: "restart_failed",
                                message: "Host restarted on version \(status.currentVersion)."
                            )
                        ),
                        for: target.id
                    )
                    return
                }
            } catch SkyClientError.unauthorized {
                setState(.unauthorized, for: target.id)
                return
            } catch {
                setState(.updating(.restarting), for: target.id)
                waitingSince = waitingSince ?? .now
            }
            if let waitingSince, waitingSince.duration(to: .now) > timing.restartTimeout {
                setState(
                    .failed(SkyUpdateFailure(code: "restart_timeout", message: "Host did not come back.")),
                    for: target.id
                )
                return
            }
        }
    }

    private func updateLocal(to version: String) async {
        setState(.updating(.downloading), for: SkyUpdateMachine.localId)
        do {
            try await installer.install(version: version) { [weak self] phase in
                Task { @MainActor in
                    guard let self, self.isUpdating else { return }
                    guard case .updating(let current) = self.state(of: SkyUpdateMachine.localId),
                          current != .restarting
                    else { return }
                    self.setState(.updating(phase), for: SkyUpdateMachine.localId)
                }
            }
            setState(.updating(.restarting), for: SkyUpdateMachine.localId)
            relaunch()
        } catch {
            setState(.failed(Self.failure(from: error)), for: SkyUpdateMachine.localId)
        }
    }

    private nonisolated static func failure(from error: Error) -> SkyUpdateFailure {
        switch error {
        case let failure as SkyUpdateFailure:
            return failure
        case SkyClientError.httpError(_, let code?, let message):
            return SkyUpdateFailure(code: code, message: message ?? "")
        case SkyClientError.unauthorized:
            return SkyUpdateFailure(code: "unauthorized", message: error.localizedDescription)
        default:
            return SkyUpdateFailure(code: "connection_failed", message: error.localizedDescription)
        }
    }

    private func apply(_ status: SkyUpdateStatus, to id: String) {
        guard let index = machines.firstIndex(where: { $0.id == id }) else { return }
        machines[index].version = status.currentVersion
        machines[index].activeWorkCount = status.activeWorkCount
        if status.state.isInProgress {
            machines[index].state = .updating(status.state)
        }
    }

    private func state(of id: String) -> SkyMachineUpdateState? {
        machines.first { $0.id == id }?.state
    }

    private func setState(_ state: SkyMachineUpdateState, for id: String) {
        guard let index = machines.firstIndex(where: { $0.id == id }), machines[index].state != state else { return }
        machines[index].state = state
    }

    private func replace(_ machine: SkyUpdateMachine) {
        guard let index = machines.firstIndex(where: { $0.id == machine.id }) else { return }
        machines[index] = machine
    }
}
