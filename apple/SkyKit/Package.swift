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
    dependencies: [
        .package(path: "../SkyCoreFFI"),
    ],
    targets: [
        .target(
            name: "SkyKit",
            dependencies: [
                .product(name: "SkyCoreFFI", package: "SkyCoreFFI"),
            ]
        ),
        .testTarget(
            name: "SkyKitTests",
            dependencies: [
                "SkyKit",
                .product(name: "SkyCoreFFI", package: "SkyCoreFFI"),
            ]
        ),
    ]
)
