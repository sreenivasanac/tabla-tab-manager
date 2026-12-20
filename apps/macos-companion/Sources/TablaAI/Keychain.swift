import Foundation
import Security
import TablaCore

/// The optional cloud keys, kept in the login Keychain under the app's own service.
///
/// Reading a secret can make macOS ask for the Keychain password (after a rebuild, the item belongs
/// to the previous signature). So nothing at launch or while drawing the menu reads one: `has`
/// asks only whether the item exists, which never prompts. A key is read at the moment it is used.
public enum KeychainStore {
    public static let anthropicAccount = "anthropic_api_key"
    public static let jevAccount = "jev_api_key"

    private static func query(_ account: String, service: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account]
    }

    /// The attributes-only query `has` runs: it must never ask for the secret's data.
    static func presenceQuery(_ account: String, service: String = Tabla.nativeHostName) -> [CFString: Any] {
        var q = query(account, service: service)
        q[kSecReturnAttributes] = true
        q[kSecMatchLimit] = kSecMatchLimitOne
        return q
    }

    /// True when a key is stored. Never raises a Keychain prompt.
    public static func has(_ account: String, service: String = Tabla.nativeHostName) -> Bool {
        SecItemCopyMatching(presenceQuery(account, service: service) as CFDictionary, nil) == errSecSuccess
    }

    /// The key itself. Call only when it is about to be sent; this is the call that may prompt.
    public static func read(_ account: String, service: String = Tabla.nativeHostName) -> String? {
        var q = query(account, service: service)
        q[kSecReturnData] = true
        q[kSecMatchLimit] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public static func save(_ account: String, _ value: String, service: String = Tabla.nativeHostName) throws {
        let data = Data(value.trimmingCharacters(in: .whitespacesAndNewlines).utf8)
        let base = query(account, service: service)
        var status = SecItemUpdate(base as CFDictionary, [kSecValueData: data] as CFDictionary)
        if status == errSecItemNotFound {
            var add = base
            add[kSecValueData] = data
            status = SecItemAdd(add as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    public static func delete(_ account: String, service: String = Tabla.nativeHostName) {
        SecItemDelete(query(account, service: service) as CFDictionary)
    }
}
