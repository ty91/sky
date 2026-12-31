import Foundation
import XCTest
@testable import SkyKit

private struct FixedReleaseSource: SkyReleaseSource {
    var version: String?

    func latestVersion() async throws -> String {
        guard let version else { throw URLError(.notConnectedToInternet) }
        return version
    }
}

private final class EventLog: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [String] = []

    func append(_ entry: String) {
        lock.withLock { entries.append(entry) }
    }

    var all: [String] {
        lock.withLock { entries }
    }
}

private actor ScriptedHosts: SkyHostUpdateClient {
    enum Response {
        case status(SkyUpdateStatus)
        case error(SkyClientError)
        case offline
    }

    private var updateResponses: [String: [Response]]
    private var startResponses: [String: Response]
    private let legacyVersions: [String: String]
    private let log: EventLog

    init(
        updates: [String: [Response]],
        starts: [String: Response] = [:],
        legacyVersions: [String: String] = [:],
        log: EventLog = EventLog()
    ) {
        self.updateResponses = updates
        self.startResponses = starts
        self.legacyVersions = legacyVersions
        self.log = log
    }

    func fetchStatus(baseURL: URL, token: String) async throws -> DaemonStatus {
        guard let version = legacyVersions[baseURL.host ?? ""] else { throw URLError(.cannotConnectToHost) }
        return DaemonStatus(
            instanceId: "instance",
            supervision: DaemonSupervision(mode: .launchd),
            process: DaemonProcess(pid: 1, state: .running, startedAt: "2026-01-01T00:00:00Z", uptimeMs: 1),
            runtime: DaemonRuntime(kind: .standalone, state: .ready),
            productVersion: version,
            agent: DaemonAgent(backend: nil, model: nil),
            activeWorkCount: 0
        )
    }

    func fetchUpdateStatus(baseURL: URL, token: String) async throws -> SkyUpdateStatus {
        let host = baseURL.host ?? ""
        var queue = updateResponses[host] ?? []
        let response = queue.count > 1 ? queue.removeFirst() : queue.first
        updateResponses[host] = queue
        return try resolve(response)
    }

    func startUpdate(baseURL: URL, token: String, version: String) async throws -> SkyUpdateStatus {
        let host = baseURL.host ?? ""
        log.append("start \(host) \(version)")
        return try resolve(startResponses[host])
    }

    private func resolve(_ response: Response?) throws -> SkyUpdateStatus {
        switch response {
        case .status(let status):
            return status
        case .error(let error):
            throw error
        case .offline, nil:
            throw URLError(.cannotConnectToHost)
        }
    }
}

private struct ScriptedInstaller: SkyLocalAppInstaller {
    var failure: SkyUpdateFailure?
    let log: EventLog

    func install(version: String, onPhase: @escaping @Sendable (SkyUpdatePhase) -> Void) async throws {
        log.append("install local \(version)")
        onPhase(.downloading)
        if let failure { throw failure }
        onPhase(.installing)
    }
}

final class SkyFleetUpdaterTests: XCTestCase {
    private func target(_ name: String) -> SkyUpdateTarget {
        SkyUpdateTarget(id: name, name: name, endpoint: URL(string: "http://\(name):4815")!, token: "token")
    }

    private func status(
        _ version: String,
        _ state: SkyUpdatePhase = .idle,
        target: String? = nil,
        error: SkyUpdateFailure? = nil,
        supported: Bool = true
    ) -> ScriptedHosts.Response {
        .status(
            SkyUpdateStatus(
                supported: supported,
                currentVersion: version,
                state: state,
                targetVersion: target,
                error: error
            )
        )
    }

    @MainActor
    private func makeUpdater(
        latest: String? = "0.3.0",
        client: ScriptedHosts,
        names: [String],
        localVersion: String? = "0.2.0",
        installerFailure: SkyUpdateFailure? = nil,
        restartTimeout: Duration = .seconds(5),
        log: EventLog = EventLog()
    ) -> SkyFleetUpdater {
        SkyFleetUpdater(
            releases: FixedReleaseSource(version: latest),
            client: client,
            installer: ScriptedInstaller(failure: installerFailure, log: log),
            timing: SkyFleetUpdater.Timing(pollInterval: .milliseconds(5), restartTimeout: restartTimeout),
            remoteTargets: { names.map(self.target) },
            localMachine: { localVersion.map { SkyLocalMachine(name: "air", version: $0) } },
            relaunch: { log.append("relaunch") }
        )
    }

    @MainActor
    private func states(_ updater: SkyFleetUpdater) -> [String: SkyMachineUpdateState] {
        Dictionary(uniqueKeysWithValues: updater.machines.map { ($0.id, $0.state) })
    }

    func testVersionOrdering() {
        let ordered = ["0.2.9", "0.2.16", "0.3.0-beta.2", "0.3.0-beta.10", "0.3.0", "1.0.0"]
        for (older, newer) in zip(ordered, ordered.dropFirst()) {
            XCTAssertTrue(SkyVersion.isOlder(older, than: newer))
            XCTAssertFalse(SkyVersion.isOlder(newer, than: older))
        }
        XCTAssertFalse(SkyVersion.isOlder("0.3.0", than: "0.3.0"))
        XCTAssertNil(SkyVersion("0.3"))
        XCTAssertNil(SkyVersion("v0.3.0"))
        XCTAssertNil(SkyVersion("0.3.0/../1"))
    }

