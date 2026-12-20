import Foundation
import TablaCore

/// What `TablaCompanion --status` and `--dump` use: asks the running Mac app for its snapshot over
/// the socket. Returns nil when no app is listening there, or it does not answer within 5 seconds.
public func queryRunningCompanion(socketPath: String = Tabla.socketPath()) -> CompanionSnapshot? {
    let fd = UnixSocket.connect(path: socketPath)
    guard fd >= 0 else { return nil }
    // A reader that never hears back gives up instead of hanging the command.
    var timeout = timeval(tv_sec: 5, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    let connection = Connection(fd: fd)
    connection.send(.hello(.init(role: .mcp, deviceId: "cli", profileLabel: "TablaCompanion CLI")))
    connection.send(.domain(type: "status.get", id: "status", payload: [:]))
    var snapshot: CompanionSnapshot?
    connection.readLoop { message, _ in
        if case .domain("reply", "status", let payload) = message {
            snapshot = try? JSON.decode(CompanionSnapshot.self, from: JSON.encode(payload))
            connection.close()
        }
    }
    return snapshot
}
