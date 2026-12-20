// swift-tools-version: 6.2
import PackageDescription

// Tabla's Mac companion: a menu bar app, the Native Messaging relay the browser starts, and the
// MCP server Claude Code starts. Libraries hold everything testable; the three executables are thin.
let package = Package(
    name: "tabla-companion",
    platforms: [.macOS("26.0")],
    dependencies: [
        .package(url: "https://github.com/modelcontextprotocol/swift-sdk.git", .upToNextMajor(from: "1.0.0")),
        // TablaCore (entities, clocks, bridge framing, folder sync) is shared with the iPhone app.
        .package(path: "../../packages/tabla-swift"),
    ],
    targets: [
        // On-device AI, hybrid search, clustering, and the optional cloud clients.
        .target(name: "TablaAI", dependencies: [.product(name: "TablaCore", package: "tabla-swift")], path: "Sources/TablaAI"),
        // Everything the menu bar app does that can run without a window: the socket server, profiles,
        // folder sync, backups and the MCP approval gate. Kept apart from the app so tests can drive it.
        .target(name: "TablaRuntime", dependencies: [.product(name: "TablaCore", package: "tabla-swift"), "TablaAI"], path: "Sources/TablaRuntime"),
        .executableTarget(
            name: "TablaCompanion",
            dependencies: [.product(name: "TablaCore", package: "tabla-swift"), "TablaAI", "TablaRuntime"],
            path: "Sources/TablaCompanion",
            swiftSettings: [.defaultIsolation(MainActor.self)]
        ),
        .executableTarget(name: "tabla-bridge", dependencies: [.product(name: "TablaCore", package: "tabla-swift")], path: "Sources/tabla-bridge"),
        .executableTarget(
            name: "tabla-mcp",
            dependencies: [.product(name: "TablaCore", package: "tabla-swift"), .product(name: "MCP", package: "swift-sdk")],
            path: "Sources/tabla-mcp"
        ),
        // A stand-in extension and a stand-in AI, shared by the bridge and MCP tests. Never shipped.
        .target(name: "TablaTestSupport", dependencies: [.product(name: "TablaCore", package: "tabla-swift"), "TablaAI", "TablaRuntime"], path: "Tests/Support"),
        .testTarget(name: "TablaAITests", dependencies: ["TablaAI", .product(name: "TablaCore", package: "tabla-swift")], path: "Tests/TablaAITests"),
        .testTarget(name: "TablaBridgeTests", dependencies: [.product(name: "TablaCore", package: "tabla-swift"), "TablaRuntime", "TablaTestSupport", "tabla-bridge"], path: "Tests/TablaBridgeTests"),
        .testTarget(name: "TablaMCPTests", dependencies: [.product(name: "TablaCore", package: "tabla-swift"), "TablaRuntime", "TablaTestSupport", "tabla-mcp"], path: "Tests/TablaMCPTests"),
    ]
)
