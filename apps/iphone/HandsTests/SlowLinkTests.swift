import XCTest

/// The app on one bar of LTE: what a person does with it, a few times over, each wait told by the app
/// itself. scripts/slow-link-bench.ts runs this, on a core and a link of its own, and does for it what
/// can't be done from here; without it (SLOW_LINK) there's nothing to test.
@MainActor final class SlowLinkTests: XCTestCase {
  /// By its id, for iOS to launch: with none a test has Xcode do it, which on a hosted Mac took minutes
  /// to begin, and the test gave up.
  private lazy var app = XCUIApplication(bundleIdentifier: ProcessInfo.processInfo.environment["APP"] ?? "")
  private var bench = ""

  @discardableResult
  private func ask(_ what: String, _ of: String? = nil) async throws -> String {
    var url = try XCTUnwrap(URLComponents(string: "\(bench)/\(what)"))
    if let of { url.queryItems = [URLQueryItem(name: "of", value: of)] }
    let (data, response) = try await URLSession.shared.data(for: URLRequest(url: try XCTUnwrap(url.url), timeoutInterval: 400))
    XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200, what)
    return String(decoding: data, as: UTF8.self)
  }

  /// What's done, until nothing more comes for it; then the app is left, which has it tell how long it waited.
  private func scene(_ name: String, atItsEnd: Bool = false, _ act: () async throws -> Void) async throws {
    try await ask("begin", name)
    try await act()
    picture("\(name), at first")
    try await ask("quiet")
    picture(name)
    if atItsEnd {
      let words = try await ask("words")
      let last = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", words)).firstMatch
      XCTAssert(last.exists && last.isHittable, "\(name): the task isn't at its end")
    }
    try await leave()
    try await ask("quiet")
    try await ask("end")
  }

  /// Out of sight, which iOS tells the app a moment after it's gone.
  private func leave() async throws {
    XCUIDevice.shared.press(.home)
    for _ in 0..<100 where app.state == .runningForeground { try await Task.sleep(for: .milliseconds(100)) }
    XCTAssertNotEqual(app.state, .runningForeground)
  }

  private func picture(_ name: String) {
    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }

  /// In front, all caught up, before a scene that starts there.
  private func front(anew: Bool = false) async throws {
    if anew {
      app.terminate()
      try await ask("anew")
      app.launch()
    } else {
      app.activate()
    }
    try await ask("quiet")
  }

  private func tap(_ element: XCUIElement) {
    XCTAssert(element.waitForExistence(timeout: 30), "\(element)")
    element.tap()
  }

  private let home = XCUIApplication(bundleIdentifier: "com.apple.springboard")

  /// The first of the two in Library, at the end of its chat: by where it is on the screen, which is the
  /// home screen's to say. Asked where anything of its own is, the app is looked over whole first.
  private func tapPicture() {
    home.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 1)).withOffset(CGVector(dx: -132, dy: -224)).tap()
  }

  /// A finger's drag to the left, as to the next picture, held at its end: XCTest's own swipe went unheard on
  /// a hosted Mac.
  private func dragLeft() {
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)).press(
      forDuration: 0.03, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.5)), withVelocity: .default,
      thenHoldForDuration: 0.1)
  }

  private var close: XCUIElement { app.buttons["QLOverlayDoneButtonAccessibilityIdentifier"] }

  /// Quick Look, in: it opens a picture with nothing over it, and a tap brings its keys and its title.
  private func looking() {
    XCTAssert(app.otherElements["QLPreviewControllerView"].waitForExistence(timeout: 60), "Quick Look never came")
    for _ in 0..<5 where !close.waitForExistence(timeout: 2) { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
    XCTAssert(close.waitForExistence(timeout: 5), "Quick Look has no keys")
  }

  /// Its title of what it shows.
  private func titled(_ name: String) -> XCUIElement { app.navigationBars.matching(NSPredicate(format: "identifier BEGINSWITH %@", name)).firstMatch }

  /// The app may do what it asks iOS for: notifications once it's paired, the photos as they're first looked at.
  /// False when it hasn't asked by then.
  @discardableResult
  private func allow(within seconds: TimeInterval = 10) -> Bool {
    let key = home.buttons.matching(NSPredicate(format: "label IN {'Allow', 'Allow Full Access'}")).firstMatch
    guard key.waitForExistence(timeout: seconds) else { return false }
    key.tap()
    _ = key.waitForNonExistence(timeout: 3)
    return true
  }

  func testOneBar() async throws {
    let given = ProcessInfo.processInfo.environment
    guard let at = given["SLOW_LINK"] else { throw XCTSkip("scripts/slow-link-bench.ts runs it") }
    bench = at
    app.launchArguments = ["-open", try await ask("pair")]
    app.launch()
    var asked = allow()
    try await front()
    app.launchArguments = []
    // The one it sends below, if there's one in the simulator's library.
    let photo = try await ask("photo") == "in"
    // On a slow Mac iOS has come late to its question about notifications, which it asks as the app's
    // launched: over a scene it ends what the app times, and holds the Home key.
    for _ in 0..<3 where !asked {
      try await front(anew: true)
      asked = allow(within: 20)
    }
    try await front(anew: true)
    XCTAssertFalse(app.buttons["Pair"].exists, "It kept no pairing")
    try await leave()
    try await ask("quiet")

    for round in 0..<(given["ROUNDS"].flatMap { Int($0) } ?? 3) {
      app.terminate()
      try await ask("forget")
      try await scene("launch, nothing kept") { app.launch() }
      app.terminate()
      try await scene("launch") { app.launch() }

      // iOS takes the socket of an app that's away, and tells no one.
      try await ask("silence")
      try await ask("missed")
      try await scene("back after 11 min of work") { app.activate() }
      try await ask("restart")
      try await scene("back after a deploy") { app.activate() }

      try await front()
      try await scene("open a task", atItsEnd: true) {
        tap(app.tabBars.buttons["Spaces"])
        tap(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Count the lemons'")).firstMatch)
      }
      try await ask("silence")
      try await ask("missed")
      try await scene("back on a task after 11 min", atItsEnd: true) { app.activate() }

      try await front(anew: true)
      try await scene("pictures") {
        tap(app.tabBars.buttons["Spaces"])
        tap(app.buttons["Library"])
      }
      try await front()
      try await scene("a picture at full size") {
        let tapped = Date()
        tapPicture()
        looking()
        XCTAssert(titled("Screen 1").waitForExistence(timeout: 120))
        try await ask("took", "\(Int(Date().timeIntervalSince(tapped) * 1000))")
        try await ask("quiet")
        dragLeft()
        XCTAssert(titled("Screen 2").waitForExistence(timeout: 10))
      }

      try await front(anew: true)
      try await scene("send") { try await send("On one bar") }
      try await front()
      let words = "In a tunnel " + String(round + 1)
      try await scene("send in an 8 s drop") { try await send(words, dropped: true) }

      // Coming back with the keyboard up after a second send can leave XCTest waiting a minute
      // per tap for an animation to end. Start fresh after the core has the message (send checks
      // that), and check this round's bubble is in view on the chat we come back to.
      try await front(anew: true)
      let sent = app.staticTexts[words].firstMatch
      XCTAssert(sent.waitForExistence(timeout: 15) && sent.isHittable, "Missing the latest message: " + words)
      picture("Back after the drop")
      if photo {
        try await scene("a photo, cut off part way") {
          tap(app.buttons["Attach"])
          allow(within: 3)
          tap(app.buttons["Photo"].firstMatch)
          tap(app.buttons["Add 1"])
          let added = Date()
          try await send("On the trail", waits: false)
          try await Task.sleep(for: .seconds(30 - Date().timeIntervalSince(added)))
          try await ask("cut")
          try await ask("landed", "On the trail")
          try await ask("took", "\(Int(Date().timeIntervalSince(added) * 1000))")
        }
      }

      app.terminate()
      try await ask("forget")
      app.launchArguments = ["-open", "switchboard://item/item-1"]
      try await scene("launch on an ask, nothing kept") {
        app.launch()
        XCTAssert(app.staticTexts["Pick a color"].firstMatch.waitForExistence(timeout: 120))
      }
      app.launchArguments = []
    }
    // What it still has to tell.
    try await front()
    try await leave()
    try await ask("quiet")
  }

  private func send(_ words: String, dropped: Bool = false, waits: Bool = true) async throws {
    tap(app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Message'")).firstMatch)
    _ = app.keyboards.firstMatch.waitForExistence(timeout: 5)
    app.typeText(words)
    if dropped { try await ask("drop") }
    tap(app.buttons["Send"])
    picture("\(words), as it's sent")
    if waits { try await ask("landed", words) }
  }
}
