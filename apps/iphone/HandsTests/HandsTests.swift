import XCTest

/// Fingers on a widget: each thing a view's `on` answers to, touched for real, and the event it sent
/// read back from the debug screen (WidgetHands.swift).
@MainActor final class HandsTests: XCTestCase {
  private let app = XCUIApplication()

  override func setUp() async throws { continueAfterFailure = true }

  private func show(_ kids: [String]) {
    app.launchEnvironment["WIDGET_HANDS"] = #"{"id":"root","part":"flow","dir":"down","align":"stretch","justify":"start","kids":["# + kids.joined(separator: ",") + "]}"
    app.launch()
    XCTAssert(app.staticTexts["heard"].waitForExistence(timeout: 60))
  }

  private func words(_ id: String, _ t: String) -> String {
    #"{"id":"\#(id)","part":"text","runs":[{"t":"\#(t)"}],"size":15,"line":20,"weight":400,"style":{"pad":[12,16,12,16]}}"#
  }

  private func pad(_ id: String, _ on: String, h: Int = 80) -> String {
    ##"{"id":"\##(id)","part":"flow","dir":"down","align":"stretch","justify":"start","style":{"h":\##(h),"bg":"#334455"},"said":{"label":"\##(id)"},"on":\##(on),"kids":[\##(words(id + ".t", id + " words"))]}"##
  }

  private func at(_ label: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch }

  private var heard: String { app.staticTexts["heard"].label }

  private func hears(_ words: String, _ line: UInt = #line) {
    let here = expectation(for: NSPredicate(format: "label CONTAINS[c] %@", words), evaluatedWith: app.staticTexts["heard"])
    if XCTWaiter.wait(for: [here], timeout: 8) != .completed { XCTFail("no “\(words)” in:\n\(heard.suffix(900))", line: line) }
  }

  private func clear() { app.buttons["clear"].tap() }

