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
    let field=app.textViews.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout:5))
    field.tap()
    field.typeText("cobalt")
    XCTAssertEqual(field.value as? String,"cobalt")
    tap("Find"); tap("Studio")
    XCTAssertTrue(app.navigationBars["Studio"].waitForExistence(timeout:6))
    XCTAssertNotEqual(field.value as? String,"cobalt")
    app.navigationBars.buttons.firstMatch.tap()
    XCTAssertTrue(app.buttons["Actions"].firstMatch.waitForExistence(timeout:5))
    XCTAssertEqual(field.value as? String,"cobalt")
    shot("draft")
  }
  func testFindClear() {
    let field=app.textFields["Find"].firstMatch
    tap("Actions"); tap("Find in Chat")
    tap("Close")
    XCTAssertTrue(field.waitForNonExistence(timeout:5))
    tap("Actions"); tap("Find in Chat")
    XCTAssertTrue(field.waitForExistence(timeout:5))
    field.tap(); field.typeText("color")
    let counter=app.staticTexts["1/2"]
    XCTAssertTrue(counter.waitForExistence(timeout:5))
    field.typeText(String(repeating:XCUIKeyboardKey.delete.rawValue,count:5))
    XCTAssertTrue(counter.waitForNonExistence(timeout:4))
    XCTAssertFalse(app.buttons["Earlier"].isEnabled)
    field.typeText("color")
    XCTAssertTrue(counter.waitForExistence(timeout:5))
    tap("Close")
    XCTAssertTrue(field.waitForNonExistence(timeout:5))
    shot("cleared")
  }
  func testAttachCancel() {
    tap("Attach")
    let files=app.descendants(matching:.any).matching(NSPredicate(format:"label == %@", "Files")).firstMatch
    XCTAssertTrue(files.waitForExistence(timeout:6))
    shot("attach")
    app.coordinate(withNormalizedOffset:CGVector(dx:0.5,dy:0.23)).tap()
    XCTAssertTrue(files.waitForNonExistence(timeout:6))
    XCTAssertTrue(app.buttons["Attach"].firstMatch.isHittable)
  }
  func testTask() {
    tap("Spaces"); tap("Sample work")
    shot("task")
    XCTAssertTrue(app.buttons["Attach"].firstMatch.waitForExistence(timeout:6))
  }
}
