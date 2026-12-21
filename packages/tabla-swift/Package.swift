// swift-tools-version: 6.2
import PackageDescription

// Tabla's Swift code shared by the Mac companion and the iPhone app. No third-party dependencies,
// so the iPhone app and its Share Extension pull in nothing beyond Apple's frameworks.
let package = Package(
    name: "tabla-swift",
    platforms: [.macOS("26.0"), .iOS("26.0")],
    products: [
        .library(name: "TablaCore", targets: ["TablaCore"]),
        .library(name: "TablaIntake", targets: ["TablaIntake"]),
        .library(name: "TablaSync", targets: ["TablaSync"]),
    ],
    targets: [
        // Shared contracts, mirrored from packages/shared-schema: entities, clocks, URL keys, bridge framing, folder sync.
        .target(name: "TablaCore", path: "Sources/TablaCore"),
        // What the Share Extension needs and nothing more: the intake queue, the Spaces index and the
        // share-link handoff. No networking, no crypto, so the extension stays small.
        .target(name: "TablaIntake", dependencies: ["TablaCore"], path: "Sources/TablaIntake"),
        // The iPhone app's library store, server sync, end-to-end encryption, share links and iCloud folder sync.
        .target(name: "TablaSync", dependencies: ["TablaCore", "TablaIntake"], path: "Sources/TablaSync"),
        .testTarget(name: "TablaCoreTests", dependencies: ["TablaCore"], path: "Tests/TablaCoreTests"),
        .testTarget(name: "TablaIntakeTests", dependencies: ["TablaCore", "TablaIntake"], path: "Tests/TablaIntakeTests"),
        .testTarget(name: "TablaSyncTests", dependencies: ["TablaCore", "TablaIntake", "TablaSync"], path: "Tests/TablaSyncTests"),
    ]
)
