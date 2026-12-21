import CommonCrypto
import CryptoKit
import Foundation
import TablaCore

public enum Issue: Error, LocalizedError {
  case invalid, locked, missing, oversize, rejected
  case http(Int)
  case boundLibrary, confirmDisable, folderFormat, folderDetached
  case waiting(Int)
  case retryAfter(Int)
  public var errorDescription: String? {
    switch self {
    case .invalid: "Check the address or data and try again."
    case .locked: "Enter the passphrase or recovery key for this library."
    case .missing: "This Space is no longer available."
    case .oversize: "This item is too large to sync or share."
    case .rejected: "The server rejected an edit. Your local changes are safe."
    case .http(401): "Check your sync token."
    case .http(403): "Incorrect passcode."
    case .http(404): "This share was revoked or could not be found."
    case .http(410): "This share expired."
    case .retryAfter(let seconds): "Try again in \(seconds) seconds."
    case .http(429): "Too many attempts. Try again later."
    case .http(let n): "The server returned \(n). Try again."
    case .boundLibrary:
      "This library is tied to its original server. Reconnect it, or remove the library from this iPhone in Settings."
    case .confirmDisable: "Another device turned encryption off. Confirm on this iPhone to keep syncing."
    case .folderFormat:
      "Mac folders require unencrypted files. Choose a new folder in Settings to confirm."
    case .folderDetached: "Folder sync is off for this library. Choose a folder in Settings to turn it on."
    case .waiting(let n): "Waiting for iCloud to download \(n) \(n == 1 ? "file" : "files")."
    }
  }
}
enum Cipher {
  @concurrent static func derive(_ secret: String, salt: String) async throws -> Data {
    let compact = secret.uppercased().filter { !$0.isWhitespace && $0 != "-" }
    if compact.hasPrefix("TBLA"), compact.count == 56 {
      let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")
      var bits = 0
      var value = 0
      var bytes = Data()
      for ch in compact.dropFirst(4) {
        guard let digit = alphabet.firstIndex(of: ch) else { break }
        value = (value << 5 | digit) & 65535
        bits += 5
        if bits >= 8 {
          bits -= 8
          bytes.append(UInt8(truncatingIfNeeded: value >> bits))
        }
      }
      if bytes.count == 32 { return bytes }
    }
    guard let saltBytes = Data(base64Encoded: salt), !saltBytes.isEmpty else { throw Issue.invalid }
    let password = secret.precomposedStringWithCompatibilityMapping.utf8CString
    var out = [UInt8](repeating: 0, count: 32)
    guard
      CCKeyDerivationPBKDF(
        CCPBKDFAlgorithm(kCCPBKDF2), Array(password), password.count - 1, Array(saltBytes),
        saltBytes.count, CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
        UInt32(Tabla.e2ePbkdf2Iterations), &out, 32) == kCCSuccess
    else { throw Issue.invalid }
    return Data(out)
  }
  static func linkKey(_ s: String) throws -> Data {
    guard s.wholeMatch(of: /[A-Za-z0-9_-]{43}/) != nil,
      let d = Data(
        base64Encoded: s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(
          of: "_", with: "/") + "="), d.count == 32
    else { throw Issue.invalid }
    return d
  }
  static func open(_ payload: JSONValue, key: Data, aad: String) throws -> JSONValue {
    let p = try JSON.decode(EncryptedPayload.self, from: JSON.encode(payload))
    try p.validate()
    guard key.count == 32, p.aad == aad,
      p.kdf == (aad.hasPrefix(Tabla.shareAadPrefix) ? "none" : "PBKDF2-SHA256"),
      let iv = Data(base64Encoded: p.ivB64), iv.count == 12, let ct = Data(base64Encoded: p.ctB64)
    else { throw Issue.invalid }
    return try JSON.value(
      from: AES.GCM.open(
        AES.GCM.SealedBox(combined: iv + ct), using: SymmetricKey(data: key),
        authenticating: Data(aad.utf8)))
  }
  static func seal(_ value: JSONValue, key: Data, aad: String, salt: String = "") throws
    -> JSONValue
  {
    guard key.count == 32 else { throw Issue.locked }
    let box = try AES.GCM.seal(
      JSON.encode(value), using: SymmetricKey(data: key), authenticating: Data(aad.utf8))
    return [
      "v": 1, "alg": "AES-256-GCM", "kdf": salt.isEmpty ? "none" : "PBKDF2-SHA256",
      "saltB64": .string(salt), "aad": .string(aad),
      "ivB64": .string(box.nonce.withUnsafeBytes { Data($0) }.base64EncodedString()),
      "ctB64": .string((box.ciphertext + box.tag).base64EncodedString()),
    ]
  }
}
extension SyncItem {
  var route: String { entityType + "/" + entityId }
  var aad: String { "\(entityType):\(entityId):\(hlc):\(state)" }
  func opened(_ key: Data) throws -> SyncItem {
    var copy = self
    copy.payload = try Cipher.open(payload, key: key, aad: aad)
    copy.encrypted = false
    return copy
  }
  func sealed(_ key: Data, salt: String) throws -> SyncItem {
    var copy = self
    copy.payload = try Cipher.seal(payload, key: key, aad: aad, salt: salt)
    copy.encrypted = true
    return copy
  }
}
