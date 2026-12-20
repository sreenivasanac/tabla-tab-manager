// tabla-mcp: the MCP server Claude Code starts (`claude mcp add tabla -- <path>/tabla-mcp`).
// It holds no data and makes no decision: each tool call is passed to the Tabla Mac app over its
// Unix socket and the answer is returned as it came. When the Mac app is not running, every call
// fails closed with ERR_UNAVAILABLE. Nothing but MCP messages is ever written to standard output.
import Foundation
import MCP
import TablaCore

/// The link to the Mac app, opened on first use and reopened after the app restarts.
final class CompanionClient: @unchecked Sendable {
    private let lock = NSLock()
    private var connection: Connection?
    private var waiting: [String: (connection: Connection, continuation: CheckedContinuation<JSONValue, Never>)] = [:]
    private var counter = 0

    static let unavailable: JSONValue = [
        "ok": false, "status": "companion_unavailable", "code": "ERR_UNAVAILABLE",
        "message": "The Tabla Mac app is not running. Open Tabla Companion and try again.",
    ]

    private func connect() -> Connection? {
        lock.lock()
        defer { lock.unlock() }
        if let connection, !connection.isClosed { return connection }
        let fd = UnixSocket.connect(path: Tabla.socketPath())
        guard fd >= 0 else { return nil }
        let fresh = Connection(fd: fd)
        connection = fresh
        fresh.send(.hello(.init(role: .mcp, deviceId: "mcp", profileLabel: "tabla-mcp", version: Tabla.companionVersion)))
        Thread.detachNewThread { [self] in
            fresh.readLoop { message, _ in
                switch message {
                case .domain("reply", let id, let payload): finish(id, payload)
                case .error(let id, let code, let text): finish(id, ["ok": false, "status": "failed", "code": .string(code.rawValue), "message": .string(text)])
                default: break
                }
            }
            // Only fail calls sent on the connection that just ended; a replacement may already have registered newer calls.
            let orphans = lock.withLock { () -> [CheckedContinuation<JSONValue, Never>] in
                if connection == fresh { connection = nil }
                var dropped: [CheckedContinuation<JSONValue, Never>] = []
                for (id, entry) in waiting where entry.connection == fresh {
                    waiting[id] = nil
                    dropped.append(entry.continuation)
                }
                return dropped
            }
            for continuation in orphans { continuation.resume(returning: Self.unavailable) }
        }
        return fresh
    }

    private func finish(_ id: String, _ payload: JSONValue) {
        lock.withLock { waiting.removeValue(forKey: id)?.continuation }?.resume(returning: payload)
    }

    func call(tool: String, arguments: JSONValue) async -> JSONValue {
        guard let connection = connect() else { return Self.unavailable }
        let id = lock.withLock { () -> String in
            counter += 1
            return "m\(counter)"
        }
        return await withCheckedContinuation { continuation in
            lock.withLock { waiting[id] = (connection, continuation) }
            if !connection.send(.domain(type: "mcp.call", id: id, payload: ["tool": .string(tool), "arguments": arguments])) {
                finish(id, Self.unavailable)
                return
            }
            // A tool may wait on an on-device model; past this, the caller is told rather than left hanging.
            Task {
                try? await Task.sleep(for: .seconds(120))
                self.finish(id, ["ok": false, "status": "timeout", "code": "ERR_TIMEOUT", "message": "The Tabla Mac app did not answer in time."])
            }
        }
    }
}

let profileProperty: Value = ["type": "string", "description": "Browser profile to act on: a profile label (for example Comet) or device id. Left out, the most recently active connected profile is used; every result names the profile it came from."]
let stringList: Value = ["type": "array", "items": ["type": "string"]]

func schema(_ properties: [String: Value], required: [String] = []) -> Value {
    var all = properties
    all["profile"] = profileProperty
    return ["type": "object", "properties": .object(all), "required": .array(required.map { .string($0) }), "additionalProperties": false]
}

let writeOp: Value = [
    "type": "object",
    "description": "One change to existing spaces. move_tabs {tabIds, fromSpaceId, toSpaceId}; rename_space {spaceId, title}; set_space_kind {spaceId, spaceKind: work|knowledge}; close_tabs {spaceId, tabIds}; archive_space {spaceId, archived}; delete_space {spaceId}. Tabla never creates a space for an MCP caller.",
    "properties": [
        "op": ["type": "string", "enum": ["move_tabs", "rename_space", "set_space_kind", "close_tabs", "archive_space", "delete_space"]],
        "tabIds": stringList, "fromSpaceId": ["type": "string"], "toSpaceId": ["type": "string"], "spaceId": ["type": "string"], "title": ["type": "string"],
        "spaceKind": ["type": "string", "enum": ["work", "knowledge"]], "archived": ["type": "boolean"],
    ],
    "required": ["op"],
]

