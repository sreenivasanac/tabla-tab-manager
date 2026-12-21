import Security
import SwiftUI
import TablaIntake
import TablaSync

enum Vault {
  static func query(_ account: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "com.pragnyalabs.tabla.ios", kSecAttrAccount as String: account,
    ]
  }
  static func read(_ account: String) throws -> Data? {
    var q = query(account)
    q[kSecReturnData as String] = true
    var result: CFTypeRef?
    let code = SecItemCopyMatching(q as CFDictionary, &result)
    if code == errSecItemNotFound { return nil }
    guard code == errSecSuccess else { throw CocoaError(.fileReadNoPermission) }
    return result as? Data
  }
  static func delete(_ account: String) {
    SecItemDelete(query(account) as CFDictionary)
  }
  static func save(_ account: String, _ bytes: Data) throws {
    let q = query(account)
    let values = [
      kSecValueData as String: bytes as Any,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    var code = SecItemUpdate(q as CFDictionary, values as CFDictionary)
    if code == errSecItemNotFound {
      code = SecItemAdd(q.merging(values) { _, new in new } as CFDictionary, nil)
    }
    guard code == errSecSuccess else { throw CocoaError(.fileWriteNoPermission) }
  }
}
@MainActor enum FolderAccess {
  static let defaults = UserDefaults(suiteName: TablaIntake.Group.id)
  static let name = "folderSyncBookmarkData"
  static func save(_ url: URL) throws {
    guard url.startAccessingSecurityScopedResource() else {
      throw CocoaError(.fileReadNoPermission)
    }
    defer { url.stopAccessingSecurityScopedResource() }
    defaults?.set(try url.bookmarkData(options: []), forKey: name)
    defaults?.set(true, forKey: "plainFolderConfirmed")
  }
  // Forget the picked folder and the consent to write readable files into it.
  static func clear() {
    defaults?.removeObject(forKey: name)
    defaults?.removeObject(forKey: "plainFolderConfirmed")
  }
  static func run(store: Store, key: Data?) async throws -> String? {
    guard let data = defaults?.data(forKey: name) else { return nil }
    var stale = false
    let url = try URL(
      resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
    guard url.startAccessingSecurityScopedResource() else {
      throw CocoaError(.fileReadNoPermission)
    }
    defer { url.stopAccessingSecurityScopedResource() }
    if stale { defaults?.set(try url.bookmarkData(options: []), forKey: name) }
    try await store.folder(
      url, key: key, allowPlainFolder: defaults?.bool(forKey: "plainFolderConfirmed") == true)
    return store.folderWarning ?? url.lastPathComponent
  }
}
struct FolderPicker: UIViewControllerRepresentable {
  var picked: (URL) -> Void
  func makeCoordinator() -> Coordinator { Coordinator(picked) }
  func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
    picker.delegate = context.coordinator
    return picker
  }
  func updateUIViewController(_ uiViewController: UIDocumentPickerViewController, context: Context)
  {}
  final class Coordinator: NSObject, UIDocumentPickerDelegate {
    let picked: (URL) -> Void
    init(_ picked: @escaping (URL) -> Void) { self.picked = picked }
    func documentPicker(
      _ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]
    ) { if let url = urls.first { picked(url) } }
  }
}
