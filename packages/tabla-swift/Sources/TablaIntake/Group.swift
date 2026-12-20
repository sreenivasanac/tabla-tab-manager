import Foundation
import TablaCore

public enum Group {
  public static let id = Tabla.appGroupId
  public static var root: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: id)
  }
}
