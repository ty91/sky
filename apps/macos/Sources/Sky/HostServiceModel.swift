import Combine
import Foundation
import SkyKit

@MainActor
final class HostServiceModel: ObservableObject {
    @Published private(set) var snapshot: HostSnapshot?
    @Published private(set) var errorMessage: String?
    @Published private(set) var isBusy = false
    @Published private(set) var buildInfo: HostBuildInfo?
    @Published private(set) var buildInfoError: String?
    @Published private(set) var pairingGrant: PairingCodeGrant?
    @Published private(set) var isCreatingPairingCode = false

    private var pollingTask: Task<Void, Never>?
    private var isMonitoring = false
    private var hasLoadedBuildInfo = false

    var hostEndpoints: [String] {
        guard let host = snapshot?.daemon?.host else {
            return []
        }
        var endpoints: [String] = []
        if let dns = host.magicDnsName, !dns.isEmpty {
            endpoints.append("http://\(dns):\(host.port)")
        }
        for ip in host.tailscaleIps where !ip.isEmpty {
            let formatted = ip.contains(":") ? "http://[\(ip)]:\(host.port)" : "http://\(ip):\(host.port)"
            if !endpoints.contains(formatted) {
                endpoints.append(formatted)
            }
        }
        let loopback = "http://127.0.0.1:\(host.port)"
        if !endpoints.contains(loopback) {
            endpoints.append(loopback)
        }
        return endpoints
    }

    func startMonitoring() {
        guard !isMonitoring else { return }
        isMonitoring = true
        if !hasLoadedBuildInfo {
            loadBuildInfo()
        }
        startPolling(delayed: false)
    }

    func ensureStatusLoaded() {
        if !hasLoadedBuildInfo {
            loadBuildInfo()
        }
        if SkyAppVariant.current.supportsLocalHost && snapshot == nil && !isBusy {
            Task {
                await perform(.status)
            }
        }
    }

    func stopMonitoring() {
        isMonitoring = false
        pollingTask?.cancel()
        pollingTask = nil
    }

    func perform(_ action: HostAction) async {
        pollingTask?.cancel()
        pollingTask = nil
        isBusy = true
        errorMessage = nil

        let result = await runHostService(action)
        switch result {
        case .success(let updated):
            snapshot = updated
        case .failure(let error):
            errorMessage = error.localizedDescription
        }

        isBusy = false
        if isMonitoring {
            startPolling(delayed: true)
        }
    }

    func provisionLocalConnection() async throws -> UDSLocalTokenGrant {
        let deviceName = Host.current().localizedName ?? "Mac"
        return try await Task.detached(priority: .userInitiated) {
            try LocalHostService.provisionLocalConnection(deviceName: deviceName)
        }.value
    }

    func createPairingCode(label: String? = nil) async {
        isCreatingPairingCode = true
        defer { isCreatingPairingCode = false }
        let result = await Task.detached(priority: .userInitiated) {
            Result {
                try LocalHostService.createPairingCode(label: label)
            }
        }.value
        switch result {
        case .success(let grant):
            pairingGrant = grant
            errorMessage = nil
        case .failure(let error):
            errorMessage = error.localizedDescription
        }
    }

    private func startPolling(delayed: Bool) {
        pollingTask?.cancel()
        pollingTask = Task { [weak self] in
            if delayed {
                try? await Task.sleep(for: .seconds(3))
            }
            while !Task.isCancelled {
                guard let self, self.isMonitoring else { return }
                if !self.isBusy {
                    let result = await self.runHostService(.status)
                    guard !Task.isCancelled, self.isMonitoring, !self.isBusy else { return }
                    switch result {
                    case .success(let updated):
                        self.snapshot = updated
                        self.errorMessage = nil
                    case .failure(let error):
                        self.errorMessage = error.localizedDescription
                    }
                }
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    private func loadBuildInfo() {
        hasLoadedBuildInfo = true
        let resourcePath = Bundle.main.resourcePath ?? Bundle.main.bundlePath
        let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
        let isDev = !Bundle.main.bundlePath.hasSuffix(".app")
        Task { [weak self] in
            let result = await Task.detached(priority: .utility) {
                Result {
                    try LocalHostService.readBuildInfo(
                        resourcePath: resourcePath,
                        appVersion: appVersion,
                        isDev: isDev
                    )
                }
            }.value
            guard let self else { return }
            switch result {
            case .success(let info):
                self.buildInfo = info
                self.buildInfoError = nil
            case .failure(let error):
                self.buildInfoError = error.localizedDescription
            }
        }
    }

    private func runHostService(_ action: HostAction) async -> Result<HostSnapshot, Error> {
        await Task.detached(priority: .userInitiated) {
            Result {
                try LocalHostService.perform(action)
            }
        }.value
    }
}
