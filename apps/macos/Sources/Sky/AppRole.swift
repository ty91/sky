import Foundation

enum SkyAppRole: String, Codable, Sendable, CaseIterable, Identifiable {
    case host
    case remote

    var id: String { rawValue }

    var title: String {
        switch self {
        case .host:
            return "로컬 호스트"
        case .remote:
            return "원격 호스트"
        }
    }
}

final class SkyAppRoleStore: @unchecked Sendable {
    private let defaults: UserDefaults
    private let storageKey: String

    init(
        defaults: UserDefaults = .standard,
        storageKey: String = "dev.ty91.sky.appRole"
    ) {
        self.defaults = defaults
        self.storageKey = storageKey
    }

    func load() -> SkyAppRole? {
        guard let raw = defaults.string(forKey: storageKey) else {
            return nil
        }
        return SkyAppRole(rawValue: raw)
    }

    func save(_ role: SkyAppRole?) {
        if let role {
            defaults.set(role.rawValue, forKey: storageKey)
        } else {
            defaults.removeObject(forKey: storageKey)
        }
    }
}
