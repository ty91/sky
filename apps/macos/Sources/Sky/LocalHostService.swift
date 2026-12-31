import AppKit
import Darwin
import Foundation
import ServiceManagement
import SkyKit

enum HostAction: Sendable {
    case status
    case register
    case start
    case stop
    case restart
    case unregister
    case openSettings
    case recover
}

enum HostRegistration: String, Sendable, Equatable {
    case notRegistered
    case enabled
    case requiresApproval
    case notFound
}

enum HostState: String, Sendable, Equatable {
    case notRegistered
    case approvalRequired
    case running
    case starting
    case stopping
    case stopped
    case startupFailed
    case connectionFailed
    case conflict
}

struct HostSnapshot: Sendable, Equatable {
    let registration: HostRegistration
    let hostState: HostState
    let daemon: UDSDaemonStatus?
    let detail: String?
    let skyHome: String
    let canManage: Bool
    let canRecover: Bool
    let recoveryDetail: String?
}

struct HostBuildInfo: Sendable, Equatable {
    let appVersion: String
    let hostVersion: String
    let target: String
    let revision: String
    let mode: String
}

enum HostServiceError: Error, LocalizedError, Sendable {
    case service(code: String, message: String)
    case buildInfo(String)

    var errorDescription: String? {
        switch self {
        case .service(let code, let message):
            return "\(message) (\(code))"
        case .buildInfo(let message):
            return message
        }
    }
}

private struct HostBuildFile: Decodable {
    let version: String
    let target: String
    let revision: String
}

private struct LaunchdJob {
    var program: URL?
    var pid: Int?
    var lastExit: Int?
    var lastExitReason: String?
    var spawnFailed: Bool = false
    var appManaged: Bool = false
    var parentBundle: String?
    var executableRemoved: Bool = false

    var failed: Bool {
        spawnFailed || lastExitReason != nil || (lastExit != nil && lastExit != 0)
    }

    var launching: Bool {
        appManaged && program?.path == "/usr/libexec/xpcproxy"
    }
}

private enum SocketProbeState {
    case missing
    case stale
    case live
    case unsafe
}

private struct CommandOutput {
    let status: Int32
    let stdout: String
    let stderr: String
}

final class LocalHostService: @unchecked Sendable {
    private static let plistName = "com.jakdo.sky.skyd.plist"
    private static let defaultLabel = "com.ty91.skyd"
    private static let serviceLock = NSLock()

    private let homeURL: URL
    private let skyHomeURL: URL
    private let bundleURL: URL
    private let executableURL: URL
    private let target: String
    private let bundleIdentifier: String
    private let udsClient: UnixSocketClient

    static func perform(_ action: HostAction) throws -> HostSnapshot {
        try requireLocalHostSupport()
        serviceLock.lock()
        defer { serviceLock.unlock() }
        let service = try LocalHostService()
        return try service.apply(action)
    }

    static func readBuildInfo(
        resourcePath: String,
        appVersion: String,
        isDev: Bool
    ) throws -> HostBuildInfo {
        let baseURL = URL(fileURLWithPath: resourcePath)
        var isDirectory: ObjCBool = false
        let fileURL: URL
        if FileManager.default.fileExists(atPath: baseURL.path, isDirectory: &isDirectory), !isDirectory.boolValue {
            fileURL = baseURL
        } else {
            fileURL = baseURL.appendingPathComponent("build-info.json", isDirectory: false)
        }
        let data: Data
        do {
            data = try Data(contentsOf: fileURL)
        } catch {
            throw HostServiceError.buildInfo(error.localizedDescription)
        }
        let parsed: HostBuildFile
        do {
            parsed = try JSONDecoder().decode(HostBuildFile.self, from: data)
        } catch {
            throw HostServiceError.buildInfo(error.localizedDescription)
        }
        return HostBuildInfo(
            appVersion: appVersion,
            hostVersion: parsed.version,
            target: parsed.target,
            revision: parsed.revision,
            mode: isDev ? "development" : "bundle"
        )
    }