    @MainActor
    func testRefreshClassifiesEveryMachine() async {
        let failure = SkyUpdateFailure(code: "verification_failed", message: "bad")
        let client = ScriptedHosts(
            updates: [
                "current": [status("0.3.0")],
                "old": [status("0.2.0")],
                "failed": [status("0.2.0", .failed, target: "0.3.0", error: failure)],
                "stale-failure": [status("0.2.0", .failed, target: "0.2.5", error: failure)],
                "source": [status("0.2.0", supported: false)],
                "legacy": [.error(.httpError(statusCode: 404, code: "not_found", message: nil))],
                "legacy-current": [.error(.httpError(statusCode: 404, code: "not_found", message: nil))],
                "revoked": [.error(.unauthorized)],
            ],
            legacyVersions: ["legacy": "0.2.0", "legacy-current": "0.3.0"]
        )
        let updater = makeUpdater(
            client: client,
            names: [
                "current", "old", "failed", "stale-failure", "source", "legacy", "legacy-current", "revoked", "offline",
            ]
        )
        await updater.refresh()
        XCTAssertEqual(
            states(updater),
            [
                "local": .outdated,
                "current": .upToDate,
                "old": .outdated,
                "failed": .failed(failure),
                "stale-failure": .outdated,
                "source": .manualUpdateRequired,
                "legacy": .manualUpdateRequired,
                "legacy-current": .upToDate,
                "revoked": .unauthorized,
                "offline": .unreachable,
            ]
        )
        XCTAssertTrue(updater.canUpdate)
        XCTAssertTrue(updater.needsAttention)
    }

    @MainActor
    func testNoAttentionWhenCurrentOrReleaseUnknown() async {
        let client = ScriptedHosts(updates: ["mini": [status("0.3.0")]])
        let current = makeUpdater(client: client, names: ["mini", "offline"], localVersion: "0.4.0")
        await current.refresh()
        XCTAssertFalse(current.needsAttention)
        XCTAssertFalse(current.canUpdate)

        let unknown = makeUpdater(latest: nil, client: client, names: ["mini"])
        await unknown.refresh()
        XCTAssertNil(unknown.latestVersion)
        XCTAssertFalse(unknown.needsAttention)
    }

    @MainActor
    func testUpdateAllWaitsForHostsThenUpdatesLocalLast() async {
        let log = EventLog()
        let client = ScriptedHosts(
            updates: [
                "mini": [
                    status("0.2.0"),
                    status("0.2.0", .verifying, target: "0.3.0"),
                    status("0.2.0", .restarting, target: "0.3.0"),
                    .offline,
                    .offline,
                    status("0.3.0"),
                ],
                "current": [status("0.3.0")],
            ],
            starts: ["mini": status("0.2.0", .downloading, target: "0.3.0")],
            log: log
        )
        let updater = makeUpdater(client: client, names: ["mini", "current"], log: log)
        await updater.refresh()
        await updater.updateAll()
        XCTAssertEqual(log.all, ["start mini 0.3.0", "install local 0.3.0", "relaunch"])
        XCTAssertEqual(
            states(updater),
            ["local": .updating(.restarting), "mini": .upToDate, "current": .upToDate]
        )
        XCTAssertFalse(updater.isUpdating)
    }

    @MainActor
    func testFailedHostsDoNotBlockOthers() async {
        let log = EventLog()
        let failure = SkyUpdateFailure(code: "release_unavailable", message: "HTTP 404")
        let client = ScriptedHosts(
            updates: [
                "broken": [status("0.2.0"), status("0.2.0", .failed, target: "0.3.0", error: failure)],
                "rolled-back": [status("0.2.0"), status("0.2.0")],
                "gone": [status("0.2.0"), .offline],
                "busy": [status("0.2.0")],
                "good": [status("0.2.0"), status("0.3.0")],
            ],
            starts: [
                "broken": status("0.2.0", .downloading, target: "0.3.0"),
                "rolled-back": status("0.2.0", .downloading, target: "0.3.0"),
                "gone": status("0.2.0", .downloading, target: "0.3.0"),
                "busy": .error(.httpError(statusCode: 409, code: "update_in_progress", message: nil)),
                "good": status("0.2.0", .downloading, target: "0.3.0"),
            ],
            log: log
        )
        let localFailure = SkyUpdateFailure(code: "app_not_writable", message: "denied")
        let updater = makeUpdater(
            client: client,
            names: ["broken", "rolled-back", "gone", "busy", "good"],
            installerFailure: localFailure,
            restartTimeout: .milliseconds(40),
            log: log
        )
        await updater.refresh()
        await updater.updateAll()

        let result = states(updater)
        XCTAssertEqual(result["broken"], .failed(failure))
        XCTAssertEqual(result["good"], .upToDate)
        XCTAssertEqual(result["local"], .failed(localFailure))
        let codes = ["rolled-back", "gone", "busy"].map { id -> String? in
            guard case .failed(let error) = result[id] else { return nil }
            return error.code
        }
        XCTAssertEqual(codes, ["restart_failed", "restart_timeout", "update_in_progress"])
        XCTAssertFalse(log.all.contains("relaunch"))
        XCTAssertTrue(updater.canUpdate)
    }

    @MainActor
    func testRefreshFollowsAnUpdateStartedElsewhere() async throws {
        let client = ScriptedHosts(
            updates: [
                "mini": [status("0.2.0", .downloading, target: "0.3.0"), .offline, status("0.3.0")]
            ]
        )
        let updater = makeUpdater(client: client, names: ["mini"], localVersion: nil)
        await updater.refresh()
        XCTAssertEqual(states(updater), ["mini": .updating(.downloading)])
        XCTAssertFalse(updater.canUpdate)
        try await Task.sleep(for: .milliseconds(60))
        await updater.refresh()
        XCTAssertEqual(states(updater), ["mini": .upToDate])
    }
}
