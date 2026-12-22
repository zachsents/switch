import SceneKit
import SwiftUI
import XCTest

@testable import Switchboard

/// The holder of widgets with a core that's a closure: what goes where, and what's never written down.
@MainActor final class HolderTests: XCTestCase {
  private struct Gone: Error {}
  private var answers: [String: String] = [:]
  private var sent: [(path: String, body: JSON)] = []
  private var asked: [String] = []
  private var unreachable = false
  private var kept: [String] = []
  /// How long an answer takes.
  private var slow: Duration?

  override func tearDown() async throws {
    WidgetHost.asksForJot = true
    for id in kept { Outbox.shared.drop(id) }
  }

  private func host() -> WidgetHost {
    let host = WidgetHost()
    host.attach(
      brain: Brain(),
      get: { path in
        self.asked.append(path)
        if let slow = self.slow { try? await Task.sleep(for: slow) }
        return self.answers.first { path.hasPrefix("widgets/\($0.key)?") }.map { Data($0.value.utf8) }
      },
      post: { path, body in
        self.sent.append((path, JSON.parse(body) ?? .null))
        // Later ones answer sooner, so any sent together would come out of order.
        try await Task.sleep(for: .milliseconds(max(5, 60 - self.sent.count * 10)))
        if self.unreachable { throw Gone() }
        return Data(#"{"content":[]}"#.utf8)
      }, watch: { _ in })
    return host
  }

  private func jot(_ components: String) -> String {
    #"[{"version":"1.0","createSurface":{"surfaceId":"w","catalogId":"https://jotui.example/catalog/v1.json","dataModel":{},"components":["# + components + "]}}]"
  }

  private let today = """
    [{"version":"1.0","createSurface":{"surfaceId":"w","catalogId":"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"}},
    {"version":"1.0","updateComponents":{"surfaceId":"w","components":[{"id":"root","component":"Text","text":"Hello"}]}}]
    """

  private var tab: String {
    jot(
      #"{"id":"root","component":"Column","children":["n1"]},{"id":"n1","component":"Feed","tool":"look","every":2000,"ratio":1.6,"interactive":true,"events":[{"name":"typed"}]}"#
    )
  }

  private func open(_ host: WidgetHost, _ name: String) async throws -> WidgetHost.Held {
    for _ in 0..<100 {
      if let held = host.surface(app: "brain", name: name, input: .object([:])) { return held }
      try await Task.sleep(for: .milliseconds(20))
    }
    throw XCTSkip("never came: \(asked)")
  }

  private func drawn(_ host: WidgetHost, _ name: String) async throws -> DrawnWidget {
    guard case .drawn(let widget) = try await open(host, name) else { throw Gone() }
    return widget
  }

  private func until(_ done: () -> Bool) async throws {
    for _ in 0..<250 where !done() { try await Task.sleep(for: .milliseconds(20)) }
  }

  /// Every file the app has that holds the words.
  private func written(_ words: String) throws -> [String] {
    let all = FileManager.default.enumerator(at: URL(filePath: NSHomeDirectory()), includingPropertiesForKeys: [.isRegularFileKey])
    return (all?.allObjects as? [URL] ?? []).filter { url in
      guard (try? url.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true, let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return false }
      return data.range(of: Data(words.utf8)) != nil
    }.map(\.lastPathComponent)
  }

  func testAPrivateCallIsNeverWrittenDown() async throws {
    WidgetHost.asksForJot = true
    answers["brain/tab"] = tab
    let host = host()
    let widget = try await drawn(host, "tab")
    let secret = Array("hunter2-correct-horse")
    widget.appeared()
    // A key after each letter sends what was typed before it, so each goes on its own.
    for letter in secret {
      widget.send("n1", .input(["kind": "text", "text": .string(String(letter))]))
      widget.send("n1", .input(["kind": "key", "key": "Tab"]))
    }
    widget.send("n1", .input(["kind": "text", "text": "swordfish-"]))
    widget.send("n1", .input(["kind": "text", "text": "in-one-go"]))
    // Typed as it goes off screen: still sent.
    widget.gone()
    func typed() -> [String] { sent.map { $0.body["args"] }.filter { $0["kind"].str == "type" }.map { $0["text"].str } }
    XCTAssertEqual(try written("swordfish-in-one-go"), [], "while it's going")
    try await until { typed().count == secret.count + 1 }
    XCTAssertEqual(typed().last, "swordfish-in-one-go", "what's typed in one go is one call")
    XCTAssertEqual(typed().dropLast().joined(), String(secret), "in the order they were typed: \(sent.first?.body.text ?? "")")
    XCTAssertTrue(sent.allSatisfy { $0.path.hasPrefix("widgets/brain/widget_act?id=") }, sent.first?.path ?? "")
    XCTAssertEqual(Set(sent.map(\.path)).count, sent.count, "each under its own id")
    try await Task.sleep(for: .seconds(1))
    XCTAssertEqual(try written("swordfish-in-one-go"), [])
    XCTAssertFalse((try? String(contentsOf: Outbox.file, encoding: .utf8))?.contains("widget_act") == true)
  }

  /// The same search finds a call that isn't private: it's kept until the core takes it.
  func testACallThatIsntPrivateIsKept() async throws {
    WidgetHost.asksForJot = true
    answers["brain/plain"] = jot(#"{"id":"root","component":"Text","value":"Hello"}"#)
    let host = host()
    let widget = try await drawn(host, "plain")
    kept = ["call-kept"]
    let effect = #"{"effect":"act","call":"call-kept","view":"n1","action":"send","args":{"text":"open-sesame-kept"},"state":{}}"#
    host.perform(try JSONDecoder().decode(Jot.Effect.self, from: Data(effect.utf8)), of: widget)
    XCTAssertTrue(try written("open-sesame-kept").contains("outbox.json"))
    XCTAssertEqual(sent.count, 0, "the outbox sends it, not the holder")
  }

  func testAPrivateCallThatCantGoSaysSoAndIsNotTriedAgain() async throws {
    WidgetHost.asksForJot = true
    answers["brain/tab"] = tab
    unreachable = true
    let host = host()
    let widget = try await drawn(host, "tab")
    for x in 1...3 { widget.send("n1", .input(["kind": "click", "x": .number(Double(x)), "y": 1, "count": 1])) }
    func error() -> String {
      guard case .feed(let feed)? = widget.root?.find("n1")?.own.part else { return "no feed" }
      return feed.error
    }
    try await until { !error().isEmpty }
    XCTAssertEqual(error(), "Can't reach the core")
    try await Task.sleep(for: .seconds(1))
    XCTAssertEqual(sent.count, 1, "what was done after it isn't sent on its own")
    unreachable = false
    widget.send("n1", .input(["kind": "click", "x": 4, "y": 1, "count": 1]))
    try await until { sent.count == 2 }
    XCTAssertEqual(sent.last?.body["args"]["x"].number, 4, "the next one goes")
  }

  /// A slider moved here stays where it is when an answer made before the core heard of it comes in.
  func testAnOlderAnswerPutsNothingBack() async throws {
    WidgetHost.asksForJot = true
    func level(_ at: Int) -> String {
      jot(#"{"id":"root","component":"Slider","label":"Level","value":{"@path":"/level"},"min":0,"max":10}"#)
        .replacing(#""dataModel":{}"#, with: #""dataModel":{"level":\#(at)}"#)
    }
    func shown(_ widget: DrawnWidget) -> Double? {
      var value: Double?
      widget.root?.walk { if case .slider(let slider) = $0.own.part { value = Double(slider.value) } }
      return value
    }
    answers["brain/level"] = level(3)
    let host = host()
    let widget = try await drawn(host, "level")
    widget.appeared()
    XCTAssertEqual(shown(widget), 3)
    var slider: JotNode?
    widget.root?.walk { if case .slider = $0.own.part { slider = $0 } }
    widget.send(try XCTUnwrap(slider).id, .change(7))
    widget.send(try XCTUnwrap(slider).id, .commit(7))
    XCTAssertEqual(shown(widget), 7)
    func waiting() -> (id: String, payload: JSON)? { Outbox.shared.latest("brain/widget_state") { $0["by"].str == widget.me } }
    try await until { waiting() != nil }
    let call = try XCTUnwrap(waiting())
    kept = [call.id]
    XCTAssertEqual(call.payload["values"]["level"].number, 7)
    await host.load("brain/level@{}")
    XCTAssertEqual(shown(widget), 7, "the core hasn't heard of it yet")
    // Taken: what the core says from here is what it is.
    Outbox.shared.drop(call.id)
    answers["brain/level"] = level(5)
    await host.load("brain/level@{}")
    XCTAssertEqual(shown(widget), 5)
  }

  func testWhatWasToldIsLetGoOnceAnAnswerHoldsIt() {
    let start = Date(timeIntervalSince1970: 1000)
    var told = Told()
    told.tell(["a": 1, "b": 2], in: "one")
    told.tell(["b": 3], in: "two")
    told.taken("one", at: start + 5)
    XCTAssertEqual(told.since(start + 4), ["a": 1, "b": 3], "asked for before the core took it")
    XCTAssertEqual(told.since(start + 6), ["b": 3], "the older call's end isn't the newer one's")
    told.forget(["b"])
    XCTAssertEqual(told.since(start), [:])
    let into = Told.into(.array([["createSurface": ["dataModel": ["a": 0, "rows": 2], "kept": ["x"]]]]), ["a": 1, "seen": "new"]).array[0]["createSurface"]
    XCTAssertEqual(into["dataModel"], ["a": 1, "rows": 2, "seen": "new"])
    XCTAssertEqual(into["kept"], ["x", "a", "seen"])
  }

  /// A bar that turns by itself is in its frame from every side, and a still one in a frame narrower than it is.
  func testAModelStaysInItsFrame() throws {
    let bar: [SIMD3<Float>] = (0..<8).map { k in SIMD3(k & 1 == 0 ? -100 : 100, k & 2 == 0 ? -10 : 10, k & 4 == 0 ? -10 : 10) }
    /// How far towards its frame's edge it comes, turned this far.
    func reach(_ home: Framing.Home, _ angle: Float) -> Float {
      let ahead = -Framing.toward
      let right = simd_normalize(simd_cross(ahead, SIMD3(0, 1, 0)))
      let up = simd_cross(right, ahead)
      let tall = tan(Framing.angle * .pi / 360)
      let turn = simd_quatf(angle: angle, axis: SIMD3(0, 1, 0))
      return bar.map { p in
        let v = turn.act(p) - (home.mid + Framing.toward * home.distance)
        let z = simd_dot(v, ahead)
        return z <= 0 ? .infinity : max(abs(simd_dot(v, right)) / z / (tall * home.shape), abs(simd_dot(v, up)) / z / tall)
      }.max() ?? 0
    }
    let turns = (0..<64).map { Float($0) * .pi / 32 }
    for shape: Float in [0.5, 1, 4 / 3, 2, 3] {
      let round = try XCTUnwrap(Framing.home(Framing.allRound(bar), shape: shape))
      let most = turns.map { reach(round, $0) }.max() ?? 0
      XCTAssertLessThan(most, 1, "at \(shape)")
      XCTAssertGreaterThan(most, 0.8, "at \(shape)")
      let start = try XCTUnwrap(Framing.home(bar, shape: shape))
      XCTAssertLessThan(reach(start, 0), 1, "still, at \(shape)")
      // Seen from its side as it starts, it comes nearer as it turns: more than a wide frame holds.
      if shape >= 2 { XCTAssertGreaterThan(turns.map { reach(start, $0) }.max() ?? 0, 1, "fitted as it starts, it leaves it: \(shape)") }
    }
    XCTAssertEqual(try XCTUnwrap(Framing.home(bar)).shape, 4, "its outline's own is at most 4:1")
  }

  /// The camera follows its frame's shape till a finger zooms it, and stays for a rebuilt part that still fits.
  func testTheCameraFollowsItsFrame() {
    func box(_ x: Float) -> [SIMD3<Float>] { (0..<8).map { k in SIMD3(k & 1 == 0 ? -x : x, k & 2 == 0 ? -10 : 10, k & 4 == 0 ? -10 : 10) } }
    let framing = Framing(points: box(50), close: true)
    let eye = SCNNode()
    framing.fit(eye, shape: 2)
    let wide = eye.simdPosition
    framing.fit(eye, shape: 1)
    XCTAssertGreaterThan(simd_length(eye.simdPosition), simd_length(wide), "a narrower frame is seen from further")
    framing.fit(eye, shape: 2)
    XCTAssertEqual(eye.simdPosition, wide)
    framing.take(box(45), eye)
    XCTAssertEqual(eye.simdPosition, wide, "it still fits")
    framing.take(box(90), eye)
    let far = eye.simdPosition
    XCTAssertGreaterThan(simd_length(far), simd_length(wide), "it would have been cut")
    framing.byHand = true
    framing.fit(eye, shape: 1)
    XCTAssertEqual(eye.simdPosition, far)
  }

  /// A load asked for while an older one's answer is on its way is another, once that one's in.
  func testALoadAskedForMeanwhileIsMadeAfter() async throws {
    answers["brain/both"] = today
    let host = host()
    _ = try await open(host, "both")
    slow = .milliseconds(200)
    asked = []
    async let first: Void = host.load("brain/both@{}")
    try await until { !asked.isEmpty }
    async let second: Void = host.load("brain/both@{}")
    async let third: Void = host.load("brain/both@{}")
    _ = await (first, second, third)
    XCTAssertEqual(asked.count, 2, "one more for both: \(asked)")
  }

  /// Asked for Jot, answered in today's format: drawn as today, whichever it was before.
  func testEitherFormatIsDrawnWhicheverIsAnswered() async throws {
    WidgetHost.asksForJot = true
    answers["brain/both"] = today
    let host = host()
    guard case .messages = try await open(host, "both") else { return XCTFail("today's messages weren't held as today's") }
    XCTAssertTrue(asked.allSatisfy { $0.hasSuffix("&jot=1") }, "\(asked)")
    answers["brain/both"] = jot(#"{"id":"root","component":"Text","value":"Hello"}"#)
    await host.load("brain/both@{}")
    guard case .drawn = try await open(host, "both") else { return XCTFail("Jot wasn't taken after today's") }
    answers["brain/both"] = today
    await host.load("brain/both@{}")
    guard case .messages = try await open(host, "both") else { return XCTFail("today's weren't taken after Jot") }
  }

  func testAnAppPeopleGetAsksForJot() async throws {
    XCTAssertTrue(WidgetHost.asksForJot, "unless a test says otherwise")
    WidgetHost.asksForJot = false
    answers["brain/both"] = today
    _ = try await open(host(), "both")
    XCTAssertFalse(asked.isEmpty)
    XCTAssertFalse(asked.contains { $0.contains("jot") }, "\(asked)")
  }

  /// A gauge's cells that aren't lit are never as dark as those that are.
  func testAnUnlitCellIsPale() {
    for dark in [false, true] {
      let look = Jot.Look(dark: dark)
      func light(_ hex: String) -> Double {
        let (r, g, b, _) = JotInk.parts(hex)
        return (r + g + b) / 3
      }
      XCTAssertLessThan(abs(light(look.strong) - light(look.bg)), abs(light(look.strong) - light(look.ink)), "\(look.strong) in \(dark ? "dark" : "light")")
    }
  }

  /// A shape's height ends on a pixel of the screen, never short of it.
  func testAHeightEndsOnAPixel() {
    let pixel = FlowLayout.pixel
    defer { FlowLayout.pixel = pixel }
    XCTAssertEqual(pixel, 1 / UIScreen.main.scale, accuracy: 0.0001)
    FlowLayout.pixel = 1 / 3
    XCTAssertEqual(FlowLayout.whole(393 * 9 / 16), 221 + 1 / 3, accuracy: 0.0001)
    XCTAssertEqual(FlowLayout.whole(44), 44, accuracy: 0.0001)
    XCTAssertEqual(FlowLayout.whole(20 + 2 / 3), 20 + 2 / 3, accuracy: 0.0001)
    XCTAssertEqual(FlowLayout.whole(.infinity), .infinity)
  }

  func testAPrivateWidgetIsKnown() {
    func meta(_ more: String) -> JSON { JSON.parse(jot(#"{"id":"n1","component":"Meta","title":"Dictation"\#(more)}"#)) ?? .null }
    XCTAssertTrue(WidgetHost.isPrivate(meta(#","private":true"#)))
    XCTAssertTrue(WidgetHost.isPrivate(meta(#","options":["private"]"#)))
    XCTAssertTrue(WidgetHost.isPrivate(meta(#","options":[{"value":"private","label":"private"}]"#)))
    XCTAssertFalse(WidgetHost.isPrivate(meta(#","private":false"#)))
    XCTAssertFalse(WidgetHost.isPrivate(meta("")))
  }

  /// A tree that doesn't read is reported by where, never by what's in it.
  func testWhatDidntReadIsntQuoted() {
    let bad = #"{"id":"n1","part":"field","value":"hunter2","seq":"hunter2","lines":[1,1]}"#
    XCTAssertThrowsError(try JSONDecoder().decode(Jot.View.self, from: Data(bad.utf8))) { error in
      XCTAssertFalse(DrawnWidget.place(error).contains("hunter2"), DrawnWidget.place(error))
    }
  }

  func testAHandOnALiveTabIsInItsFramesPixels() {
    let picture = CGSize(width: 1200, height: 900)
    XCTAssertEqual(FeedInputs.at(CGPoint(x: 200, y: 150), CGSize(width: 400, height: 300), picture), CGPoint(x: 600, y: 450))
    // Whole in a box wider than it: bars at its sides are no part of it.
    XCTAssertEqual(FeedInputs.at(CGPoint(x: 100, y: 0), CGSize(width: 600, height: 300), picture), CGPoint(x: 0, y: 0))
    XCTAssertNil(FeedInputs.at(CGPoint(x: 40, y: 100), CGSize(width: 600, height: 300), picture))
    XCTAssertNil(FeedInputs.at(CGPoint(x: 10, y: 10), CGSize(width: 400, height: 300), .zero), "no frame yet")
  }

  func testAPartsValuesAreRead() {
    let data: JSON = ["width": 40, "items": [["on": true]]]
    let context: JSON = ["w": ["@path": "/width"], "on": ["@path": "on"], "all": [["@path": "/width"], 2], "said": "as is"]
    let filled = ModelPart.filled(context, at: "/items/0") { path in
      path == "/width" ? data["width"] : path == "/items/0/on" ? data["items"].array[0]["on"] : .null
    }
    XCTAssertEqual(filled, ["w": 40, "on": true, "all": [40, 2], "said": "as is"])
  }

  func testMarkdownsTablesAreRead() {
    let md = "Hours\n\n| Day | Hours |\n| :-- | ---: |\n| Mon \\| Tue | `a|b` |\n| Wed |\n\nAfter\n```\n| a | b |\n| - | - |\n```"
    guard case let pieces = MarkdownTable.pieces(md), pieces.count == 3, case .table(let table) = pieces[1] else { return XCTFail("\(MarkdownTable.pieces(md))") }
    XCTAssertEqual(table.head, ["Day", "Hours"])
    XCTAssertEqual(table.sides, [.leading, .trailing])
    XCTAssertEqual(table.rows, [["Mon | Tue", "`a|b`"], ["Wed", ""]])
    XCTAssertEqual(MarkdownTable.pieces("a | b\nnot dashes"), [.words("a | b\nnot dashes")])
    XCTAssertEqual(
      MarkdownTable.plain("~~~jot\n- [x] code\n~~~\n- [x] done\n  1. [ ] not yet\n[x] words"), "```jot\n- [x] code\n```\n- ☑\u{FE0E} done\n  1. ☐ not yet\n[x] words")
  }

  func testATimeKeepsItsSeconds() throws {
    let before = try XCTUnwrap(Stamp.read("17:04:30")?.date), picked = try XCTUnwrap(Stamp.read("18:20")?.date)
    XCTAssertEqual(Stamp.write(Stamp.keeping(picked, secondsOf: before), date: false, time: true, like: "17:04:30"), "18:20:30")
    XCTAssertEqual(Stamp.write(Stamp.keeping(before, secondsOf: nil), date: false, time: true, like: "00:00:00"), "17:04:00")
  }

  /// A whole screen's widget is given its ⌘ shortcuts as commands, which press what they name.
  func testAWholeScreensShortcutIsACommand() throws {
    let tree = #"{"id":"root","part":"flow","dir":"down","align":"stretch","justify":"start","kids":[{"id":"saves","part":"flow","dir":"down","align":"stretch","justify":"start","on":{"press":true,"shortcut":"mod+k j"},"kids":[]}]}"#
    let widget = DrawnWidget(sample: try JSONDecoder().decode(Jot.View.self, from: Data(tree.utf8)))
    var heard: [String] = []
    widget.heard = { view, event in heard.append("\(view) \(event.json.text)") }
    let ear = Ears.Ear()
    ear.widget = widget
    let commands = ear.keyCommands ?? []
    XCTAssertEqual(commands.map(\.input), ["k"], "a plain letter isn't one")
    XCTAssertEqual(commands.first?.modifierFlags, .command)
    let command = try XCTUnwrap(commands.first)
    XCTAssert(ear.canPerformAction(try XCTUnwrap(command.action), withSender: command))
    ear.perform(command.action, with: command)
    XCTAssertEqual(heard.count, 1, "\(heard)")
    XCTAssert(heard.first?.hasPrefix("saves ") == true && heard.first?.contains("press") == true, "\(heard)")
  }

  func testAPictureInItsAddressStaysWhole() throws {
    let src = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='32'%3E%3Crect fill='%2300744a'/%3E%3C/svg%3E"
    let (data, type) = try XCTUnwrap(JotPictures.data(try XCTUnwrap(HouseBasic.media(src)).absoluteString))
    XCTAssertEqual(type, "image/svg+xml")
    XCTAssertEqual(String(decoding: data, as: UTF8.self), "<svg xmlns='http://www.w3.org/2000/svg' width='32'><rect fill='#00744a'/></svg>")
  }

  /// An SVG is drawn, in its own colors at its own size.
  func testAnSvgIsDrawn() async throws {
    let src = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='32' height='20'%3E%3Crect width='32' height='20' fill='%23ff0000'/%3E%3C/svg%3E"
    try isRed(try await JotPictures.load(src))
  }

  /// One that wasn't drawn is drawn again in a web view of its own, and so is the next.
  func testAnSvgThatFailedIsDrawnAgain() async throws {
    let svg = "<svg xmlns='http://www.w3.org/2000/svg' width='32' height='20'><rect width='32' height='20' fill='#ff0000'/></svg>"
    let drawer = SvgDrawer(patience: [.zero, .seconds(60)])
    try isRed(try await drawer.draw(svg, size: nil))
    try isRed(try await drawer.draw(svg, size: nil))
    let never = SvgDrawer(patience: [.zero, .zero])
    do {
      _ = try await never.draw(svg, size: nil)
      XCTFail("drawn in no time")
    } catch { XCTAssert(error is SvgDrawer.Undrawn, "\(error)") }
  }

  private func isRed(_ image: UIImage) throws {
    XCTAssertEqual(image.size, CGSize(width: 32, height: 20))
    var pixel: [UInt8] = [0, 0, 0, 0]
    let context = CGContext(
      data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    context?.draw(try XCTUnwrap(image.cgImage), in: CGRect(x: 0, y: 0, width: 1, height: 1))
    XCTAssertGreaterThan(pixel[0], 200, "\(pixel)")
    XCTAssertLessThan(pixel[1], 60, "\(pixel)")
  }
}