    static func resolveSkyHomeURL() -> URL {
        let bundleURL = Bundle.main.bundleURL
        let plistURL = bundleURL
            .appendingPathComponent("Contents", isDirectory: true)
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("LaunchAgents", isDirectory: true)
            .appendingPathComponent(plistName, isDirectory: false)
        if let data = try? Data(contentsOf: plistURL),
           let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
           let env = plist["EnvironmentVariables"] as? [String: Any],
           let configuredHome = env["SKY_HOME"] as? String,
           configuredHome.hasPrefix("/") {
            return URL(fileURLWithPath: configuredHome, isDirectory: true)
        }
        if let envHome = ProcessInfo.processInfo.environment["SKY_HOME"], !envHome.isEmpty {
            return URL(fileURLWithPath: envHome, isDirectory: true)
        }
        return URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
            .appendingPathComponent(".sky", isDirectory: true)
    }

    private static func requireLocalHostSupport() throws {
        guard SkyAppVariant.current.supportsLocalHost else {
            throw HostServiceError.service(
                code: "local_host_unavailable",
                message: "개발용 앱에서는 로컬 호스트를 관리할 수 없습니다."
            )
        }
    }

    static func makeUDSClient() throws -> UnixSocketClient {
        try requireLocalHostSupport()
        let socketPath = resolveSkyHomeURL()
            .appendingPathComponent("run", isDirectory: true)
            .appendingPathComponent("skyd.sock", isDirectory: false)
            .path
        return UnixSocketClient(socketPath: socketPath)
    }

    static func provisionLocalConnection(deviceName: String) throws -> UDSLocalTokenGrant {
        try makeUDSClient().provisionLocalToken(name: deviceName)
    }

    static func createPairingCode(label: String? = nil) throws -> PairingCodeGrant {
        try makeUDSClient().createPairingCode(label: label)
    }

    static func listDevices() throws -> [PairedDevice] {
        try makeUDSClient().listDevices()
    }

    static func revokeDevice(id: String) throws -> Bool {
        try makeUDSClient().revokeDevice(id: id)
    }

    private init() throws {
        let bundle = Bundle.main
        let bundleURL = bundle.bundleURL
        let contentsURL = bundleURL.appendingPathComponent("Contents", isDirectory: true)
        let plistURL = contentsURL
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("LaunchAgents", isDirectory: true)
            .appendingPathComponent(Self.plistName, isDirectory: false)

        let plistData: Data
        do {
            plistData = try Data(contentsOf: plistURL)
        } catch {
            throw HostServiceError.service(
                code: "bundle_required",
                message: "설치된 Sky.app에서 실행해 주세요: \(error.localizedDescription)"
            )
        }

        guard let config = try? PropertyListSerialization.propertyList(from: plistData, format: nil) as? [String: Any] else {
            throw HostServiceError.service(code: "invalid_bundle", message: "LaunchAgent plist를 읽을 수 없습니다.")
        }

        guard let label = config["Label"] as? String, !label.isEmpty else {
            throw HostServiceError.service(code: "invalid_bundle", message: "LaunchAgent Label이 없습니다.")
        }

        guard let bundleIdentifier = bundle.bundleIdentifier, !bundleIdentifier.isEmpty else {
            throw HostServiceError.service(code: "invalid_bundle", message: "앱 bundle ID가 없습니다.")
        }

        let homeURL = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
        let skyHomeURL: URL
        if let env = config["EnvironmentVariables"] as? [String: Any],
           let configuredHome = env["SKY_HOME"] as? String {
            guard configuredHome.hasPrefix("/") else {
                throw HostServiceError.service(code: "invalid_home", message: "LaunchAgent의 SKY_HOME은 절대 경로여야 합니다.")
            }
            skyHomeURL = URL(fileURLWithPath: configuredHome, isDirectory: true)
        } else if let envHome = ProcessInfo.processInfo.environment["SKY_HOME"], !envHome.isEmpty {
            guard envHome.hasPrefix("/") else {
                throw HostServiceError.service(code: "invalid_home", message: "SKY_HOME은 절대 경로여야 합니다.")
            }
            skyHomeURL = URL(fileURLWithPath: envHome, isDirectory: true)
        } else {
            skyHomeURL = homeURL.appendingPathComponent(".sky", isDirectory: true)
        }

        let socketPath = skyHomeURL
            .appendingPathComponent("run", isDirectory: true)
            .appendingPathComponent("skyd.sock", isDirectory: false)
            .path

        self.homeURL = homeURL
        self.skyHomeURL = skyHomeURL
        self.bundleURL = bundleURL
        self.executableURL = contentsURL
            .appendingPathComponent("MacOS", isDirectory: true)
            .appendingPathComponent("skyd", isDirectory: false)
        self.target = "gui/\(getuid())/\(label)"
        self.bundleIdentifier = bundleIdentifier
        self.udsClient = UnixSocketClient(socketPath: socketPath)
    }

