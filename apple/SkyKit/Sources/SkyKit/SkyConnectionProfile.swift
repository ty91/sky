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

public struct SkyConnectionProfile: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let endpoint: String
    public let hostId: String?
    public let hostname: String?
    public let deviceId: String?
    public let tokenKey: String

    public var id: String {
        if let hostId, !hostId.isEmpty {
            return hostId
        }
        return endpoint
    }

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
    private let savedProfilesKey: String

    public init(
        defaults: UserDefaults = .standard,
        secretStore: any SkySecretStore = SkyAppVariant.current.makeSecretStore(),
        storageKey: String = "dev.ty91.sky.connectionProfile",
        savedProfilesKey: String = "dev.ty91.sky.savedConnectionProfiles"
    ) {
        self.defaults = defaults
        self.secretStore = secretStore
        self.storageKey = storageKey
        self.savedProfilesKey = savedProfilesKey
    }

    public func loadProfile() -> SkyConnectionProfile? {
        guard let data = defaults.data(forKey: storageKey) else {
            return nil
        }
        return try? JSONDecoder().decode(SkyConnectionProfile.self, from: data)
    }

    public func loadAllProfiles() -> [SkyConnectionProfile] {
        var list: [SkyConnectionProfile] = []
        if let data = defaults.data(forKey: savedProfilesKey),
           let decoded = try? JSONDecoder().decode([SkyConnectionProfile].self, from: data) {
            list = decoded
        }
        if let active = loadProfile(), !list.contains(where: { $0.id == active.id }) {
            list.insert(active, at: 0)
        }
        return list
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
        try saveProfile(profile, token: token, makeActive: true)
    }

    public func saveProfile(_ profile: SkyConnectionProfile, token: String, makeActive: Bool = true) throws {
        try secretStore.set(key: profile.tokenKey, value: token)
        var profiles = loadAllProfiles()
        if let existingIndex = profiles.firstIndex(where: { $0.id == profile.id || $0.endpoint == profile.endpoint }) {
            let previous = profiles[existingIndex]
            if previous.tokenKey != profile.tokenKey {
                try? secretStore.delete(key: previous.tokenKey)
            }
            profiles[existingIndex] = profile
        } else {
            profiles.append(profile)
        }
        let listData = try JSONEncoder().encode(profiles)
        defaults.set(listData, forKey: savedProfilesKey)
        if makeActive {
            let activeData = try JSONEncoder().encode(profile)
            defaults.set(activeData, forKey: storageKey)
        }
    }

    public func activateProfile(_ profile: SkyConnectionProfile) throws {
        let activeData = try JSONEncoder().encode(profile)
        defaults.set(activeData, forKey: storageKey)
    }

    public func removeProfile(id: String) throws {
        var profiles = loadAllProfiles()
        let removed = profiles.filter { $0.id == id }
        profiles.removeAll { $0.id == id }
        for item in removed {
            try? secretStore.delete(key: item.tokenKey)
        }
        let listData = try JSONEncoder().encode(profiles)
        defaults.set(listData, forKey: savedProfilesKey)
        if let active = loadProfile(), active.id == id {
            if let next = profiles.first {
                let activeData = try JSONEncoder().encode(next)
                defaults.set(activeData, forKey: storageKey)
            } else {
                defaults.removeObject(forKey: storageKey)
            }
        }
    }

    public func clear() throws {
        if let profile = loadProfile() {
            try removeProfile(id: profile.id)
        }
        defaults.removeObject(forKey: storageKey)
    }
}
