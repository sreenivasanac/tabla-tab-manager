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
    let search = app.tabBars.buttons["Search"].firstMatch
    XCTAssertTrue(search.wait(for: \.isHittable, toEqual: true, timeout: 10))
    shot("Spaces")
    search.tap()
    XCTAssertTrue(app.navigationBars["Search"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.searchFields.firstMatch.waitForExistence(timeout: 5))
  }
  // Run these stages individually with the local test server up, stopped, then restarted.
  func testConnect() throws {
    continueAfterFailure = false
    app.launch()
    XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 10))
    app.buttons["Settings"].tap()
    let field = app.textFields["origin"]
    XCTAssertTrue(field.waitForExistence(timeout: 5))
    let original = try XCTUnwrap(field.value as? String)
    field.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
    field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: original.utf16.count))
    field.typeText("http://127.0.0.1:18746")
    XCTAssertEqual(field.value as? String, "http://127.0.0.1:18746")
    let token = app.secureTextFields["token"]
    token.tap()
    token.typeText("local-integration-only")
    app.buttons["Save and test"].tap()
    XCTAssertTrue(app.staticTexts["Synced"].waitForExistence(timeout: 12))
    XCTAssertTrue(app.staticTexts["Saved in Keychain"].exists)
    shot("Connected")
    app.terminate()
  }
  func testSafariReady() {
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    safari.activate()
    let health = safari.webViews.staticTexts.matching(
      NSPredicate(format: "label CONTAINS 'schemaVersion'")
    ).firstMatch
    XCTAssertTrue(health.waitForExistence(timeout: 20))
  }
  func testOfflineShare() throws {
    continueAfterFailure = false
    XCTAssertEqual(app.state, .notRunning)
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    safari.activate()
    shot("Safari")
    openExtension(safari)
    try finishOfflineSave(safari)
  }
  func openExtension(_ safari: XCUIApplication) {
    let share = safari.buttons["Share"].firstMatch
    if !share.waitForExistence(timeout: 4) { safari.buttons["Page Menu"].firstMatch.tap() }
    share.tap()
    // The share page has its own "Tabla" heading, so target the share sheet's activity cell.
    let tabla = safari.cells["Tabla"].firstMatch
    if !tabla.waitForExistence(timeout: 4) {
      shot("Activities")
      let more = safari.descendants(matching: .any)["More"].firstMatch
      if more.exists { more.tap() }
    }
    XCTAssertTrue(tabla.waitForExistence(timeout: 5))
    tabla.tap()
  }
  func testShareDelivery() {
    continueAfterFailure = false
    app.terminate()
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
    safari.activate()
    XCTAssertTrue(safari.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Reading together'")).firstMatch.waitForExistence(timeout: 20))
    openExtension(safari)
    XCTAssertTrue(safari.staticTexts["Open Tabla to view this shared Space"].waitForExistence(timeout: 10))
    XCTAssertFalse(safari.searchFields["Find a Space"].exists)
    safari.buttons["Done"].firstMatch.tap()
    XCTAssertEqual(app.state, .notRunning)
  }
  func finishOfflineSave(_ safari: XCUIApplication) throws {
    let target = safari.descendants(matching: .any).matching(
      NSPredicate(format: "label BEGINSWITH 'Reading together'")
    ).firstMatch
    XCTAssertTrue(target.waitForExistence(timeout: 8))
    target.tap()
    let save = safari.buttons["Save"].firstMatch
    XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: true, timeout: 5))
    shot("Picker")
    save.tap()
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
  func testLockedAndFailed() {
    continueAfterFailure = false
    for mode in ["Dark", "Light"] {
      app.launchArguments = ["-mode", mode]
      app.launch()
      XCTAssertTrue(app.buttons["Locked"].waitForExistence(timeout: 15))
      XCTAssertTrue(app.buttons["Retry"].waitForExistence(timeout: 5))
      shot("Locked and intake " + mode)
      // The whole row opens the Space menu, not only its words.
      let pick = app.buttons["Pick another Space"].firstMatch
      XCTAssertTrue(pick.waitForExistence(timeout: 5), "The failed-save notice has no Pick another Space row")
      app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: app.frame.width - 50, dy: pick.frame.midY)).tap()
      shot("Pick another Space " + mode)
      XCTAssertFalse(app.buttons["Locked"].isHittable)
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
      app.buttons["Locked"].tap()
      XCTAssertTrue(app.navigationBars["Unlock sync"].waitForExistence(timeout: 5))
      shot("Unlock " + mode)
      app.buttons["Cancel"].tap()
      app.buttons["Settings"].firstMatch.tap()
      XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
      shot("Settings " + mode)
      app.buttons["Search"].firstMatch.tap()
      XCTAssertTrue(app.navigationBars["Search"].waitForExistence(timeout: 5))
      XCTAssertTrue(app.buttons["Archived"].exists)
      XCTAssertTrue(app.searchFields.firstMatch.waitForExistence(timeout: 5))
      shot("Search " + mode)
      app.terminate()
    }
  }
  func testPreviewAndDesktop() {
    continueAfterFailure = false
    app.launch()
    XCTAssertTrue(app.buttons["Import into Tabla"].waitForExistence(timeout: 12))
    shot("Preview")
    app.buttons["Done"].tap()
    XCTAssertTrue(app.buttons["Synced"].waitForExistence(timeout: 12))
    app.buttons.matching(NSPredicate(format: "label CONTAINS 'Reading together'")).firstMatch.tap()
    let desktop = app.buttons.matching(
      NSPredicate(format: "label CONTAINS 'Opens on desktop only'")
    ).firstMatch
    XCTAssertTrue(desktop.waitForExistence(timeout: 6))
    let clipboardVersion = UIPasteboard.general.changeCount
    desktop.tap()
    XCTAssertTrue(desktop.isHittable)
    XCTAssertEqual(UIPasteboard.general.changeCount, clipboardVersion)
    shot("Desktop")
    app.buttons["Add link"].firstMatch.tap()
    let address = app.textFields["URL"]
    XCTAssertTrue(address.waitForExistence(timeout: 5))
    address.tap()
    address.typeText("example.org/no-scheme")
    XCTAssertTrue(app.staticTexts["Enter a complete http:// or https:// URL."].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons["Save"].firstMatch.isEnabled)
    app.buttons["Cancel"].tap()
    app.buttons["Space options"].firstMatch.tap()
    app.buttons["Share space…"].firstMatch.tap()
    XCTAssertTrue(app.buttons["Create link"].waitForExistence(timeout: 5))
    shot("Create")
    app.terminate()
    // The Space header and link badges must stay readable at the largest text size.
    app.launchArguments = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
    app.launch()
    app.buttons.matching(NSPredicate(format: "label CONTAINS 'Reading together'")).firstMatch.tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ENDSWITH ' tabs' OR label ENDSWITH ' tab'")).firstMatch.waitForExistence(timeout: 6))
    shot("Detail largest text")
    app.terminate()
    app.launchArguments = []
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