    private func appService() -> SMAppService {
        SMAppService.agent(plistName: Self.plistName)
    }

    private func currentRegistration() -> HostRegistration {
        switch appService().status {
        case .enabled:
            return .enabled
        case .requiresApproval:
            return .requiresApproval
        case .notRegistered:
            return .notRegistered
        case .notFound:
            return .notFound
        @unknown default:
            return .notFound
        }
    }

    private func registerService() throws {
        do {
            try appService().register()
        } catch {
            throw HostServiceError.service(code: "registration_failed", message: error.localizedDescription)
        }
    }

    private func unregisterService() throws {
        do {
            try appService().unregister()
        } catch {
            throw HostServiceError.service(code: "unregistration_failed", message: error.localizedDescription)
        }
    }

    private func apply(_ action: HostAction) throws -> HostSnapshot {
        switch action {
        case .status:
            return try inspect()
        case .openSettings:
            SMAppService.openSystemSettingsLoginItems()
            return try inspect()
        case .recover:
            return try recover()
        case .register, .start:
            let before = try assertOwned()
            if before.registration == .requiresApproval {
                return before
            }
            if try fetchJob() == nil {
                if before.registration == .enabled {
                    try unregisterService()
                }
                do {
                    try registerService()
                } catch {
                    if currentRegistration() == .requiresApproval {
                        return try inspect()
                    }
                    throw error
                }
                if try fetchJob() == nil && currentRegistration() == .enabled {
                    _ = try? runProcess("/bin/launchctl", arguments: ["kickstart", "-k", target])
                }
            }
            return try waitForStart(previousInstanceId: nil)
        case .stop:
            _ = try assertOwned()
            try stopJob()
            return try inspect()
        case .unregister:
            _ = try assertOwned()
            try stopJob()
            let reg = currentRegistration()
            if reg == .enabled || reg == .requiresApproval {
                try unregisterService()
            }
            return try inspect()
        case .restart:
            let before = try assertOwned()
            guard let daemon = before.daemon else {
                throw HostServiceError.service(
                    code: "connection_failed",
                    message: "실행 중인 호스트에 연결할 수 없습니다."
                )
            }
            do {
                try udsClient.requestRestart()
            } catch {
                throw HostServiceError.service(code: "restart_failed", message: error.localizedDescription)
            }
            return try waitForStart(previousInstanceId: daemon.instanceId)
        }
    }

