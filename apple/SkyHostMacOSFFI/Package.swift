// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "SkyHostMacOSFFI",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .library(
            name: "SkyHostMacOSFFI",
            targets: ["SkyHostMacOSFFI"]
        ),
    ],
    dependencies: [
        .package(path: "../SkyCoreFFI"),
    ],
    targets: [
        .binaryTarget(
            name: "SkyHostMacOSFFIBinary",
            path: "Artifacts/SkyHostMacOSFFI.xcframework"
        ),
        .target(
            name: "SkyHostMacOSFFI",
            dependencies: ["SkyHostMacOSFFIBinary"],
            swiftSettings: [
                .swiftLanguageMode(.v5),
            ]
        ),
        .testTarget(
            name: "SkyHostMacOSFFITests",
            dependencies: [
                "SkyHostMacOSFFI",
                .product(name: "SkyCoreFFI", package: "SkyCoreFFI"),
            ]
        ),
    ]
)
