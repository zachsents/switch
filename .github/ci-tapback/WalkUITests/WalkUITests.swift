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
    let slider=app.sliders.firstMatch
    XCTAssertTrue(slider.waitForExistence(timeout:6))
    let previous = slider.value as? String
    slider.adjust(toNormalizedSliderPosition:0.8)
    XCTAssertNotEqual(previous, slider.value as? String)
    shot("start")
    tap("Agree"); shot("checked")
    tap("Large"); shot("large")
    tap("Red"); tap("Blue"); shot("both")
  }
  func testModal() {
    tap("Open the modal")
    XCTAssertTrue(app.staticTexts["Inside"].firstMatch.waitForExistence(timeout:6))
    shot("inside")
    let start=app.coordinate(withNormalizedOffset:CGVector(dx:0.5,dy:0.49))
    start.press(forDuration:0.1,thenDragTo:app.coordinate(withNormalizedOffset:CGVector(dx:0.5,dy:0.95)))
    XCTAssertTrue(app.staticTexts["Inside"].firstMatch.waitForNonExistence(timeout:5))
    shot("outside")
  }
  func testName() {
    let field=app.textFields["Name"].firstMatch
    XCTAssertTrue(field.waitForExistence(timeout:6))
    field.tap(); field.typeText("cobalt")
    XCTAssertEqual(field.value as? String,"cobalt")
    shot("typed")
  }
}
