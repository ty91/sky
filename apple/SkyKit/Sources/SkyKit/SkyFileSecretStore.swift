import Foundation

public final class FileSecretStore: SkySecretStore, @unchecked Sendable {
    private static let lock = NSLock()
    private let fileURL: URL

    public init(fileURL: URL) {
        self.fileURL = fileURL
    }

    public func get(key: String) throws -> String? {
        try Self.lock.withLock { try load()[key] }
    }

    public func set(key: String, value: String) throws {
        try Self.lock.withLock {
            var entries = try load()
            entries[key] = value
            try save(entries)
        }
    }

    public func delete(key: String) throws {
        try Self.lock.withLock {
            var entries = try load()
            guard entries.removeValue(forKey: key) != nil else { return }
            try save(entries)
        }
    }

    private func load() throws -> [String: String] {
        guard FileManager.default.fileExists(atPath: fileURL.path) else { return [:] }
        return try JSONDecoder().decode([String: String].self, from: Data(contentsOf: fileURL))
    }

    private func save(_ entries: [String: String]) throws {
        let directory = fileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        try JSONEncoder().encode(entries).write(to: fileURL, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
    }
}