    private func inspect() throws -> HostSnapshot {
        let defaultTarget = "gui/\(getuid())/\(Self.defaultLabel)"
        if target != defaultTarget {
            let output = try runProcess("/bin/launchctl", arguments: ["print", defaultTarget])
            if output.status == 0 {
                throw HostServiceError.service(
                    code: "installation_conflict",
                    message: "기본 Sky 서비스가 등록되어 있습니다. 별도 호스트를 동시에 시작할 수 없습니다."
                )
            }
            if output.status != 113 {
                throw HostServiceError.service(
                    code: "service_inspection_failed",
                    message: output.stderr
                )
            }
        }

        let registration = currentRegistration()
        let job = try fetchJob()

        if let conflictDetail = detectConflict(job: job) {
            return HostSnapshot(
                registration: registration,
                hostState: .conflict,
                daemon: nil,
                detail: conflictDetail,
                skyHome: skyHomeURL.path,
                canManage: false,
                canRecover: false,
                recoveryDetail: nil
            )
        }

        let daemon: UDSDaemonStatus?
        let detail: String?
        do {
            try validateSocket()
            let status = try udsClient.fetchStatus()
            if job?.pid == status.process.pid {
                daemon = status
                detail = nil
            } else {
                return HostSnapshot(
                    registration: registration,
                    hostState: .conflict,
                    daemon: nil,
                    detail: "소켓 응답의 프로세스가 앱 서비스와 일치하지 않습니다.",
                    skyHome: skyHomeURL.path,
                    canManage: false,
                    canRecover: false,
                    recoveryDetail: nil
                )
            }
        } catch {
            daemon = nil
            detail = job.map { failureDetail(job: $0, socketError: error.localizedDescription) }
        }

        let hostState = classify(registration: registration, job: job, daemon: daemon)
        var canRecover = false
        var recoveryDetail: String?
        if hostState == .startupFailed, let job {
            switch recoveryEligibility(registration: registration, job: job) {
            case .success:
                canRecover = true
            case .failure(let error):
                recoveryDetail = error.localizedDescription
            }
        }

        let canManage = job.map { ownsRunningJob($0) } ?? true
        return HostSnapshot(
            registration: registration,
            hostState: hostState,
            daemon: daemon,
            detail: detail,
            skyHome: skyHomeURL.path,
            canManage: canManage,
            canRecover: canRecover,
            recoveryDetail: recoveryDetail
        )
    }

    private func assertOwned() throws -> HostSnapshot {
        let snapshot = try inspect()
        if snapshot.hostState == .conflict {
            throw HostServiceError.service(
                code: "installation_conflict",
                message: snapshot.detail ?? "기존 설치와 충돌했습니다."
            )
        }
        if !snapshot.canManage {
            throw HostServiceError.service(
                code: "ownership_unverified",
                message: "호스트 실행 경로를 아직 확인할 수 없습니다. 기동 중이면 기다려 주세요."
            )
        }
        return snapshot
    }

    private func ownsRunningJob(_ job: LaunchdJob) -> Bool {
        guard job.pid != nil,
              !job.launching,
              job.appManaged,
              job.parentBundle == bundleIdentifier
        else {
            return false
        }
        if job.executableRemoved {
            return true
        }
        guard let program = job.program else {
            return false
        }
        let actual = program.resolvingSymlinksInPath().standardizedFileURL
        let expected = executableURL.resolvingSymlinksInPath().standardizedFileURL
        return actual == expected
    }

