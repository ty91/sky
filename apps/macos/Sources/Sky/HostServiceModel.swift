import Combine
import Foundation
import SkyHostMacOSFFI

@MainActor
final class HostServiceModel: ObservableObject {
    @Published private(set) var snapshot: HostSnapshot?
    @Published private(set) var errorMessage: String?
    @Published private(set) var isBusy = false
    @Published private(set) var buildInfo: HostBuildInfo?
    @Published private(set) var buildInfoError: String?

    private var pollingTask: Task<Void, Never>?

    init() {
        loadBuildInfo()
        startPolling(delayed: false)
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
            errorMessage = Self.describeError(error)
        }

        isBusy = false
        startPolling(delayed: true)
    }

    private func startPolling(delayed: Bool) {
        pollingTask?.cancel()
        pollingTask = Task { [weak self] in
            if delayed {
                try? await Task.sleep(for: .seconds(3))
            }
            while !Task.isCancelled {
                guard let self else { return }
                if !self.isBusy {
                    let result = await self.runHostService(.status)
                    guard !Task.isCancelled, !self.isBusy else { return }
                    switch result {
                    case .success(let updated):
                        self.snapshot = updated
                    case .failure(let error):
                        self.errorMessage = Self.describeError(error)
                    }
                }
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    private func loadBuildInfo() {
        let resourcePath = Bundle.main.resourcePath ?? Bundle.main.bundlePath
        let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
        let isDev = !Bundle.main.bundlePath.hasSuffix(".app")
        Task { [weak self] in
            let result = await Task.detached(priority: .utility) {
                Result {
                    try SkyHostMacOSFFI.readBuildInfo(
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
                self.buildInfoError = Self.describeError(error)
            }
        }
    }

    private func runHostService(_ action: HostAction) async -> Result<HostSnapshot, Error> {
        await Task.detached(priority: .userInitiated) {
            Result {
                try SkyHostMacOSFFI.hostService(action: action)
            }
        }.value
    }

    private static func describeError(_ error: Error) -> String {
        if let serviceError = error as? HostServiceError {
            switch serviceError {
            case .Service(let code, let message):
                return "\(message) (\(code))"
            case .BuildInfo(let message):
                return message
            case .UnsupportedPlatform:
                return "Unsupported platform"
            }
        }
        return error.localizedDescription
    }
}
