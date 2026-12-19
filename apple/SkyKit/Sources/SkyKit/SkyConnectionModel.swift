import Combine
import Foundation
import SkyCoreFFI

@MainActor
public final class SkyConnectionModel: ObservableObject {
    @Published public var endpointURL: String
    @Published public private(set) var health: FfiConnectionHealth?
    @Published public private(set) var isChecking: Bool = false
    @Published public private(set) var errorMessage: String?

    public let coreVersionText: String

    private let secretStore: FfiSecretStore?
    private let authTokenKey: String?
    private let timeoutMs: UInt64

    public init(
        endpointURL: String = "http://127.0.0.1:4193",
        authTokenKey: String? = nil,
        timeoutMs: UInt64 = 5_000,
        secretStore: FfiSecretStore? = nil
    ) {
        self.endpointURL = endpointURL
        self.authTokenKey = authTokenKey
        self.timeoutMs = timeoutMs
        self.secretStore = secretStore
        self.coreVersionText = coreVersion()
    }

    public func checkConnection() async {
        isChecking = true
        errorMessage = nil
        defer { isChecking = false }

        let trimmedEndpoint = endpointURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let config = FfiEndpointConfig(
            baseUrl: trimmedEndpoint,
            authTokenKey: authTokenKey,
            timeoutMs: timeoutMs
        )

        do {
            let client = try SkyCoreClient(config: config, secretStore: secretStore)
            let result = try await client.checkConnection()
            health = result
            errorMessage = result.reachable ? nil : (result.error ?? "Unreachable")
        } catch {
            health = nil
            errorMessage = formatError(error)
        }
    }

    private func formatError(_ error: Error) -> String {
        guard let ffiError = error as? FfiError else {
            return error.localizedDescription
        }
        switch ffiError {
        case .InvalidEndpoint(let message):
            return message
        case .Transport(let message):
            return message
        case .HttpStatus(let status, let body):
            return body.isEmpty ? "HTTP \(status)" : "HTTP \(status): \(body)"
        case .Serialization(let message):
            return message
        case .Unauthorized:
            return "Unauthorized"
        case .Storage(let message):
            return message
        }
    }
}