  func testPresses() {
    show([
      pad("one", #"{"press":true}"#), pad("two", #"{"press":true,"double":true}"#), pad("long", #"{"press":true,"hold":600}"#),
      pad("more", #"{"press":true,"again":true}"#),
    ])
    at("one").tap()
    hears(#"one {"event":"press""#)
    at("two").doubleTap()
    hears(#"two {"event":"double""#)
    clear()
    at("long").press(forDuration: 1.2)
    hears(#"long {"event":"hold""#)
    XCTAssertFalse(heard.contains("press"), "a hold isn't a press too: \(heard)")
    clear()
    at("more").press(forDuration: 3)
    XCTAssertGreaterThan(heard.components(separatedBy: #"more {"event":"press""#).count, 4, heard)
  }

  func testADragLeavesThePageItsScroll() {
    show([pad("slide", #"{"drag":"across"}"#, h: 200), pad("free", #"{"drag":"both"}"#, h: 200)])
    let slide = at("slide")
    let mid = slide.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5))
    mid.press(forDuration: 0.05, thenDragTo: slide.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5)))
    hears(#""phase":"start""#)
    hears(#""phase":"end""#)
    clear()
    let before = slide.frame.minY
    slide.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9)).press(forDuration: 0.02, thenDragTo: slide.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.1)), withVelocity: .fast, thenHoldForDuration: 0)
    XCTAssertFalse(heard.contains("drag"), heard)
    XCTAssertLessThan(at("slide").frame.minY, before - 20, "the page scrolled")
  }

  func testPinch() {
    show([pad("big", #"{"zoom":true}"#, h: 300)])
    at("big").pinch(withScale: 1.8, velocity: 1.5)
    hears(#"big {"#)
    hears(#""event":"zoom""#)
  }

  func testSortAndLasso() {
    let items = ["a", "b", "c", "d"].map { pad($0, #"{"item":"\#($0)"}"#, h: 56) }.joined(separator: ",")
    show([
      #"{"id":"list","part":"flow","dir":"down","align":"stretch","justify":"start","on":{"sort":{"axis":"down"}},"kids":[\#(items)]}"#,
    ])
    at("a").press(forDuration: 1.0, thenDragTo: at("c"), withVelocity: .slow, thenHoldForDuration: 0.4)
    hears(#""event":"moved""#)
    hears(#""item":"a""#)
  }

  func testControls() {
    show([
      #"{"id":"sw","part":"switch","value":false,"said":{"label":"Lights"}}"#,
      #"{"id":"seg","part":"segmented","options":[{"value":"day","label":"Day"},{"value":"week","label":"Week"}],"value":"day"}"#,
      #"{"id":"sl","part":"slider","label":"Level","figure":"5","min":0,"max":10,"step":1,"value":5}"#,
      #"{"id":"f","part":"field","value":"","seq":1,"placeholder":"Name","lines":[1,1]}"#,
      #"{"id":"m","part":"menu","items":[{"id":"copy","label":"Copy it"},{"id":"bin","label":"Delete it","danger":true}],"kids":[{"id":"mk","part":"key","look":"key","size":"regular","kids":[\#(words("mk.t", "Menu"))]}]}"#,
      #"{"id":"k","part":"key","look":"go","size":"regular","on":{"press":true},"kids":[\#(words("k.t", "Send"))]}"#,
    ])
    app.switches.firstMatch.tap()
    hears(#"sw {"event":"change","value":true"#)
    at("Week").tap()
    hears(#"seg {"event":"change","value":"week""#)
    // By a finger on its thumb, the only place it's dragged from: `adjust` wants the system's own
    // slider. Its middle isn't its frame's, which has the figure at its end too.
    let level = app.sliders.firstMatch
    level.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.5)).press(forDuration: 0.2, thenDragTo: level.coordinate(withNormalizedOffset: CGVector(dx: 0.75, dy: 0.5)))
    hears(#"sl {"event":"c"#)
    let field = app.textFields["jot-f"]
    field.tap()
    field.typeText("Pasta\n")
    hears(#"f {"event":"change","value":"Pasta""#)
    hears(#"f {"event":"commit","value":"Pasta""#)
    at("Send").tap()
    hears(#"k {"event":"press""#)
    app.buttons["jot-m"].tap()
    app.buttons["Copy it"].tap()
    hears(#"m {"event":"choose","id":"copy""#)
  }

  /// A message that says where its caret is, with the engine behind it: a name picked is written in, and
  /// what's typed next goes on after it.
  func testAMentionIsWritten() {
    app.launchEnvironment["WIDGET_HANDS"] = #"""
      [{"version":"1.0","createSurface":{"surfaceId":"m","catalogId":"https://jotui.example/catalog/v1.json",
      "dataModel":{"people":[{"id":"ines","name":"Inès Moreau"},{"id":"kofi","name":"Kofi Mensah"}]},
      "components":[{"id":"root","component":"Mention","text":"Reply","value":{"@path":"/msg"},"trigger":"@",
      "events":[{"name":"mention"}],"children":{"componentId":"n3","path":"/people"}},
      {"id":"n3","component":"Section","text":"/","children":["n4"]},{"id":"n4","component":"Item","text":"remind"}]}}]
      """#
    app.launch()
    XCTAssert(app.staticTexts["heard"].waitForExistence(timeout: 60))
    let field = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'jot-' AND (elementType == %d OR elementType == %d)", XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue)).firstMatch
    XCTAssert(field.waitForExistence(timeout: 10), app.debugDescription)
    field.tap()
    field.typeText("Hi @ko")
    let kofi = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Kofi Mensah'")).firstMatch
    XCTAssert(kofi.waitForExistence(timeout: 10), heard)
    guard kofi.exists else { return }
    kofi.tap()
    app.typeText("thanks")
    let written = expectation(for: NSPredicate(format: "value CONTAINS %@", "Hi @Kofi Mensah thanks"), evaluatedWith: field)
    XCTAssertEqual(XCTWaiter.wait(for: [written], timeout: 8), .completed, "\(field.value ?? "")")
  }

  /// What a popup holds shows by its key, and a tap outside it says so.
  func testAPopupOpens() {
    show([
      #"{"id":"pop","part":"popup","open":true,"side":"bottom","align":"start","kids":[{"id":"pk","part":"key","look":"key","size":"regular","kids":[\#(words("pk.t", "Filter"))]},\#(words("pop.t", "Only the open ones"))]}"#,
    ])
    XCTAssert(app.staticTexts["Only the open ones"].waitForExistence(timeout: 10), heard)
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9)).tap()
    hears(#"pop {"event":"dismiss""#)
  }

  /// A time nobody chose, and one to the second under words of its own: a tap on either opens the
  /// system's picker, and the seconds stay as its hour turns.
  func testATimeIsPicked() {
    show([
      #"{"id":"unset","part":"when","value":"","date":false,"time":true,"placeholder":"Pick a time","style":{"pad":[12,16,12,16]}}"#,
      #"{"id":"clock","part":"when","value":"17:04:30","date":false,"time":true,"cycle":24,"seconds":true,"style":{"pad":[12,16,12,16]}}"#,
    ])
    let clock = app.buttons.matching(NSPredicate(format: "value == '17:04:30'")).firstMatch
    XCTAssert(clock.waitForExistence(timeout: 10), app.debugDescription)
    clock.tap()
    let hour = app.pickerWheels.firstMatch
    XCTAssert(hour.waitForExistence(timeout: 10), "it opens: \(app.debugDescription)")
    guard hour.exists else { return }
    hour.adjust(toPickerWheelValue: "09")
    hears(#"clock {"event":"change","value":"09:04:30""#)
    // A tap outside right after the wheel turned has once left it open, on a machine that had just stalled.
    for go in 1...3 where hour.exists {
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95)).tap()
      if hour.waitForNonExistence(timeout: 4) { break }
      print("probe heard: tap \(go) outside left the time open: \(heard.suffix(200).replacing("\n", with: " | "))")
    }
    XCTAssertFalse(hour.exists, "a tap outside closes it")
    app.buttons["Pick a time"].tap()
    let set = app.buttons["Set"]
    XCTAssert(set.waitForExistence(timeout: 10), "the unset one opens: \(app.debugDescription)")
    guard set.exists else { return }
    set.tap()
    hears(#"unset {"event":"change","value":""#)
  }

  /// A widget in another, both of a core's that answers in Jot: the inner is asked for with its input,
  /// drawn in its place, and works there.
  func testAWidgetInAWidgetIsDrawn() {
    let catalog = #""catalogId":"https://jotui.example/catalog/v1.json""#
    let outer = """
      [{"version":"1.0","createSurface":{"surfaceId":"outer",\(catalog),"dataModel":{},"components":[
      {"id":"root","component":"Column","children":["n3","n4","n5"]},{"id":"n3","component":"Text","text":"Printers"},
      {"id":"n4","component":"Widget","src":"shop/inner","input":"{\\"id\\":\\"p1\\"}"},{"id":"n5","component":"Text","text":"After it"}]}}]
      """
    let inner = """
      [{"version":"1.0","createSurface":{"surfaceId":"inner",\(catalog),"dataModel":{"name":"P1P"},"components":[
      {"id":"root","component":"Column","children":["n3","n5"]},
      {"id":"n3","component":"Text","text":{"@call":"formatString","args":{"value":"Inside ${/name}, ${/n}"}}},
      {"id":"n5","component":"Button","child":"n5.label","inc":{"@path":"/n"}},{"id":"n5.label","component":"Text","text":"More"}]}}]
      """
    app.launchEnvironment["WIDGET_HANDS"] = outer
    app.launchEnvironment["WIDGET_CORE"] = #"{"widgets":[{"app":"shop","name":"inner","title":"One","refresh":[]}],"widgets/shop/inner":\#(inner)}"#
    app.launch()
    XCTAssert(app.staticTexts["heard"].waitForExistence(timeout: 60))
    let inside = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Inside P1P'")).firstMatch
    XCTAssert(inside.waitForExistence(timeout: 20), "\(heard)\n\(app.debugDescription)")
    hears("asked widgets/shop/inner?input=")
    XCTAssert(heard.contains("jot=1") && heard.contains("p1"), heard)
    guard inside.exists else { return }
    let (before, after) = (app.staticTexts["Printers"].frame, app.staticTexts["After it"].frame)
    XCTAssert(before.maxY <= inside.frame.minY && inside.frame.maxY <= after.minY, "between the outer's own: \(before) \(inside.frame) \(after)")
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = "a widget in a widget"
    shot.lifetime = .keepAlways
    add(shot)
    app.buttons["More"].tap()
    let more = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Inside P1P, 1'")).firstMatch
    XCTAssert(more.waitForExistence(timeout: 10), "a press in it works: \(app.debugDescription)")
    app.launchEnvironment["WIDGET_CORE"] = nil
  }

  /// What went wrong with a model is said by a press on its mark.
  func testAModelsFaultIsSaid() {
    show([##"{"id":"mo","part":"model","src":"","name":"Bracket","material":"","color":null,"layer":null,"up":"","busy":false,"error":"The wall is thinner than the nozzle","spin":false}"##])
    let mark = app.buttons["The wall is thinner than the nozzle"]
    XCTAssert(mark.waitForExistence(timeout: 10), app.debugDescription)
    guard mark.exists else { return }
    mark.tap()
    XCTAssert(app.staticTexts["The wall is thinner than the nozzle"].waitForExistence(timeout: 10), "it's said: \(app.debugDescription)")
  }

  /// Today's parametric part: moving its slider asks for it to be built again (with no core, it says that failed).
  func testAPartIsBuiltAgainAsItsSliderMoves() {
    let basic = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"
    app.launchEnvironment["WIDGET_HANDS"] = """
      [{"version":"1.0","createSurface":{"surfaceId":"part","catalogId":"https://switch.ax/catalogs/v1/catalog.json"}},
      {"version":"1.0","updateComponents":{"surfaceId":"part","components":[
      {"id":"root","component":"Column","catalogId":"\(basic)","children":["view","wide","said"]},
      {"id":"view","component":"Model","src":{"path":"/src"},"name":{"path":"/name"},"error":{"path":"/error"},
      "action":{"event":{"name":"part_build","context":{"width":{"path":"/width"}}}}},
      {"id":"wide","component":"Slider","catalogId":"\(basic)","label":"Width","value":{"path":"/width"},"min":20,"max":80,"steps":60,"unit":"mm"},
      {"id":"said","component":"Text","catalogId":"\(basic)","text":{"path":"/error"}}]}},
      {"version":"1.0","updateDataModel":{"surfaceId":"part","value":{"width":40,"src":"","name":"part.stl","error":"none"}}}]
      """.replacing(#"{"path":"#, with: #"{"@path":"#)
    app.launch()
    XCTAssert(app.staticTexts["none"].waitForExistence(timeout: 60), "drawn, and nothing asked of it yet: \(app.debugDescription)")
    let slider = app.sliders.firstMatch
    XCTAssertEqual(slider.value as? String, "40 mm")
    // Its slide is a third of the way along.
    slider.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.5)).press(forDuration: 0.2, thenDragTo: slider.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5)))
    XCTAssert(app.staticTexts["Build failed"].waitForExistence(timeout: 10), "\(slider.value ?? ""): \(app.debugDescription)")
    XCTAssertNotEqual(slider.value as? String, "40 mm")
  }

  /// What hides the system's slider and leaves it its touch.
  func testAnUnpaintedSliderIsDragged() {
    app.launchEnvironment["WIDGET_HANDS"] = "probe"
    app.launch()
    XCTAssert(app.staticTexts["heard"].waitForExistence(timeout: 60))
    for name in ["bare", "masked", "faint"] {
      let slider = app.sliders[name]
      slider.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 0.2, thenDragTo: slider.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5)))
    }
    hears("bare moved")
    hears("faint moved")
    // Kept beside the run, passed or not: whether a clear mask takes the touch.
    let said = XCTAttachment(string: heard)
    said.name = "probe"
    said.lifetime = .keepAlways
    add(said)
    print("probe heard: \(heard.replacing("\n", with: " | "))")
  }

  /// A day under words of its own opens the system's calendar, and the one tapped is said.
  func testADayIsPicked() {
    show([#"{"id":"day","part":"when","value":"2026-12-24","date":true,"time":false,"style":{"pad":[12,16,12,16]}}"#])
    app.buttons["Date"].tap()
    let next = app.buttons.matching(NSPredicate(format: "label CONTAINS 'December 25'")).firstMatch
    XCTAssert(next.waitForExistence(timeout: 10), "it opens: \(app.debugDescription)")
    guard next.exists else { return }
    next.tap()
    hears(#"day {"event":"change","value":"2026-12-25""#)
  }

  /// Heard with the focus in the widget; not with it in a field beside it, nor with it nowhere.
  func testShortcutsAreTheWidgetsOwn() {
    let kids = [
      pad("saves", #"{"press":true,"shortcut":"mod+k mod+p"}"#), pad("plain", #"{"press":true,"shortcut":"j"}"#),
      #"{"id":"f","part":"field","value":"","seq":1,"placeholder":"Name","lines":[1,1]}"#,
    ]
    show(kids)
    app.textFields["outside"].tap()
    app.typeKey("k", modifierFlags: .command)
    app.textFields["jot-f"].tap()
    app.typeKey("p", modifierFlags: .command)
    hears(#"saves {"event":"press""#)
    XCTAssertEqual(heard.components(separatedBy: #"saves {"event":"press""#).count, 2, "only from the field in it: \(heard)")
    app.typeKey("j", modifierFlags: [])
    // Whichever case the keyboard gives a field's first letter.
    hears(#"f {"event":"change","value":"j""#)
    XCTAssertFalse(heard.contains(#"plain {"event":"press""#), "a letter typed is the field's")
    app.launchEnvironment["WIDGET_WHOLE"] = "1"
    show(kids)
    app.typeKey("j", modifierFlags: [])
    hears(#"plain {"event":"press""#)
    // The first key a test types after a launch comes without its ⌘: this one is the second.
    app.typeKey("k", modifierFlags: .command)
    hears(#"saves {"event":"press""#)
    app.typeKey("k", modifierFlags: .control)
    XCTAssertEqual(heard.components(separatedBy: #"saves {"event":"press""#).count, 2, "⌘K is one press, ⌃K isn't its: \(heard)")
    app.launchEnvironment["WIDGET_WHOLE"] = nil
  }

  func testWhatOpensCloses() {
    show([
      pad("under", #"{"press":true}"#),
      #"{"id":"mod","part":"modal","open":true,"kind":"dialog","title":"Rename","snap":[0.4],"kids":[\#(words("mod.t", "Inside"))]}"#,
    ])
    XCTAssert(app.staticTexts["Rename"].waitForExistence(timeout: 10))
    app.staticTexts["Rename"].swipeDown(velocity: .fast)
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
    hears(#"mod {"event":"dismiss""#)
  }

  func testARowSlidesToItsKeys() {
    show([
      #"{"id":"sw","part":"swipe","end":[{"id":"bin","label":"Delete","danger":true}],"kids":[\#(words("sw.t", "Slide this row"))]}"#,
    ])
    let row = app.staticTexts["Slide this row"]
    let from = row.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.5))
    from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: -110, dy: 0)), withVelocity: .slow, thenHoldForDuration: 0.1)
    app.buttons["Delete"].firstMatch.tap()
    hears(#"sw {"event":"choose","id":"bin""#)
  }

  func testEveryPartIsOnScreen() {
    app.launchEnvironment["WIDGET_HANDS"] = "sample"
    app.launch()
    XCTAssert(app.staticTexts["heard"].waitForExistence(timeout: 60))
    XCTAssertFalse(heard.contains("unreadable"), heard)
    for name in ["Lines", "Words"] { XCTAssert(app.staticTexts[name].waitForExistence(timeout: 10), name) }
  }
}
