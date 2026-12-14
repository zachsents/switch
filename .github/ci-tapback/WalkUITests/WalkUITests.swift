import XCTest
final class WalkUITests: XCTestCase {
  var app: XCUIApplication!
  override func setUp() {
    continueAfterFailure = false
    app = XCUIApplication()
    app.launch()
    XCTAssertTrue(app.buttons["Actions"].firstMatch.waitForExistence(timeout: 20))
  }
  func shot(_ name: String) {
    let a = XCTAttachment(screenshot: app.screenshot())
    a.name = name
    a.lifetime = .keepAlways
    add(a)
  }
  func tap(_ label:String) {
    let el=app.descendants(matching:.any).matching(NSPredicate(format:"label == %@",label)).firstMatch
    XCTAssertTrue(el.waitForExistence(timeout:6),label)
    el.tap()
  }
  func testDraft() {
    let field=app.textFields["Message"].firstMatch
    XCTAssertTrue(field.waitForExistence(timeout:5))
    field.tap()
    field.typeText("cobalt")
    XCTAssertEqual(field.value as? String,"cobalt")
    tap("Find"); tap("Studio")
    XCTAssertTrue(app.navigationBars["Studio"].waitForExistence(timeout:6))
    XCTAssertFalse(field.exists)
    app.navigationBars.buttons.firstMatch.tap()
    XCTAssertTrue(app.buttons["Actions"].firstMatch.waitForExistence(timeout:5))
    XCTAssertEqual(field.value as? String,"cobalt")
    shot("draft")
  }
  func testTask() {
    tap("Spaces"); tap("Sample work")
    let field=app.textFields["Steer"].firstMatch
    XCTAssertTrue(field.waitForExistence(timeout:6))
    field.tap()
    field.typeText("indigo")
    XCTAssertEqual(field.value as? String,"indigo")
    shot("task")
    tap("Send")
    XCTAssertTrue(app.staticTexts["Offline fixture"].waitForExistence(timeout:6))
    shot("reject")
    XCTAssertEqual(field.value as? String, "indigo","Lost draft after rejected task message")
  }
}
