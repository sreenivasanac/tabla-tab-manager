import Foundation

public enum URLKeys {
  public static func canOpenOnPhone(_ raw: String) -> Bool {
    guard raw.utf16.count <= 8192, let u = URL(string: raw),
      ["http", "https"].contains(u.scheme?.lowercased()), let host = u.host, !host.isEmpty
    else { return false }
    return true
  }
  public static func strict(_ raw: String) -> String { key(raw, loose: false) }
  public static func loose(_ raw: String) -> String { key(raw, loose: true) }
  private static func key(_ raw: String, loose: Bool) -> String {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let u = URL(string: text), let scheme = u.scheme?.lowercased() else {
      return loose ? text.lowercased() : text
    }
    guard ["http", "https"].contains(scheme), let host = u.host?.lowercased() else {
      let base = String(text.prefix { $0 != "#" })
      return base.count > scheme.count + 4 ? base.replacing(/\/+$/, with: "") : base
    }
    let path = u.path(percentEncoded: true).replacing(/\/+$/, with: "")
    let port = u.port.flatMap { $0 == (scheme == "http" ? 80 : 443) ? nil : ":\($0)" } ?? ""
    let hash = u.fragment(percentEncoded: true) ?? ""
    let keep =
      ["mail.google.com", "web.whatsapp.com", "app.slack.com", "mega.nz"].contains(host)
      || hash.hasPrefix("/") || hash.hasPrefix("!")
    let end = keep && !hash.isEmpty ? "#" + hash : ""
    let query = u.query(percentEncoded: true) ?? ""
    if !loose {
      let auth =
        u.user(percentEncoded: true).map {
          $0 + (u.password(percentEncoded: true).map { ":" + $0 } ?? "") + "@"
        } ?? ""
      return "\(scheme)://\(auth)\(host)\(port)\(path)" + (query.isEmpty ? "" : "?" + query) + end
    }
    let allowed = CharacterSet(
      charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.!~*'()")
    func escape(_ s: String) -> String {
      s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }
    var c = URLComponents()
    c.percentEncodedQuery = query.replacingOccurrences(of: "+", with: "%20")
    let params = (c.queryItems ?? []).filter {
      $0.name.lowercased().wholeMatch(
        of:
          /utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|_hsenc|_hsmi|yclid|twclid/
      ) == nil
    }.sorted { ($0.name, $0.value ?? "") < ($1.name, $1.value ?? "") }.map {
      escape($0.name) + "=" + escape($0.value ?? "")
    }.joined(separator: "&")
    return host.replacing(/^www\./, with: "") + port + path + (params.isEmpty ? "" : "?" + params)
      + end
  }
}

extension ShareKey {
  public static func clean(_ value: JSONValue, hosts: [String] = []) -> JSONValue {
    switch value {
    case .object(let o): return .object(o.mapValues { clean($0, hosts: hosts) })
    case .array(let a): return .array(a.map { clean($0, hosts: hosts) })
    case .string(let s):
      return .string(redact(s, hosts: Tabla.shareLinkHosts + hosts).replacing(/#k=\S+/, with: ""))
    default: return value
    }
  }
}
public enum ID {
  public static var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
  public static func next() -> String {
    let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
    let time = now
    return String(
      (0..<26).map { i in
        alphabet[i < 10 ? Int((time >> ((9 - i) * 5)) & 31) : Int.random(in: 0..<32)]
      })
  }
}
