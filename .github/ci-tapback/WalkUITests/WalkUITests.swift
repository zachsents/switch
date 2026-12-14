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
  func testFind() {
    tap("Actions"); tap("Find in Chat")
    let field=app.textFields["Find"].firstMatch
    XCTAssertTrue(field.waitForExistence(timeout:5))
    field.tap(); field.typeText("color")
    XCTAssertTrue(app.staticTexts["1/2"].waitForExistence(timeout:6))
    tap("Earlier")
    XCTAssertTrue(app.staticTexts["2/2"].waitForExistence(timeout:4))
    tap("Later")
    XCTAssertTrue(app.staticTexts["1/2"].waitForExistence(timeout:4))
    shot("matches")
    field.typeText("s")
    XCTAssertTrue(app.staticTexts["None"].waitForExistence(timeout:5))
    XCTAssertFalse(app.buttons["Earlier"].isEnabled)
    tap("Close")
    XCTAssertTrue(field.waitForNonExistence(timeout:4))
    tap("Find")
    XCTAssertTrue(app.textFields["Find"].firstMatch.waitForExistence(timeout:5))
    shot("palette")
    tap("Studio")
    XCTAssertTrue(app.navigationBars["Studio"].waitForExistence(timeout:6))
    shot("studio")
  }
  func testTabs() {
    tap("Spaces"); shot("spaces")
    tap("Widgets"); shot("widgets")
    tap("Chat")
    XCTAssertTrue(app.buttons["Attach"].firstMatch.waitForExistence(timeout:4))
    shot("chat")
  }
  func testSettings() {
    tap("Actions"); tap("Memory")
    XCTAssertTrue(app.navigationBars["Memory"].waitForExistence(timeout:5))
    shot("memory")
    app.navigationBars.buttons.firstMatch.tap()
    tap("Actions"); tap("System")
    XCTAssertTrue(app.navigationBars["System"].waitForExistence(timeout:5))
    shot("system")
  }
  func testUndo() {
    tap("Spaces"); tap("Pick a color")
    tap("Blue")
    let undo=app.buttons["Undo"].firstMatch
    XCTAssertTrue(undo.waitForExistence(timeout:3))
    undo.tap()
    XCTAssertTrue(app.buttons["Blue"].firstMatch.waitForExistence(timeout:4))
    shot("undone")
  }
  func testRejectedCommand() {
    tap("Find")
    let field=app.textFields["Find"].firstMatch
    XCTAssertTrue(field.waitForExistence(timeout:6))
    field.tap(); field.typeText("Testname")
    let make=app.descendants(matching:.any).matching(NSPredicate(format:"label BEGINSWITH %@", "New space")).firstMatch
    XCTAssertTrue(make.waitForExistence(timeout:5))
    make.tap()
    XCTAssertTrue(app.staticTexts["Offline fixture"].waitForExistence(timeout:5))
    XCTAssertTrue(make.isEnabled)
    shot("rejected")
  }
}
