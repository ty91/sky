// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "Sky",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .executable(
            name: "Sky",
            targets: ["Sky"]
        ),
    ],
    dependencies: [
        .package(path: "../../apple/SkyKit"),
        .package(path: "../../apple/SkyCoreFFI"),
        .package(path: "../../apple/SkyHostMacOSFFI"),
    ],
    targets: [
        .executableTarget(
            name: "Sky",
            dependencies: [
                .product(name: "SkyKit", package: "SkyKit"),
                .product(name: "SkyCoreFFI", package: "SkyCoreFFI"),
                .product(name: "SkyHostMacOSFFI", package: "SkyHostMacOSFFI"),
            ]
        ),
    ]
)
