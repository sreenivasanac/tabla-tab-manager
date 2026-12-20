import Foundation

public enum Group {
  public static let id = "group.com.pragnyalabs.tabla"
  public static var root: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: id)
  }
}
