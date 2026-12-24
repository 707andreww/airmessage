// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "AirMessageCore",
    platforms: [.macOS(.v26)],
    products: [.library(name: "AirMessageCore", targets: ["AirMessageCore"])],
    targets: [
        .target(name: "AirMessageCore", swiftSettings: [.swiftLanguageMode(.v5)]),
        .testTarget(name: "AirMessageCoreTests", dependencies: ["AirMessageCore"], swiftSettings: [.swiftLanguageMode(.v5)]),
    ]
)
