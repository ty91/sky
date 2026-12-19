import Foundation
import SkyCoreFFI
import SkyHostMacOSFFI
import XCTest

final class SkyHostMacOSFFITests: XCTestCase {
    func testLinksCoreAndHostLibrariesTogether() throws {
        XCTAssertFalse(coreVersion().isEmpty)

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sky-host-ffi-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let buildInfoFile = tempDir.appendingPathComponent("build-info.json")
        let payload = #"{"version":"0.2.0","target":"aarch64-apple-darwin","revision":"abc1234"}"#
        try payload.write(to: buildInfoFile, atomically: true, encoding: .utf8)

        let info = try readBuildInfo(
            resourcePath: tempDir.path,
            appVersion: "0.1.0",
            isDev: false
        )
        XCTAssertEqual(info.appVersion, "0.1.0")
        XCTAssertEqual(info.hostVersion, "0.2.0")
        XCTAssertEqual(info.target, "aarch64-apple-darwin")
        XCTAssertEqual(info.revision, "abc1234")
        XCTAssertEqual(info.mode, "bundle")

        let client = try SkyCoreClient(
            config: FfiEndpointConfig(
                baseUrl: "http://127.0.0.1:4193",
                authTokenKey: nil,
                timeoutMs: 1_000
            ),
            secretStore: nil
        )
        XCTAssertEqual(client.endpoint(), "http://127.0.0.1:4193/")

        let hostServiceSymbol: (HostAction) throws -> HostSnapshot = hostService(action:)
        XCTAssertNotNil(hostServiceSymbol)
    }
}
