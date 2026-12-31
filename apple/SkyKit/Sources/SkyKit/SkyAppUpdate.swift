import Foundation

public enum SkyUpdatePhase: String, Codable, Sendable, Equatable, Hashable {
    case idle
    case downloading
    case verifying
    case installing
    case restarting
    case failed

    public var isInProgress: Bool {
        switch self {
        case .downloading, .verifying, .installing, .restarting:
            return true
        case .idle, .failed:
            return false
        }
    }
}

public struct SkyUpdateFailure: Error, Codable, Sendable, Equatable, Hashable {
    public let code: String
    public let message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }
}

public struct SkyUpdateStatus: Codable, Sendable, Equatable, Hashable {
    public let supported: Bool
    public let currentVersion: String
    public let state: SkyUpdatePhase
    public let targetVersion: String?
    public let error: SkyUpdateFailure?
    public let activeWorkCount: Int

    public init(
        supported: Bool,
        currentVersion: String,
        state: SkyUpdatePhase = .idle,
        targetVersion: String? = nil,
        error: SkyUpdateFailure? = nil,
        activeWorkCount: Int = 0
    ) {
        self.supported = supported
        self.currentVersion = currentVersion
        self.state = state
        self.targetVersion = targetVersion
        self.error = error
        self.activeWorkCount = activeWorkCount
    }
}

public struct SkyVersion: Sendable, Comparable, CustomStringConvertible {
    private let numbers: [Int]
    private let prerelease: [String]
    public let description: String

    public init?(_ value: String) {
        let parts = value.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        let components = parts[0].split(separator: ".", omittingEmptySubsequences: false)
        let numbers = components.compactMap { component -> Int? in
            guard !component.isEmpty, component.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
            return Int(component)
        }
        guard components.count == 3, numbers.count == 3 else { return nil }
        var prerelease: [String] = []
        if parts.count == 2 {
            prerelease = parts[1].split(separator: ".", omittingEmptySubsequences: false).map(String.init)
            let isValid = prerelease.allSatisfy { identifier in
                !identifier.isEmpty && identifier.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
            }
            guard isValid else { return nil }
        }
        self.numbers = numbers
        self.prerelease = prerelease
        self.description = value
    }

    public static func == (left: SkyVersion, right: SkyVersion) -> Bool {
        left.numbers == right.numbers && left.prerelease == right.prerelease
    }

    public static func < (left: SkyVersion, right: SkyVersion) -> Bool {
        if left.numbers != right.numbers {
            return left.numbers.lexicographicallyPrecedes(right.numbers)
        }
        if left.prerelease.isEmpty || right.prerelease.isEmpty {
            return !left.prerelease.isEmpty && right.prerelease.isEmpty
        }
        for (a, b) in zip(left.prerelease, right.prerelease) where a != b {
            switch (Int(a), Int(b)) {
            case let (aNumber?, bNumber?):
                return aNumber < bNumber
            case (_?, nil):
                return true
            case (nil, _?):
                return false
            case (nil, nil):
                return a < b
            }
        }
        return left.prerelease.count < right.prerelease.count
    }

    public static func isOlder(_ version: String, than other: String) -> Bool {
        guard let version = SkyVersion(version), let other = SkyVersion(other) else { return false }
        return version < other
    }
}

public protocol SkyReleaseSource: Sendable {
    func latestVersion() async throws -> String
}

private final class RedirectBlocker: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

public final class SkyGitHubReleaseSource: SkyReleaseSource, Sendable {
    public static let defaultBaseURL = URL(string: "https://github.com/ty91/sky/releases")!

    private let session: URLSession
    private let baseURL: URL

    public init(
        session: URLSession = .shared,
        baseURL: URL? = ProcessInfo.processInfo.environment["SKY_RELEASE_BASE_URL"].flatMap(URL.init(string:))
    ) {
        self.session = session
        self.baseURL = baseURL ?? Self.defaultBaseURL
    }

    public func latestVersion() async throws -> String {
        var request = URLRequest(url: baseURL.appendingPathComponent("latest"))
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 15
        let (_, response) = try await session.data(for: request, delegate: RedirectBlocker())
        guard let http = response as? HTTPURLResponse,
              (300..<400).contains(http.statusCode),
              let location = http.value(forHTTPHeaderField: "Location"),
              let url = URL(string: location, relativeTo: baseURL),
              url.deletingLastPathComponent().lastPathComponent == "tag",
              url.lastPathComponent.hasPrefix("v")
        else {
            throw SkyClientError.invalidResponse
        }
        let version = String(url.lastPathComponent.dropFirst())
        guard SkyVersion(version) != nil else {
            throw SkyClientError.invalidResponse
        }
        return version
    }
}

public protocol SkyHostUpdateClient: Sendable {
    func fetchStatus(baseURL: URL, token: String) async throws -> DaemonStatus
    func fetchUpdateStatus(baseURL: URL, token: String) async throws -> SkyUpdateStatus
    func startUpdate(baseURL: URL, token: String, version: String) async throws -> SkyUpdateStatus
}

public protocol SkyLocalAppInstaller: Sendable {
    func install(version: String, onPhase: @escaping @Sendable (SkyUpdatePhase) -> Void) async throws
}
