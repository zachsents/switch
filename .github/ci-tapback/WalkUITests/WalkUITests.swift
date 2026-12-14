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
  func press(_ line:XCUIElement, _ label:String) {
    let b=app.buttons[label].firstMatch
    for _ in 0..<3 {
      line.press(forDuration:0.7)
      if b.waitForExistence(timeout:3) { shot(label); b.tap(); return }
    }
    shot("missing-"+label)
    XCTFail("missing "+label)
  }
  func testEditCancel() {
    let field=app.textFields["Message"].firstMatch
    tap("Message"); field.typeText("cobalt")
    let line=app.staticTexts["Second color"].firstMatch
    XCTAssertTrue(line.waitForExistence(timeout:5))
    press(line,"Edit")
    XCTAssertTrue(app.buttons["Cancel"].firstMatch.waitForExistence(timeout:5))
    XCTAssertEqual(field.value as? String,"Second color")
    tap("Cancel")
    XCTAssertTrue(app.buttons["Cancel"].firstMatch.waitForNonExistence(timeout:5))
    XCTAssertEqual(field.value as? String,"cobalt")
    shot("edit-cancel")
  }
  func testThread() {
    let line=app.staticTexts["First color"].firstMatch
    XCTAssertTrue(line.waitForExistence(timeout:5))
    press(line,"Thread")
    let box=app.textFields["Reply…"].firstMatch
    XCTAssertTrue(box.waitForExistence(timeout:6))
    box.tap(); box.typeText("ocean")
    XCTAssertEqual(box.value as? String,"ocean")
    shot("thread")
  }
  func testQueueReject() {
    tap("Spaces"); tap("Pick a color")
    let box=app.textFields["Reply"].firstMatch
    XCTAssertTrue(box.waitForExistence(timeout:6))
    box.tap(); box.typeText("ochre")
    let send=app.buttons.matching(NSPredicate(format:"label == 'Send' AND enabled == true")).firstMatch
    XCTAssertTrue(send.waitForExistence(timeout:5))
    send.tap()
    XCTAssertTrue(app.staticTexts["Offline fixture"].firstMatch.waitForExistence(timeout:6))
    XCTAssertTrue(app.textFields.matching(NSPredicate(format:"value == %@", "ochre")).firstMatch.exists)
    XCTAssertTrue(send.isEnabled)
    shot("retry")
  }
}
