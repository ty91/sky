// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "SkyKit",
    platforms: [
        .macOS(.v13),
        .iOS(.v16),
    ],
    products: [
        .library(
            name: "SkyKit",
            targets: ["SkyKit"]
        ),
    ],
    targets: [
        .target(
            name: "SkyKit",
            dependencies: []
        ),
        .testTarget(
            name: "SkyKitTests",
            dependencies: ["SkyKit"]
        ),
    ]
)
