import Foundation
import Darwin

public enum URLKeys {
  public static func canOpenOnPhone(_ raw: String) -> Bool {
    guard raw.utf16.count <= Tabla.maxUrlLength, let u = URL(string: raw),
      ["http", "https"].contains(u.scheme?.lowercased()), let host = u.host, !host.isEmpty
    else { return false }
    return true
  }
  // The path as the WHATWG parser writes it: backslashes become slashes, existing escapes stay,
  // and only the path percent-encode set is escaped. Foundation escapes `|`, `[` and `]` as well.
  static func browserPath(_ text: String) -> String {
    guard let start = text.range(of: "://")?.upperBound else { return "/" }
    let rest = text[start...].prefix { $0 != "?" && $0 != "#" }
    guard let slash = rest.firstIndex(where: { $0 == "/" || $0 == "\\" }) else { return "/" }
    var out = ""
    for scalar in rest[slash...].unicodeScalars {
      let v = scalar.value
      if scalar == "\\" {
        out += "/"
      } else if v <= 0x20 || v >= 0x7F || "\"<>`{}^".unicodeScalars.contains(scalar) {
        for byte in String(scalar).utf8 { out += String(format: "%%%02X", byte) }
      } else {
        out.unicodeScalars.append(scalar)
      }
    }
    return out
  }
  // The WHATWG IPv6 serializer: eight hex pieces without leading zeros, the first longest run of
  // two or more zero pieces as "::", and never a dotted IPv4 tail (inet_ntop writes one).
  static func ipv6(_ address: in6_addr) -> String {
    let bytes = withUnsafeBytes(of: address) { Array($0) }
    let pieces = (0..<8).map { UInt16(bytes[$0 * 2]) << 8 | UInt16(bytes[$0 * 2 + 1]) }
    var best = (start: -1, length: 1)
    var i = 0
    while i < 8 {
      guard pieces[i] == 0 else { i += 1; continue }
      var end = i
      while end < 8, pieces[end] == 0 { end += 1 }
      if end - i > best.length { best = (i, end - i) }
      i = end
    }
    func hex(_ range: Range<Int>) -> String {
      range.map { String(pieces[$0], radix: 16) }.joined(separator: ":")
    }
    guard best.start >= 0 else { return hex(0..<8) }
    return hex(0..<best.start) + "::" + hex((best.start + best.length)..<8)
  }
  public static func strict(_ raw: String) -> String { key(raw, loose: false) }
  public static func loose(_ raw: String) -> String { key(raw, loose: true) }
  private static func key(_ raw: String, loose: Bool) -> String {
    // The URL Standard drops every literal TAB, LF and CR before parsing; encoded %09 stays.
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      .filter { $0 != "\t" && $0 != "\n" && $0 != "\r" && $0 != "\r\n" }
    guard let u = URL(string: text), let scheme = u.scheme?.lowercased() else {
      return loose ? text.lowercased() : text
    }
    guard ["http", "https"].contains(scheme), var host = u.host?.lowercased() else {
      let base = String(text.prefix { $0 != "#" })
      return base.count > scheme.count + 4 ? base.replacing(/\/+$/, with: "") : base
    }
    if host.contains(":") {
      // Browsers print IPv6 hosts compressed and lower-case, inside brackets.
      var address = in6_addr()
      let bare = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
      if inet_pton(AF_INET6, bare, &address) == 1 {
        host = "[" + ipv6(address) + "]"
      } else if !host.hasPrefix("[") {
        host = "[" + host + "]"
      }
    } else if host.first?.isNumber == true {
      var address = in_addr()
      if inet_aton(host, &address) == 1 {
        host = withUnsafeBytes(of: address.s_addr) { $0.map(String.init).joined(separator: ".") }
      }
    }
    // Foundation leaves encoded dot segments in place. Browser URL parsing resolves them.
    var segments = [String]()
    for part in browserPath(text).split(separator: "/", omittingEmptySubsequences: false)
      .dropFirst()
    {
      switch part.lowercased().replacingOccurrences(of: "%2e", with: ".") {
      case ".": continue
      case "..": _ = segments.popLast()
      default: segments.append(String(part))
      }
    }
    let path = ("/" + segments.joined(separator: "/")).replacing(/\/+$/, with: "")
    let port = u.port.flatMap { $0 == (scheme == "http" ? 80 : 443) ? nil : ":\($0)" } ?? ""
    let hash = u.fragment(percentEncoded: true) ?? ""
    let keep =
      ["mail.google.com", "web.whatsapp.com", "app.slack.com", "mega.nz"].contains(host)
      || hash.hasPrefix("/") || hash.hasPrefix("!")
    let end = keep && !hash.isEmpty ? "#" + hash : ""
    let beforeHash = text.prefix { $0 != "#" }
    let rawQuery =
      beforeHash.firstIndex(of: "?").map { String(beforeHash[beforeHash.index(after: $0)...]) }
      ?? ""
    let allowedQuery = CharacterSet(
      charactersIn: String((33...126).compactMap { UnicodeScalar($0).map(Character.init) })
    )
    .subtracting(CharacterSet(charactersIn: "\"#'<>"))
    let query = rawQuery.addingPercentEncoding(withAllowedCharacters: allowedQuery) ?? ""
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
    func decode(_ part: Substring) -> String {
      let value = part.replacingOccurrences(of: "+", with: " ")
      let bytes = Array(value.utf8)
      var decoded = [UInt8]()
      var i = 0
      while i < bytes.count {
        if bytes[i] == 37, i + 2 < bytes.count,
          let high = Character(UnicodeScalar(bytes[i+1])).hexDigitValue,
          let low = Character(UnicodeScalar(bytes[i+2])).hexDigitValue {
          decoded.append(UInt8(high * 16 + low))
          i += 3
        } else {
          decoded.append(bytes[i])
          i += 1
        }
      }
      return String(decoding: decoded, as: UTF8.self)
    }
    let items: [URLQueryItem] = query.split(separator: "&").map { part in
      let pair = part.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
      return URLQueryItem(name: decode(pair[0]), value: pair.count > 1 ? decode(pair[1]) : "")
    }
    let params = items.filter {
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
  private static var configuredHosts: [String] {
    #if os(iOS)
      UserDefaults(suiteName: Tabla.appGroupId)?.stringArray(forKey: "shareHostHistory") ?? []
    #else
      UserDefaults.standard.stringArray(forKey: "shareHostHistory") ?? []
    #endif
  }
  // A link the phone opens as a share preview: `/s/<id>#k=...` on a known share host. Hosts
  // compare case-insensitively, as redaction does, so an upper-case host is not saved without its key.
  public static func isShareLink(_ raw: String, hosts: [String]) -> Bool {
    guard let u = URL(string: raw), ["http", "https"].contains(u.scheme?.lowercased()),
      let host = u.host?.lowercased(), u.path.hasPrefix("/s/"),
      u.fragment?.hasPrefix("k=") == true
    else { return false }
    return hosts.contains { $0.lowercased() == host }
  }
  public static func clean(_ value: JSONValue, hosts: [String] = []) -> JSONValue {
    switch value {
    case .object(let o): return .object(o.mapValues { clean($0, hosts: hosts) })
    case .array(let a): return .array(a.map { clean($0, hosts: hosts) })
    case .string(let s):
      return .string(redact(s, hosts: Tabla.shareLinkHosts + hosts + configuredHosts))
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

extension URLKeys {
  public static func isRestorableUrl(_ raw: String, extensionOrigin: String? = nil) -> Bool {
    guard raw.utf16.count <= Tabla.maxUrlLength else { return false }
    let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if value == "about:blank" || value.hasPrefix("chrome://new-tab-page") { return true }
    guard let url = URL(string: value) else { return false }
    switch url.scheme?.lowercased() {
    case "file": return true
    case "chrome":
      return [
        "newtab", "extensions", "history", "settings", "bookmarks", "downloads", "flags", "version",
        "about", "password-manager", "whats-new", "apps", "management", "policy", "accessibility",
        "print",
      ].contains(url.host?.lowercased() ?? "")
    case "chrome-extension": return extensionOrigin.map { value.hasPrefix($0 + "/") } ?? false
    default: return canOpenOnPhone(value)
    }
  }
  public static func domainOf(_ raw: String) -> String {
    guard let u = URL(string: raw), let scheme = u.scheme else { return raw }
    if scheme == "chrome" || scheme == "file" { return scheme }
    return u.host?.replacing(/^www\./, with: "") ?? scheme
  }
  public static func displayTitle(_ title: String, _ raw: String) -> String {
    let text = title.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty || text == raw
      || text.lowercased().firstMatch(of: /^[a-z][a-z0-9+.-]*:\/\//) != nil
    {
      return domainOf(raw)
    }
    return text
  }
}
