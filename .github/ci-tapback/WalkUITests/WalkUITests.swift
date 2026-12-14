import XCTest

/// The reaction menu on the interaction38 fixture: long-press, pick, then the menu is gone and
/// Actions rose once. Each test starts the app fresh (state is in memory).
final class WalkUITests: XCTestCase {
  var app: XCUIApplication!

  override func setUp() {
    continueAfterFailure = false
    app = XCUIApplication()
    app.launch()
    XCTAssertTrue(app.staticTexts["Actions: 0"].waitForExistence(timeout: 20))
    shot("start")
  }

  func shot(_ name: String) {
    let a = XCTAttachment(screenshot: app.screenshot())
    a.name = "\(self.name.replacingOccurrences(of: " ", with: "_"))-\(name)"
    a.lifetime = .keepAlways
    add(a)
  }

  var menu: XCUIElement { app.buttons["Emoji"] }

  func open(_ target: XCUIElement) {
    XCTAssertTrue(target.waitForExistence(timeout: 5), "no \(target)")
    // A press can land before the app takes touches (just launched, or a menu still closing): up to
    // three, each 0.6 s, before it counts as not opening.
    var opened = false
    for _ in 0..<3 where !opened {
      target.press(forDuration: 0.6)
      opened = menu.waitForExistence(timeout: 3)
    }
    XCTAssertTrue(opened, "the menu didn't open")
    shot("menu")
  }

  /// Picks `reaction` from the open menu: the menu goes away and Actions reads `count`.
  func pick(_ reaction: String, count: Int) {
    app.buttons[reaction].firstMatch.tap()
    shot("after-\(reaction)")
    let gone = menu.waitForNonExistence(timeout: 3)
    if !gone { shot("menu-still-open") }
    XCTAssertTrue(gone, "the reaction menu is still open after \(reaction)")
    XCTAssertTrue(app.staticTexts["Actions: \(count)"].waitForExistence(timeout: 3),
                  "Actions isn't \(count) after \(reaction)")
  }

  var message: XCUIElement { app.staticTexts["One message"] }

  func testParagraph() {
    let line = app.staticTexts["First line"].firstMatch
    XCTAssertTrue(line.waitForExistence(timeout: 10))
    for _ in 0..<3 {
      line.press(forDuration: 0.7)
      if app.buttons["Like"].firstMatch.waitForExistence(timeout:3) || app.buttons["Copy"].firstMatch.exists { break }
    }
    shot("paragraph-open")
    XCTAssertTrue(app.buttons["Copy"].firstMatch.waitForExistence(timeout:4))
    XCTAssertTrue(app.buttons.matching(NSPredicate(format:"label BEGINSWITH %@", "Share")).firstMatch.exists)
    let like = app.buttons["Like"].firstMatch
    XCTAssertTrue(like.waitForExistence(timeout: 4))
    like.tap()
    XCTAssertTrue(like.waitForNonExistence(timeout: 4))
    XCTAssertTrue(app.staticTexts["Actions: 1"].exists)
    shot("paragraph-done")
  }
  func testRapid() {
    open(message)
    app.buttons["Like"].firstMatch.doubleTap()
    XCTAssertTrue(menu.waitForNonExistence(timeout: 4))
    XCTAssertTrue(app.staticTexts["Actions: 1"].exists)
    shot("rapid-done")
  }
  func testMessagePick() {
    open(message); pick("Like", count: 1)
  }

  func testMessageChangeAndRemove() {
    open(message); pick("Love", count: 1)
    open(message); pick("Like", count: 2)
    open(message); pick("Like", count: 3)
  }

  func testEmojiPickAndCancel() {
    open(message)
    menu.tap()
    shot("emoji")
    XCTAssertTrue(menu.waitForNonExistence(timeout: 3), "the reaction menu is still open after Emoji")
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.12)).tap()
    shot("emoji-cancelled")
    XCTAssertTrue(app.staticTexts["Actions: 0"].exists, "cancelling the emoji picker counted")
  }

  func testMenuCancelAndReopen() {
    open(message)
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.09)).tap()
    XCTAssertTrue(menu.waitForNonExistence(timeout: 3))
    XCTAssertTrue(app.staticTexts["Actions: 0"].exists)
    open(message)
    pick("Yes", count: 1)
  }

  func testCustomEmoji() { custom(message) }
  func testCustomFile() { custom(app.staticTexts["Notes.txt"]) }
  func custom(_ tile: XCUIElement) {
    open(tile)
    menu.tap()
    XCTAssertTrue(menu.waitForNonExistence(timeout: 3))
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
    shot("system-keyboard")
    let face = app.keyboards.keys["😀"].firstMatch
    XCTAssertTrue(face.waitForExistence(timeout: 10))
    XCTAssertTrue(face.isHittable)
    face.tap()
    shot("custom-picked")
    XCTAssertTrue(app.staticTexts["Actions: 1"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
    open(tile)
    pick("Love", count: 2)
  }

  func testFileTile() {
    open(app.staticTexts["Notes.txt"]); pick("Like", count: 1)
  }

  func testVideoTile() {
    open(app.staticTexts["Video tile"]); pick("Like", count: 1)
  }
}
