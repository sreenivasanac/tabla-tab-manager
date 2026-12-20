// swift-tools-version: 6.2
import PackageDescription

// Tabla's Mac companion: a menu bar app, the Native Messaging relay the browser starts, and the
// MCP server Claude Code starts. Libraries hold everything testable; the three executables are thin.
let package = Package(
    name: "tabla-companion",
    platforms: [.macOS("26.0")],
    dependencies: [
        .package(url: "https://github.com/modelcontextprotocol/swift-sdk.git", .upToNextMajor(from: "1.0.0")),
    ],
    targets: [
        // Shared contracts, mirrored from packages/shared-schema: entities, clocks, bridge framing, folder sync.
        .target(name: "TablaCore", path: "Sources/TablaCore"),
        // On-device AI, hybrid search, clustering, and the optional cloud clients.
        .target(name: "TablaAI", dependencies: ["TablaCore"], path: "Sources/TablaAI"),
        // Everything the menu bar app does that can run without a window: the socket server, profiles,
        // folder sync, backups and the MCP approval gate. Kept apart from the app so tests can drive it.
        .target(name: "TablaRuntime", dependencies: ["TablaCore", "TablaAI"], path: "Sources/TablaRuntime"),
        .executableTarget(
            name: "TablaCompanion",
            dependencies: ["TablaCore", "TablaAI", "TablaRuntime"],
            path: "Sources/TablaCompanion",
            swiftSettings: [.defaultIsolation(MainActor.self)]
        ),
        .executableTarget(name: "tabla-bridge", dependencies: ["TablaCore"], path: "Sources/tabla-bridge"),
        .executableTarget(
            name: "tabla-mcp",
            dependencies: ["TablaCore", .product(name: "MCP", package: "swift-sdk")],
            path: "Sources/tabla-mcp"
        ),
        // A stand-in extension and a stand-in AI, shared by the bridge and MCP tests. Never shipped.
        .target(name: "TablaTestSupport", dependencies: ["TablaCore", "TablaAI", "TablaRuntime"], path: "Tests/Support"),
        .testTarget(name: "TablaCoreTests", dependencies: ["TablaCore"], path: "Tests/TablaCoreTests"),
        .testTarget(name: "TablaAITests", dependencies: ["TablaAI", "TablaCore"], path: "Tests/TablaAITests"),
        .testTarget(name: "TablaBridgeTests", dependencies: ["TablaCore", "TablaRuntime", "TablaTestSupport", "tabla-bridge"], path: "Tests/TablaBridgeTests"),
        .testTarget(name: "TablaMCPTests", dependencies: ["TablaCore", "TablaRuntime", "TablaTestSupport", "tabla-mcp"], path: "Tests/TablaMCPTests"),
    ]
)
