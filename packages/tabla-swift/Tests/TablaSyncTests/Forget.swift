import Foundation
import TablaCore
import Testing

@testable import TablaSync

// "Remove library from this iPhone" must not let the next refresh read the removed records
// back from the folder's plaintext files, even after the app restarts.
@MainActor @Test func forgettingTheLibraryDisconnectsFolderSync() async throws {
  let folder = try temp()
  let mac = try Store(root: temp())
  let id = try mac.create("Only on the Mac")
  try await mac.folder(folder, key: nil)
  let root = try temp()
  let phone = try Store(root: root)
  try await phone.folder(folder, key: nil)
  #expect(phone.library.get(.spaces, id) != nil)

  try phone.forgetLibrary()
  // The next refresh, in this run and after a relaunch.
  try? await phone.folder(folder, key: nil)
  #expect(phone.library.spaces().isEmpty)
  let relaunched = try Store(root: root)
  try? await relaunched.folder(folder, key: nil)
  #expect(relaunched.library.spaces().isEmpty)
  await #expect(throws: Issue.self) { try await relaunched.folder(folder, key: nil) }

  // Picking the folder again is the person's choice to read it.
  try relaunched.connectFolder()
  try await relaunched.folder(folder, key: nil)
  #expect(relaunched.library.get(.spaces, id) != nil)
}
