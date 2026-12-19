import SkyCoreFFI
import SkyKit
import XCTest

final class SkyKitTests: XCTestCase {
    func testCoreVersionIsNonEmpty() {
        XCTAssertFalse(coreVersion().isEmpty)
    }

    func testInMemorySecretStoreCRUD() throws {
        let store = InMemorySecretStore()
        XCTAssertNil(try store.get(key: "token"))

        try store.set(key: "token", value: "secret-1")
        XCTAssertEqual(try store.get(key: "token"), "secret-1")

        try store.set(key: "token", value: "secret-2")
        XCTAssertEqual(try store.get(key: "token"), "secret-2")

        try store.delete(key: "token")
        XCTAssertNil(try store.get(key: "token"))
    }

    @MainActor
    func testConnectionModelRejectsInvalidEndpoint() async {
        let model = SkyConnectionModel(
            endpointURL: "not-a-valid-url",
            timeoutMs: 1_000,
            secretStore: InMemorySecretStore()
        )
        XCTAssertFalse(model.coreVersionText.isEmpty)

        await model.checkConnection()

        XCTAssertFalse(model.isChecking)
        XCTAssertNil(model.health)
        XCTAssertNotNil(model.errorMessage)
        XCTAssertFalse(model.errorMessage?.isEmpty ?? true)
    }

    @MainActor
    func testConnectionModelHandlesUnreachableEndpoint() async {
        let model = SkyConnectionModel(
            endpointURL: "http://127.0.0.1:1",
            timeoutMs: 500,
            secretStore: InMemorySecretStore()
        )

        await model.checkConnection()

        XCTAssertFalse(model.isChecking)
        XCTAssertNotNil(model.health)
        XCTAssertEqual(model.health?.reachable, false)
        XCTAssertNil(model.health?.status)
        XCTAssertNotNil(model.errorMessage)
    }
}