let approvalNote = "A change touching more than 5 tabs, or one that closes tabs or archives or deletes a space, returns status approval_required with a proposalId and shows an approval window in the Tabla Mac app. After the person approves, call again with only that proposalId (valid 5 minutes, usable once). Applied changes return a batchId that tabla_undo_batch can undo for 7 days."

let tools: [Tool] = [
    Tool(name: "tabla_list_spaces", description: "List the spaces (saved browser workspaces) in Tabla with their kind (work or knowledge), group and tab count.",
         inputSchema: schema(["includeArchived": ["type": "boolean"], "groupId": ["type": "string"]])),
    Tool(name: "tabla_search", description: "Search saved tabs by keyword and meaning. Returns tab ids, titles, addresses and the space each is in.",
         inputSchema: schema(["query": ["type": "string"], "scope": ["type": "array", "items": ["type": "string", "enum": ["tabs", "snapshots", "archived"]]], "limit": ["type": "integer", "minimum": 1, "maximum": 100]], required: ["query"])),
    Tool(name: "tabla_get_space", description: "Get one space and all of its tabs.", inputSchema: schema(["spaceId": ["type": "string"]], required: ["spaceId"])),
    Tool(name: "tabla_propose_organization", description: "Ask Tabla's on-device AI what it would change, without changing anything: auto-name (better space names), move-misplaced (tabs that clearly belong in another existing space), reorganize (every tab with a better home), classify-kind (work or knowledge). Returns ops to pass to tabla_apply_changes.",
         inputSchema: schema(["mode": ["type": "string", "enum": ["auto-name", "move-misplaced", "reorganize", "classify-kind"]], "spaceIds": stringList], required: ["mode"])),
    Tool(name: "tabla_apply_changes", description: "Apply changes to existing spaces and tabs. \(approvalNote)",
         inputSchema: schema(["ops": ["type": "array", "items": writeOp], "proposalId": ["type": "string", "description": "The id of a change the person has approved in the Tabla Mac app. Send it alone."]])),
    Tool(name: "tabla_restore_snapshot", description: "Bring tabs back into a space from one of its snapshots. A restore always needs approval in the Tabla Mac app: the first call returns approval_required with a proposalId; call again with only that proposalId once approved.",
         inputSchema: schema(["spaceId": ["type": "string"], "snapshotId": ["type": "string"], "tabIds": stringList, "proposalId": ["type": "string"]])),
    Tool(name: "tabla_undo_batch", description: "Undo an applied change by its batchId (kept for 7 days). Undoing a change of more than 5 tabs, or one whose undo removes or archives something, needs approval in the Tabla Mac app like any other change: the first call returns approval_required with a proposalId; call again with only that proposalId once approved.",
         inputSchema: schema(["batchId": ["type": "string"], "proposalId": ["type": "string"]])),
    Tool(name: "tabla_get_theme", description: "Get the theme Tabla is using in the browser.", inputSchema: schema([:])),
    Tool(name: "tabla_set_theme", description: "Switch Tabla to a built-in theme (presetId) or apply a custom ThemeSchemaV1 theme.",
         inputSchema: schema(["presetId": ["type": "string"], "customTheme": ["type": "object"]])),
]

let client = CompanionClient()
let server = Server(name: "tabla", version: Tabla.companionVersion)

for tool in tools {
    let name = tool.name
    await server.addTool(tool) { arguments, _ in
        let args = (try? JSON.value(from: JSONEncoder().encode(arguments))) ?? [:]
        let result = await client.call(tool: name, arguments: args)
        let text = String(decoding: (try? JSON.canonical(result)) ?? Data("{}".utf8), as: UTF8.self)
        // A refusal is a tool result the model can read and act on, not a protocol error.
        return result["ok"]?.boolValue == true ? .text(text) : .error(text)
    }
}

try await server.start(transport: StdioTransport())
do {
    try await server.waitUntilFinished()
} catch {
    FileHandle.standardError.write(Data("tabla-mcp: \(error)\n".utf8))
    exit(1)
}
