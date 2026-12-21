import CryptoKit
import Foundation
import TablaCore

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) { completionHandler(nil) }
}

public struct Preview: Sendable {
  public let title: String, color: String, links: [(String, String)]
  public let expiry: Date?
  init(_ bundle: ShareBundle) throws {
    expiry = bundle.raw["expiresAt"]?.doubleValue.map { Date(timeIntervalSince1970: $0 / 1000) }
    let spaces = bundle.raw["spaces"]?.arrayValue ?? []
    title = bundle.title.isEmpty ? "Shared space" : String(bundle.title.prefix(200))
    color = spaces.first?["color"]?.stringValue ?? "neutral"
    links = Array(
      spaces.flatMap { $0["tabs"]?.arrayValue ?? [] }.compactMap { row -> (String, String)? in
        guard let u = row["url"]?.stringValue, URLKeys.canOpenOnPhone(u) else { return nil }
        return (u, row["title"]?.stringValue ?? "")
      }.prefix(Tabla.shareImportMaxTabs))
  }
}
public struct ActiveShare: Codable, Identifiable, Sendable {
  public var id: String { token }
  public let token: String, expiresAt: Int64?
}
public struct Server: Sendable {
  public let origin: String
  private let token: String
  var transport: (@Sendable (String, Data?) async throws -> JSONValue)?
  private static let session = URLSession(
    configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
  public init(_ input: String, token: String) throws {
    let value = input.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard let c = URLComponents(string: value), let host = c.host, !host.isEmpty, c.user == nil,
      c.password == nil, c.fragment == nil, c.query == nil, ["", "/"].contains(c.path),
      c.scheme == "https"
        || (c.scheme == "http" && ["localhost", "127.0.0.1", "[::1]"].contains(host)), c.url != nil
    else { throw Issue.invalid }
    origin = value.hasSuffix("/") ? String(value.dropLast()) : value
    self.token = token
  }
  func call(_ path: String, _ body: Data? = nil, delete: Bool = false) async throws -> JSONValue {
    if let transport { return try await transport(path, body) }
    guard let url = URL(string: origin + path), url.fragment == nil else { throw Issue.invalid }
    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
    req.httpShouldHandleCookies = false
    req.httpMethod = delete ? "DELETE" : (body == nil ? "GET" : "POST")
    req.httpBody = body
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if !token.isEmpty { req.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
    let (data, response) = try await Self.session.data(for: req)
    guard let http = response as? HTTPURLResponse else { throw Issue.invalid }
    try Self.validate(http)
    return try JSON.value(from: data)
  }
  static func validate(_ http: HTTPURLResponse) throws {
    if [429, 503].contains(http.statusCode),
      let raw = http.value(forHTTPHeaderField: "Retry-After"), let seconds = Int(raw), seconds > 0
    {
      throw Issue.retryAfter(min(seconds, 86400))
    }
    if http.statusCode == 429 { throw Issue.retryAfter(60) }
    guard (200...299).contains(http.statusCode) else { throw Issue.http(http.statusCode) }
  }
  public func shares() async throws -> [ActiveShare] {
    let answer = try await call("/api/v1/shares")
    return try JSON.decode([ActiveShare].self, from: JSON.encode(answer["shares"] ?? .null)).filter
    { ($0.expiresAt ?? .max) > ID.now }
  }
  public func revoke(_ id: String) async throws {
    guard id.wholeMatch(of: /[a-zA-Z0-9_-]+/) != nil else { throw Issue.invalid }
    _ = try await call("/api/v1/shares/" + id, delete: true)
  }
  public func share(_ space: Space, tabs: [TabRecord], days: Int, passcode: String) async throws
    -> String
  {
    guard passcode.isEmpty || passcode.count >= Tabla.sharePasscodeMin,
      (1...Tabla.shareMaxTtlDays).contains(days)
    else { throw Issue.invalid }
    let id = ID.next()
    let now = ID.now
    let links: [JSONValue] = tabs.map { ["url": .string($0.url), "title": .string($0.title)] }
    let bundle: JSONValue = [
      "schemaVersion": 1, "shareId": .string(id), "createdAt": .int(now),
      "expiresAt": .int(now + Int64(days) * 86_400_000), "title": .string(space.title),
      "spaces": [
        ["title": .string(space.title), "color": .string(space.color), "tabs": .array(links)]
      ],
    ]
    let key = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
    var req: [String: JSONValue] = [
      "shareId": .string(id), "expiresInDays": .int(Int64(days)),
      "ciphertext": try Cipher.seal(
        ShareKey.clean(bundle), key: key, aad: Tabla.shareAadPrefix + id),
    ]
    if !passcode.isEmpty { req["passcode"] = .string(passcode) }
    let body = try JSON.encode(req)
    guard body.count <= Tabla.shareMaxPayloadBytes else { throw Issue.oversize }
    let response = try await call("/api/v1/shares", body)
    guard response["shareId"]?.stringValue == id, let t = response["token"]?.stringValue,
      t.wholeMatch(of: /[a-zA-Z0-9_-]+/) != nil
    else { throw Issue.invalid }
    return origin + "/s/" + t + "#k="
      + key.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(
        of: "/", with: "_"
      ).replacingOccurrences(of: "=", with: "")
  }
  // Rebuild the public request from the origin and token only. Never reuse an authenticated session credential.
  public static func preview(_ link: String, passcode: String = "") async throws -> Preview? {
    guard var c = URLComponents(string: link), let fragment = c.fragment, fragment.hasPrefix("k="),
      c.path.wholeMatch(of: /\/s\/[A-Za-z0-9_-]+/) != nil
    else { throw Issue.invalid }
    let t = String(c.path.dropFirst(3))
    let key = try Cipher.linkKey(String(fragment.dropFirst(2)))
    c.fragment = nil
    c.path = ""
    let server = try Server(c.string ?? "", token: "")
    let answer: JSONValue
    if passcode.isEmpty {
      answer = try await server.call("/api/v1/public/shares/" + t)
    } else {
      answer = try await server.call("/s/" + t + "/unlock", JSON.encode(["passcode": passcode]))
    }
    if answer["locked"] == true { return nil }
    guard let id = answer["shareId"]?.stringValue, let blob = answer["ciphertext"] else {
      throw Issue.invalid
    }
    let value = try Cipher.open(blob, key: key, aad: Tabla.shareAadPrefix + id)
    let bundle = try JSON.decode(ShareBundle.self, from: JSON.encode(ShareKey.clean(value)))
    guard bundle.shareId == id else { throw Issue.invalid }
    return try Preview(bundle)
  }
}
