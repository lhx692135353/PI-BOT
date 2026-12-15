// swift-tools-version: 6.0
import PackageDescription

let v5: [SwiftSetting] = [.swiftLanguageMode(.v5)]

let package = Package(
    name: "LiveDesktop",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "LiveDesktopCore", targets: ["LiveDesktopCore"]),
        .executable(name: "live-desktop", targets: ["LiveDesktopHelper"]),
    ],
    targets: [
        .target(
            name: "LiveDesktopCore",
            swiftSettings: v5
        ),
        .executableTarget(
            name: "LiveDesktopHelper",
            dependencies: ["LiveDesktopCore"],
            swiftSettings: v5,
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("ImageIO"),
                .linkedFramework("UniformTypeIdentifiers"),
            ]
        ),
        .testTarget(
            name: "LiveDesktopCoreTests",
            dependencies: ["LiveDesktopCore"],
            swiftSettings: v5
        ),
    ]
)
