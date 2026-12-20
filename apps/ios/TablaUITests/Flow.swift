import XCTest

@MainActor final class Flow: XCTestCase {
  let app = XCUIApplication()
  override func setUpWithError() throws {
    if name.contains("testLaunch") { return }
    try XCTSkipUnless(
      ProcessInfo.processInfo.environment["TABLA_LOCAL_FLOW"] == "1",
      "Run with an isolated Simulator and the staged local server.")
  }
  func shot(_ name: String) {
    let file = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    file.name = name
    file.lifetime = .keepAlways
    add(file)
  }
  func testLaunch() {
    app.launch()
    XCTAssertTrue(app.navigationBars["Spaces"].waitForExistence(timeout: 8))
    shot("Spaces")
  }
  // Run these stages individually with the local test server up, stopped, then restarted.
  func testConnect() throws {
    continueAfterFailure = false
    app.launch()
    XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 10))
    app.buttons["Settings"].tap()
    let field = app.textFields["origin"]
    XCTAssertTrue(field.waitForExistence(timeout: 5))
    field.tap(withNumberOfTaps: 3, numberOfTouches: 1)
    field.typeText("http://127.0.0.1:18746")
    XCTAssertEqual(field.value as? String, "http://127.0.0.1:18746")
    let token = app.secureTextFields["token"]
    token.tap()
    token.typeText("local-integration-only")
    app.buttons["Save and test"].tap()
    XCTAssertTrue(app.staticTexts["Synced"].waitForExistence(timeout: 12))
    shot("Connected")
    app.terminate()
  }
  func testOfflineShare() throws {
    continueAfterFailure = false
    XCTAssertEqual(app.state, .notRunning)
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    safari.activate()
    shot("Safari")
    let share = safari.buttons["Share"].firstMatch
    if !share.waitForExistence(timeout: 4) { safari.buttons["Page Menu"].firstMatch.tap() }
    share.tap()
    let tabla = safari.descendants(matching: .any)["Tabla"].firstMatch
    if !tabla.waitForExistence(timeout: 4) {
      shot("Activities")
      let more = safari.descendants(matching: .any)["More"].firstMatch
      if more.exists { more.tap() }
    }
    XCTAssertTrue(tabla.waitForExistence(timeout: 5))
    tabla.tap()
    let target = safari.descendants(matching: .any).matching(
      NSPredicate(format: "label BEGINSWITH 'Reading together'")
    ).firstMatch
    XCTAssertTrue(target.waitForExistence(timeout: 8))
    shot("Picker")
    target.tap()
    safari.buttons["Save"].firstMatch.tap()
    XCTAssertTrue(target.waitForNonExistence(timeout: 8))
    XCTAssertEqual(app.state, .notRunning)
    app.launch()
    let space = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Reading together'"))
      .firstMatch
    XCTAssertTrue(space.waitForExistence(timeout: 8))
    XCTAssertTrue(app.buttons["Offline"].waitForExistence(timeout: 6))
    shot("Offline")
    space.tap()
    XCTAssertTrue(
      app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS '127.0.0.1'"))
        .firstMatch.waitForExistence(timeout: 6))
    shot("Saved link")
    app.terminate()
  }
  func testReconnect() {
    app.launch()
    XCTAssertTrue(app.buttons["Synced"].waitForExistence(timeout: 12))
    shot("Synced")
  }
  func testUndo() {
    app.launch()
    let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Reading together'"))
      .firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 8))
    row.tap()
    let tab = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Example'")).firstMatch
    XCTAssertTrue(tab.waitForExistence(timeout: 5))
    tab.swipeLeft()
    app.buttons["Delete"].firstMatch.tap()
    XCTAssertTrue(app.buttons["Undo"].waitForExistence(timeout: 3))
    shot("Undo")
    app.buttons["Undo"].tap()
    XCTAssertTrue(tab.waitForExistence(timeout: 4))
  }
  func testLight() {
    app.launch()
    app.buttons["Settings"].tap()
    app.swipeUp()
    app.buttons["Light"].tap()
    shot("Settings light")
    app.buttons["Spaces"].firstMatch.tap()
    shot("Spaces light")
  }
}
