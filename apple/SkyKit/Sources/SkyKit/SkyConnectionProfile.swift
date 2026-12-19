import Foundation

public enum SkyEndpointError: Error, LocalizedError, Sendable, Equatable {
    case empty
    case invalidURL
    case unsupportedScheme(String)
    case missingHost

    public var errorDescription: String? {
        switch self {
        case .empty:
            return "Endpoint URL is empty."
        case .invalidURL:
            return "Endpoint URL is invalid."
        case .unsupportedScheme(let scheme):
            return "Unsupported endpoint scheme: \(scheme)."
        case .missingHost:
            return "Endpoint URL is missing a host."
        }
    }
}

public enum SkyEndpointNormalizer {
    public static func normalize(_ raw: String) throws -> URL {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw SkyEndpointError.empty
        }
        guard var components = URLComponents(string: trimmed) else {
            throw SkyEndpointError.invalidURL
        }
        guard let rawScheme = components.scheme?.lowercased(), !rawScheme.isEmpty else {
            throw SkyEndpointError.invalidURL
        }
        guard rawScheme == "http" || rawScheme == "https" else {
            throw SkyEndpointError.unsupportedScheme(rawScheme)
        }
        guard let rawHost = components.host?.lowercased(), !rawHost.isEmpty else {
            throw SkyEndpointError.missingHost
        }

        components.scheme = rawScheme
        components.host = rawHost
        components.query = nil
        components.fragment = nil

        var path = components.path
        while path.hasSuffix("/") {
            path.removeLast()
        }
        components.path = path

        guard let normalized = components.url else {
            throw SkyEndpointError.invalidURL
        }
        return normalized
    }

    public static func webSocketURL(from baseURL: URL) throws -> URL {
        let normalized = try normalize(baseURL.absoluteString)
        guard var components = URLComponents(url: normalized, resolvingAgainstBaseURL: false) else {
            throw SkyEndpointError.invalidURL
        }
        switch components.scheme?.lowercased() {
        case "http":
            components.scheme = "ws"
        case "https":
            components.scheme = "wss"
        case let scheme?:
            throw SkyEndpointError.unsupportedScheme(scheme)
        case nil:
            throw SkyEndpointError.invalidURL
        }
        let basePath = components.path
        components.path = basePath + "/v1/ws"
        guard let wsURL = components.url else {
            throw SkyEndpointError.invalidURL
        }
        return wsURL
    }

    public static func isLoopback(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else {
            return false
        }
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
    }

    public static func isPlaintextNonLoopback(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "http" && !isLoopback(url)
    }
}

public struct SkyConnectionProfile: Codable, Sendable, Equatable, Hashable {
    public let endpoint: String
    public let hostId: String?
    public let hostname: String?
    public let deviceId: String?
    public let tokenKey: String

    public init(
        endpoint: String,
        hostId: String? = nil,
        hostname: String? = nil,
        deviceId: String? = nil,
        tokenKey: String = "sky.host.bearerToken"
    ) {
        self.endpoint = endpoint
        self.hostId = hostId
        self.hostname = hostname
        self.deviceId = deviceId
        self.tokenKey = tokenKey
    }
}

public final class SkyConnectionProfileStore: @unchecked Sendable {
    private let defaults: UserDefaults
    private let secretStore: any SkySecretStore
    private let storageKey: String

    public init(
        defaults: UserDefaults = .standard,
        secretStore: any SkySecretStore = KeychainSecretStore(),
        storageKey: String = "dev.ty91.sky.connectionProfile"
    ) {
        self.defaults = defaults
        self.secretStore = secretStore
        self.storageKey = storageKey
    }

    public func loadProfile() -> SkyConnectionProfile? {
        guard let data = defaults.data(forKey: storageKey) else {
            return nil
        }
        return try? JSONDecoder().decode(SkyConnectionProfile.self, from: data)
    }

    public func loadToken(for profile: SkyConnectionProfile) throws -> String? {
        try secretStore.get(key: profile.tokenKey)
    }

    public func loadCredentials() throws -> (profile: SkyConnectionProfile, token: String)? {
        guard let profile = loadProfile(),
              let token = try loadToken(for: profile),
              !token.isEmpty
        else {
            return nil
        }
        return (profile, token)
    }

    public func save(profile: SkyConnectionProfile, token: String) throws {
        try secretStore.set(key: profile.tokenKey, value: token)
        let data = try JSONEncoder().encode(profile)
        defaults.set(data, forKey: storageKey)
    }

    public func clear() throws {
        if let profile = loadProfile() {
            try secretStore.delete(key: profile.tokenKey)
        }
        defaults.removeObject(forKey: storageKey)
    }
}
