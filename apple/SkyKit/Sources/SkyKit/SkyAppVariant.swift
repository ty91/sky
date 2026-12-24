import Foundation

public enum SkyAppVariant: Sendable, Equatable {
    case production
    case development

    public static let current = SkyAppVariant(bundleIdentifier: Bundle.main.bundleIdentifier)

    public init(bundleIdentifier: String?) {
        guard let bundleIdentifier, !bundleIdentifier.hasSuffix(".dev") else {
            self = .development
            return
        }
        self = .production
    }

    public var supportsLocalHost: Bool {
        self == .production
    }

    public var displayName: String {
        switch self {
        case .production:
            return "Sky"
        case .development:
            return "Sky Dev"
        }
    }

    public var defaultEndpoint: String {
        switch self {
        case .production:
            return ""
        case .development:
            return "http://127.0.0.1:4816"
        }
    }

    public func makeSecretStore() -> any SkySecretStore {
        #if os(macOS)
        if self == .development {
            let appSupport = FileManager.default.urls(
                for: .applicationSupportDirectory,
                in: .userDomainMask
            ).first ?? FileManager.default.temporaryDirectory
            return FileSecretStore(
                fileURL: appSupport
                    .appendingPathComponent(displayName, isDirectory: true)
                    .appendingPathComponent("secrets", isDirectory: true)
                    .appendingPathComponent("credentials.json", isDirectory: false)
            )
        }
        #endif
        return KeychainSecretStore()
    }
}