    private func detectConflict(job: LaunchdJob?) -> String? {
        let legacyDirectories = [
            homeURL.appendingPathComponent("Library/LaunchAgents", isDirectory: true),
            URL(fileURLWithPath: "/Library/LaunchAgents", isDirectory: true),
        ]
        for directory in legacyDirectories {
            let legacyPath = directory
                .appendingPathComponent("\(Self.defaultLabel).plist", isDirectory: false)
                .path
            if pathExistsLstat(legacyPath) {
                return "기존 CLI LaunchAgent가 있습니다: \(legacyPath). 기존 CLI에서 서비스를 해제한 뒤 다시 시도해 주세요."
            }
        }

        if let job {
            let expected = executableURL.resolvingSymlinksInPath().standardizedFileURL
            let actual = job.program?.resolvingSymlinksInPath().standardizedFileURL
            let ownService = job.appManaged
                && job.parentBundle == bundleIdentifier
                && (job.pid == nil || job.launching || job.executableRemoved)
            if actual != expected && !ownService {
                return "다른 Sky 설치가 사용자 호스트 서비스를 소유하고 있습니다 (\(actual?.path ?? "unknown")). 해당 설치에서 서비스를 해제해 주세요."
            }
        } else {
            switch probeSocket(in: skyHomeURL) {
            case .missing, .stale:
                break
            case .live:
                return "관리되지 않는 호스트가 실행 중입니다. 해당 호스트를 중지한 뒤 다시 시도해 주세요."
            case .unsafe:
                return "안전하지 않은 호스트 소켓 경로가 있습니다. 해당 경로를 확인한 뒤 다시 시도해 주세요."
            }
        }

        let defaultHome = homeURL.appendingPathComponent(".sky", isDirectory: true)
        if skyHomeURL.standardizedFileURL != defaultHome.standardizedFileURL {
            switch probeSocket(in: defaultHome) {
            case .missing, .stale:
                break
            case .live, .unsafe:
                return "기본 Sky home에 다른 호스트의 소켓이 있습니다. 기존 호스트를 먼저 중지해 주세요."
            }
        }

        return nil
    }

    private func probeSocket(in homeDirectory: URL) -> SocketProbeState {
        let runDirectory = homeDirectory.appendingPathComponent("run", isDirectory: true)
        let socketURL = runDirectory.appendingPathComponent("skyd.sock", isDirectory: false)
        let checks: [(URL, Bool)] = [
            (homeDirectory, false),
            (runDirectory, false),
            (socketURL, true),
        ]
        let uid = getuid()
        for (url, expectSocket) in checks {
            var statBuf = stat()
            if lstat(url.path, &statBuf) != 0 {
                return errno == ENOENT ? .missing : .unsafe
            }
            let fileType = statBuf.st_mode & S_IFMT
            let isSymlink = fileType == S_IFLNK
            let isDir = fileType == S_IFDIR
            let isSocket = fileType == S_IFSOCK
            if statBuf.st_uid != uid
                || isSymlink
                || (expectSocket && !isSocket)
                || (!expectSocket && !isDir) {
                return .unsafe
            }
        }

        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            return .live
        }
        defer {
            Darwin.close(fd)
        }

