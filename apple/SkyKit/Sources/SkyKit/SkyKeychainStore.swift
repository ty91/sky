import Foundation
import Security

public enum SkySecretStoreError: Error, LocalizedError, Sendable, Equatable {
    case encodingFailed
    case decodingFailed
    case keychainFailure(status: Int32, message: String)

    public var errorDescription: String? {
        switch self {
        case .encodingFailed:
            return "Failed to encode secret as UTF-8."
        case .decodingFailed:
            return "Stored secret is not valid UTF-8."
        case .keychainFailure(_, let message):
            return message
        }
    }
}

public protocol SkySecretStore: Sendable {
    func get(key: String) throws -> String?
    func set(key: String, value: String) throws
    func delete(key: String) throws
}

public final class KeychainSecretStore: SkySecretStore, Sendable {
    public let service: String
    public let accessGroup: String?

    public init(service: String = "dev.ty91.sky", accessGroup: String? = nil) {
        self.service = service
        self.accessGroup = accessGroup
    }

    public func get(key: String) throws -> String? {
        var query = baseQuery(for: key)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw SkySecretStoreError.keychainFailure(status: status, message: statusMessage(status))
        }
        guard let data = item as? Data, let value = String(data: data, encoding: .utf8) else {
            throw SkySecretStoreError.decodingFailed
        }
        return value
    }

    public func set(key: String, value: String) throws {
        guard let data = value.data(using: .utf8) else {
            throw SkySecretStoreError.encodingFailed
        }

        let query = baseQuery(for: key)
        let updateAttributes: [String: Any] = [
            kSecValueData as String: data,
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, updateAttributes as CFDictionary)
        if updateStatus == errSecSuccess {
            return
        }
        if updateStatus != errSecItemNotFound {
            throw SkySecretStoreError.keychainFailure(
                status: updateStatus,
                message: statusMessage(updateStatus)
            )
        }

        var addQuery = query
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        guard addStatus == errSecSuccess else {
            throw SkySecretStoreError.keychainFailure(
                status: addStatus,
                message: statusMessage(addStatus)
            )
        }
    }

    public func delete(key: String) throws {
        let query = baseQuery(for: key)
        let status = SecItemDelete(query as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            return
        }
        throw SkySecretStoreError.keychainFailure(status: status, message: statusMessage(status))
    }

    private func baseQuery(for key: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        if let accessGroup {
            query[kSecAttrAccessGroup as String] = accessGroup
        }
        return query
    }

    private func statusMessage(_ status: OSStatus) -> String {
        if let message = SecCopyErrorMessageString(status, nil) as String? {
            return "\(message) (\(status))"
        }
        return "Keychain error \(status)"
    }
}

public final class InMemorySecretStore: SkySecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [String: String]

    public init(initialValues: [String: String] = [:]) {
        self.entries = initialValues
    }

    public func get(key: String) throws -> String? {
        lock.lock()
        defer { lock.unlock() }
        return entries[key]
    }

    public func set(key: String, value: String) throws {
        lock.lock()
        defer { lock.unlock() }
        entries[key] = value
    }

    public func delete(key: String) throws {
        lock.lock()
        defer { lock.unlock() }
        entries.removeValue(forKey: key)
    }
}
