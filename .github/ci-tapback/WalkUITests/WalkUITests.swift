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
  func testWidget() {
    shot("start")
    tap("Agree"); shot("checked")
    tap("Large"); shot("large")
    tap("Red"); tap("Blue"); shot("both")
  }
  func testModal() {
    tap("Open the modal")
    XCTAssertTrue(app.staticTexts["Inside"].firstMatch.waitForExistence(timeout:6))
    shot("inside")
    app.swipeDown()
    XCTAssertTrue(app.staticTexts["Inside"].firstMatch.waitForNonExistence(timeout:5))
    shot("outside")
  }
  func testName() {
    let field=app.textFields.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout:6))
    field.tap(); field.typeText("cobalt")
    XCTAssertEqual(field.value as? String,"cobalt")
    shot("typed")
  }
}