        var noSigPipe: Int32 = 1
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
        let flags = fcntl(fd, F_GETFL, 0)
        if flags >= 0 {
            _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
        }

        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketURL.path.utf8)
        let maxLength = MemoryLayout.size(ofValue: address.sun_path)
        guard pathBytes.count < maxLength else {
            return .unsafe
        }
        withUnsafeMutableBytes(of: &address.sun_path) { buffer in
            for (index, byte) in pathBytes.enumerated() {
                buffer[index] = byte
            }
            buffer[pathBytes.count] = 0
        }
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)

        let connectResult = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockaddrPointer in
                Darwin.connect(fd, sockaddrPointer, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        if connectResult == 0 {
            return .live
        }
        let code = errno
        if code == ENOENT {
            return .missing
        }
        if code == ECONNREFUSED {
            return .stale
        }
        return .live
    }

    private func validateSocket() throws {
        let checks: [(URL, Bool)] = [
            (skyHomeURL, false),
            (skyHomeURL.appendingPathComponent("run", isDirectory: true), false),
            (skyHomeURL.appendingPathComponent("run/skyd.sock", isDirectory: false), true),
        ]
        let uid = getuid()
        for (url, expectSocket) in checks {
            var statBuf = stat()
            guard lstat(url.path, &statBuf) == 0 else {
                throw HostServiceError.service(
                    code: "socket_missing",
                    message: String(cString: strerror(errno))
                )
            }
            let fileType = statBuf.st_mode & S_IFMT
            let isSymlink = fileType == S_IFLNK
            let isDir = fileType == S_IFDIR
            let isSocket = fileType == S_IFSOCK
            if statBuf.st_uid != uid
                || isSymlink
                || (expectSocket && !isSocket)
                || (!expectSocket && !isDir) {
                throw HostServiceError.service(
                    code: "unsafe_socket",
                    message: "안전하지 않은 호스트 경로입니다: \(url.path)"
                )
            }
        }
    }

    private func classify(
        registration: HostRegistration,
        job: LaunchdJob?,
        daemon: UDSDaemonStatus?
    ) -> HostState {
        if let daemon {
            if daemon.process.state == .stopping {
                return .stopping
            }
            switch daemon.runtime.state {
            case .starting:
                return .starting
            case .draining:
                return .stopping
            case .ready, .needsConfiguration, .degraded:
                return .running
            }
        }

        switch registration {
        case .requiresApproval:
            return .approvalRequired
        case .notRegistered:
            return .notRegistered
        case .notFound:
            return job == nil ? .notRegistered : .startupFailed
        case .enabled:
            guard let job else {
                return .stopped
            }
            if job.launching {
                return .starting
            }
            if job.pid != nil {
                return .connectionFailed
            }
            if job.failed {
                return .startupFailed
            }
            return .starting
        }
    }

    private func failureDetail(job: LaunchdJob, socketError: String) -> String {
        if job.pid == nil && job.lastExitReason == "OS_REASON_CODESIGNING" {
            return "macOS가 코드 서명 검증 단계에서 호스트 실행을 차단했습니다. 서비스 복구로 등록 정보를 갱신해 주세요."
        }
        if job.pid == nil, let code = job.lastExit {
            if code == 78 {
                return "macOS가 호스트를 시작하지 못했습니다 (종료 코드 78). 서비스 복구를 시도해 주세요."
            }
            if code != 0 {
                return "호스트가 종료됐습니다 (종료 코드 \(code)). 서비스 복구를 시도해 주세요."
            }
        }
        if job.pid == nil && job.failed {
            return "macOS가 호스트를 시작하지 못했습니다. 서비스 복구를 시도해 주세요."
        }
        return "호스트의 제어 연결을 확인하지 못했습니다: \(socketError)"
    }

    private func recoveryEligibility(registration: HostRegistration, job: LaunchdJob) -> Result<Void, HostServiceError> {
        guard registration == .enabled,
              job.pid == nil,
              job.appManaged,
              job.parentBundle == bundleIdentifier,
              job.failed
        else {
            return .failure(.service(
                code: "recovery_unavailable",
                message: "실행 중이거나 소유권을 확인할 수 없는 서비스는 복구하지 않습니다."
            ))
        }

        switch probeSocket(in: skyHomeURL) {
        case .missing, .stale:
            break
        case .live, .unsafe:
            return .failure(.service(
                code: "recovery_unavailable",
                message: "호스트 소켓이 남아 있어 자동으로 정리할 수 없습니다."
            ))
        }

        let currentCanonical = bundleURL.resolvingSymlinksInPath().standardizedFileURL
        let registeredURLs = NSWorkspace.shared.urlsForApplications(withBundleIdentifier: bundleIdentifier)
        var foundCurrent = false
        for candidate in registeredURLs {
            guard FileManager.default.fileExists(atPath: candidate.path) else {
                continue
            }
            let canonical = candidate.resolvingSymlinksInPath().standardizedFileURL
            if canonical == currentCanonical {
                foundCurrent = true
            } else {
                return .failure(.service(
                    code: "recovery_unavailable",
                    message: "같은 식별자의 다른 앱이 등록돼 있어 복구를 중단합니다: \(canonical.path)"
                ))
            }
        }
        if !foundCurrent {
            return .failure(.service(
                code: "recovery_unavailable",
                message: "현재 앱의 macOS 경로 등록을 확인할 수 없습니다."
            ))
        }
        return .success(())
    }

    private func recover() throws -> HostSnapshot {
        let before = try inspect()
        if before.hostState == .conflict {
            throw HostServiceError.service(
                code: "installation_conflict",
                message: before.detail ?? "기존 설치와 충돌했습니다."
            )
        }
        guard let job = try fetchJob() else {
            throw HostServiceError.service(
                code: "recovery_unavailable",
                message: "실패한 서비스가 없습니다. 호스트 시작을 사용해 주세요."
            )
        }
        if case .failure(let error) = recoveryEligibility(registration: currentRegistration(), job: job) {
            throw error
        }

        let verifyOutput = try runProcess(
            "/usr/bin/codesign",
            arguments: ["--verify", "--deep", "--strict", bundleURL.path]
        )
        guard verifyOutput.status == 0 else {
            throw HostServiceError.service(
                code: "invalid_bundle",
                message: "앱 서명 검증에 실패했습니다. 원본 배포 앱을 다시 설치해 주세요."
            )
        }

        try unregisterService()
        let deadline = Date().addingTimeInterval(15)
        while true {
            let reg = currentRegistration()
            if try fetchJob() == nil && (reg == .notRegistered || reg == .notFound) {
                break
            }
            if Date() >= deadline {
                throw HostServiceError.service(
                    code: "recovery_requires_restart",
                    message: "macOS가 서비스 등록 해제를 완료하지 못했습니다. Mac을 재시동한 뒤 다시 시도해 주세요."
                )
            }
            Thread.sleep(forTimeInterval: 0.25)
        }

        let lsregisterPath = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
        let lsOutput = try runProcess(lsregisterPath, arguments: ["-f", bundleURL.path])
        guard lsOutput.status == 0 else {
            throw HostServiceError.service(
                code: "registration_failed",
                message: "현재 앱의 macOS 경로 등록을 갱신하지 못했습니다."
            )
        }

        let midSnapshot = try inspect()
        let midJob = try fetchJob()
        if midSnapshot.hostState == .conflict || midJob != nil {
            throw HostServiceError.service(
                code: "installation_conflict",
                message: "복구 중 다른 서비스가 나타났습니다. 새로고침으로 상태를 확인해 주세요."
            )
        }

        do {
            try registerService()
        } catch {
            if currentRegistration() == .requiresApproval {
                return try inspect()
            }
            throw error
        }

        do {
            return try waitForStart(previousInstanceId: nil)
        } catch let error as HostServiceError {
            if case .service(let code, _) = error, code == "startup_failed" {
                throw HostServiceError.service(
                    code: "recovery_requires_restart",
                    message: "서비스 등록을 갱신했지만 호스트가 시작되지 않았습니다. Mac을 재시동한 뒤 다시 시도해 주세요."
                )
            }
            throw error
        }
    }

    private func waitForStart(previousInstanceId: String?) throws -> HostSnapshot {
        let timeout: TimeInterval = previousInstanceId == nil ? 30 : 150
        let deadline = Date().addingTimeInterval(timeout)
        while true {
            let snapshot = try inspect()
            if snapshot.hostState == .conflict {
                throw HostServiceError.service(
                    code: "installation_conflict",
                    message: snapshot.detail ?? "기존 설치와 충돌했습니다."
                )
            }
            if snapshot.registration == .requiresApproval {
                return snapshot
            }
            if snapshot.hostState == .running,
               let daemon = snapshot.daemon,
               daemon.instanceId != previousInstanceId {
                return snapshot
            }
            if Date() >= deadline {
                let code = snapshot.hostState == .connectionFailed ? "connection_failed" : "startup_failed"
                throw HostServiceError.service(
                    code: code,
                    message: "호스트의 기동을 확인하지 못했습니다: \(snapshot.hostState.rawValue). \(snapshot.detail ?? "")"
                )
            }
            Thread.sleep(forTimeInterval: 0.25)
        }
    }

    private func stopJob() throws {
        guard let job = try fetchJob() else {
            return
        }
        let output = try runProcess("/bin/launchctl", arguments: ["bootout", target])
        if output.status != 0 && output.status != 113 {
            throw HostServiceError.service(code: "stop_failed", message: output.stderr)
        }

        let socketPath = skyHomeURL.appendingPathComponent("run/skyd.sock", isDirectory: false).path
        let deadline = Date().addingTimeInterval(35)
        while true {
            let alive = job.pid.map { Darwin.kill(pid_t($0), 0) == 0 } ?? false
            if !alive {
                switch probeSocket(in: skyHomeURL) {
                case .missing:
                    return
                case .stale:
                    _ = unlink(socketPath)
                    return
                case .live, .unsafe:
                    break
                }
            }
            if Date() >= deadline {
                throw HostServiceError.service(
                    code: "stop_timeout",
                    message: "호스트 종료와 소켓 정리를 확인하지 못했습니다."
                )
            }
            Thread.sleep(forTimeInterval: 0.1)
        }
    }

    private func fetchJob() throws -> LaunchdJob? {
        let output = try runProcess("/bin/launchctl", arguments: ["print", target])
        if output.status == 0 {
            var job = parseJob(output.stdout)
            if let pid = job.pid {
                if let resolved = resolveProcessPath(pid: Int32(pid)) {
                    job.program = URL(fileURLWithPath: resolved)
                    job.executableRemoved = !pathExistsLstat(resolved)
                } else {
                    job.executableRemoved = kill(Int32(pid), 0) == 0
                }
            }
            return job
        }
        if output.status == 113 {
            return nil
        }
        throw HostServiceError.service(code: "service_inspection_failed", message: output.stderr)
    }

    private func parseJob(_ output: String) -> LaunchdJob {
        let lines = output.split(whereSeparator: \.isNewline)
        func field(_ name: String) -> String? {
            let prefix = "\t\(name) = "
            for line in lines {
                if line.hasPrefix(prefix) {
                    return String(line.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
                }
            }
            return nil
        }

        let program = field("program").map { URL(fileURLWithPath: $0) }
        let pid = field("pid").flatMap { Int($0) }
        let lastExit = field("last exit code")
            .flatMap { $0.split(separator: ":").first }
            .flatMap { Int($0.trimmingCharacters(in: .whitespaces)) }
        let lastExitReason = field("last exit reason")
        let spawnFailed = field("job state") == "spawn failed"
        let managedBy = field("managed_by")
        let programIdentifier = field("program identifier")
        let appManaged = managedBy == "com.apple.xpc.ServiceManagement"
            && (programIdentifier?.hasPrefix("Contents/MacOS/skyd (mode: ") ?? false)
        let parentBundle = field("parent bundle identifier")

        return LaunchdJob(
            program: program,
            pid: pid,
            lastExit: lastExit,
            lastExitReason: lastExitReason,
            spawnFailed: spawnFailed,
            appManaged: appManaged,
            parentBundle: parentBundle
        )
    }

    private func resolveProcessPath(pid: Int32) -> String? {
        var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
        guard length > 0 else { return nil }
        let bytes = buffer.prefix(Int(length)).map { UInt8(bitPattern: $0) }
        return String(bytes: bytes, encoding: .utf8)
    }

    private func pathExistsLstat(_ path: String) -> Bool {
        var statBuf = stat()
        return lstat(path, &statBuf) == 0
    }

    private func runProcess(_ executable: String, arguments: [String]) throws -> CommandOutput {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments

        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        process.standardOutput = stdoutPipe
        process.standardError = stderrPipe

        do {
            try process.run()
        } catch {
            throw HostServiceError.service(code: "process_failed", message: error.localizedDescription)
        }

        let stdoutData = stdoutPipe.fileHandleForReading.readDataToEndOfFile()
        let stderrData = stderrPipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()

        return CommandOutput(
            status: process.terminationStatus,
            stdout: String(data: stdoutData, encoding: .utf8) ?? "",
            stderr: String(data: stderrData, encoding: .utf8) ?? ""
        )
    }
}
