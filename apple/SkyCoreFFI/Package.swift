// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "SkyCoreFFI",
    platforms: [
        .macOS(.v13),
        .iOS(.v16),
    ],
    products: [
        .library(
            name: "SkyCoreFFI",
            targets: ["SkyCoreFFI"]
        ),
    ],
    targets: [
        .binaryTarget(
            name: "SkyCoreFFIBinary",
            path: "Artifacts/SkyCoreFFI.xcframework"
        ),
        .target(
            name: "SkyCoreFFI",
            dependencies: ["SkyCoreFFIBinary"],
            swiftSettings: [
                .swiftLanguageMode(.v5),
            ]
        ),
    ]
)
