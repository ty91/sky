import AppKit
import Foundation
import SkyKit

@MainActor
enum AppBundle {
    private static var isRelaunching = false

    static let runningVersion =
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"

    static var installedVersion: String? {
        let plist = Bundle.main.bundleURL.appendingPathComponent("Contents/Info.plist")
        guard let data = try? Data(contentsOf: plist),
              let info = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any]
        else {
            return nil
        }
        return info["CFBundleShortVersionString"] as? String
    }

    static func relaunch() {
        guard !isRelaunching else { return }
        isRelaunching = true
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = [
            "-c",
            "while /bin/kill -0 \"$1\" 2>/dev/null; do /bin/sleep 0.2; done; exec /usr/bin/open \"$2\"",
            "sh",
            String(ProcessInfo.processInfo.processIdentifier),
            Bundle.main.bundleURL.path,
        ]
        do {
            try process.run()
            NSApp.terminate(nil)
        } catch {
            isRelaunching = false
        }
    }
}

struct BundledAppInstaller: SkyLocalAppInstaller {
    private struct Report: Decodable {
        let state: String
        let error: SkyUpdateFailure?
    }

    func install(version: String, onPhase: @escaping @Sendable (SkyUpdatePhase) -> Void) async throws {
        let executable = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/skyd")
        let process = Process()
        let output = Pipe()
        process.executableURL = executable
        process.arguments = ["--install-app-update", version]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
        } catch {
            throw SkyUpdateFailure(code: "install_failed", message: error.localizedDescription)
        }

        var didInstall = false
        var failure: SkyUpdateFailure?
        let decoder = JSONDecoder()
        for try await line in output.fileHandleForReading.bytes.lines {
            guard let report = try? decoder.decode(Report.self, from: Data(line.utf8)) else { continue }
            if report.state == "installed" {
                didInstall = true
            } else if report.state == "failed" {
                failure = report.error
            } else if let phase = SkyUpdatePhase(rawValue: report.state) {
                onPhase(phase)
            }
        }
        if !didInstall {
            throw failure ?? SkyUpdateFailure(code: "install_failed", message: "The updater exited unexpectedly.")
        }
    }
}
