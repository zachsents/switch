import SwiftUI
import XCTest

@testable import Switchboard

/// A column by itself, and the first of its rows each time it asked for the fifty before: they're a moment coming.
@MainActor @Observable private final class Shelf {
  struct Jar: Identifiable, Equatable, Sendable { let id: Int }
  let scroller = Scroller<Int>()
  var jars: [Jar] = []
  @ObservationIgnored var asked: [Int] = []

  func ask() {
    guard let first = jars.first?.id else { return }
    asked.append(first)
    Task {
      try? await Task.sleep(for: .milliseconds(100))
      jars = (first - 50..<first).map(Jar.init) + jars
    }
  }
}

private struct ShelfPage: View {
  let shelf: Shelf

  var body: some View {
    Reel(rows: shelf.jars, scroller: shelf.scroller, about: { _ in 90 }) { Text("Jar \($0.id)").frame(height: 100) } foot: { EmptyView() }
      .older(before: shelf.scroller.nearTop ? shelf.jars.first?.id : nil) { shelf.ask() }
  }
}

/// Pages pushed as the app's own root pushes them, over one that's red.
private struct Pages: View {
  @Bindable var phone: Phone

  var body: some View {
    NavigationStack(path: $phone.path) {
      Color.red.ignoresSafeArea().navigationDestination(for: Route.self) { route in
        switch route {
        case .space(let id): SpaceView(phone: phone, id: id)
        case .thread(let id): ThreadView(phone: phone, id: id)
        default: EmptyView()
        }
      }
    }
  }
}

/// Where a chat stands as lines come in above and below what's in view, as it's opened, sent about and left
/// alone, by what's on its screen in every frame; and a task's page, which is drawn by the same column.
@MainActor final class ChatTests: XCTestCase {
  private let phone = Phone.shared
  private var window: UIWindow!

  override func setUp() async throws {
    window = UIWindow(windowScene: try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first))
    window.makeKeyAndVisible()
    phone.brain.reset()
  }

  override func tearDown() async throws {
    window.isHidden = true
    window.rootViewController = nil
    phone.chatAt[HOME] = nil
    phone.path = []
    phone.brain.reset()
  }

  /// `count` lines, the user's and the agent's, a minute apart from `first` on: a word or two each, or of
  /// all lengths.
  private func lines(_ first: Int, _ count: Int, long: Bool = false, more: String = "", in space: String = HOME) -> [JSON] {
    (first..<first + count).map { n in
      [
        "seq": .number(Double(n)), "time": .number(time(n)), "who": .string(n % 2 == 0 ? "user" : "agent"),
        "text": .string("Lemon \(n)" + String(repeating: " and garden", count: long ? n * 7 % 31 : 0) + more), "home": .string(space),
      ]
    }
  }

  /// A task's transcript: what it said, and its steps.
  private func items(_ first: Int, _ count: Int) -> [JSON] {
    (first..<first + count).map { n in
      let seq = JSON.number(Double(n))
      switch n % 5 {
      case 0: return ["seq": seq, "turn": "t", "kind": "text", "text": .string("Lemon \(n)" + String(repeating: " and garden", count: n * 7 % 60))]
      case 1, 3: return ["seq": seq, "turn": "t", "kind": "tool", "id": .string("c\(n)"), "name": "Bash", "input": ["description": .string("Water \(n)")]]
      default: return ["seq": seq, "turn": "t", "kind": "result", "id": .string("c\(n - 1)"), "output": "done"]
      }
    }
  }

  /// A task at work, on these.
  private func task(_ items: [JSON]) -> JSON {
    [
      "id": "task-1", "parent": .string("space:\(HOME)"), "title": "Count the lemons", "status": "running", "turn": "t", "opened": 1,
      "home": .string(HOME), "since": 10, "items": .array(items),
    ]
  }

  private func time(_ line: Int) -> Double { 1_798_000_000_000 + Double(line) * 60_000 }

  /// An open ask, raised just after a line.
  private func ask(after line: Int) -> JSON {
    [
      "id": "i-1", "kind": "task", "title": "Water the garden", "body": "", "space": .string(HOME), "status": "open",
      "seq": .number(time(line) + 30_000),
    ]
  }

  /// Home's chat holds these, and the core older ones.
  private func hold(_ seq: Int, _ lines: [JSON], asks: [JSON] = []) {
    phone.brain.hold(
      seq,
      Snapshot([
        "spaces": [["id": .string(HOME), "name": "Home"]], "threads": [], "backgroundJobs": [], "actions": .array(asks),
        "chats": [["space": .string(HOME), "lines": .array(lines), "more": true]],
      ]))
  }

  private func scrolls(_ view: UIView) -> [UIScrollView] { (view as? UIScrollView).map { [$0] } ?? view.subviews.flatMap(scrolls) }

  /// The page, once there is one.
  private var page: UIScrollView? { scrolls(window).max { $0.frame.height < $1.frame.height } }

  /// Once it's stood still for a second: lines are made a few at a time.
  @discardableResult private func atRest() async throws -> UIScrollView {
    var (stood, was) = (0, [CGFloat]())
    for _ in 0..<300 where stood < 20 {
      try await Task.sleep(for: .milliseconds(50))
      let now = page.map { [$0.contentSize.height, $0.contentOffset.y] } ?? []
      (stood, was) = (!now.isEmpty && now == was ? stood + 1 : 0, now)
    }
    XCTAssertEqual(stood, 20, "never at rest")
    return try XCTUnwrap(page)
  }

  /// Opened at its end, or at a line as find opens it.
  private func open(at line: Int? = nil) async throws -> UIScrollView {
    phone.chatAt[HOME] = line
    window.rootViewController = UIHostingController(rootView: ChatPane(phone: phone, id: HOME))
    return try await atRest()
  }

  /// Sent there by UIKit's own hand, as a tap on the status bar sends it to its top.
  private func fly(_ page: UIScrollView, to y: CGFloat, _ onItsWay: (() -> Void)? = nil) async throws {
    page.setContentOffset(CGPoint(x: 0, y: min(y, end(page))), animated: true)
    if let onItsWay {
      try await Task.sleep(for: .milliseconds(100))
      XCTAssert(page.isScrollAnimating, "there already")
      onItsWay()
    }
    for n in 0..<300 where n < 3 || page.isScrollAnimating { try await Task.sleep(for: .milliseconds(16)) }
    try await atRest()
  }

  private func top(_ page: UIScrollView) -> CGFloat { -page.adjustedContentInset.top }
  private func end(_ page: UIScrollView) -> CGFloat { page.contentSize.height - page.bounds.height + page.adjustedContentInset.bottom }

  /// What's on its screen, but for its scroll bar and the shade at its top: a number for each row of pixels.
  private func look(_ page: UIScrollView, new: Bool = false) throws -> [Int] {
    let at = page.convert(page.bounds, to: window)
    return try look(CGRect(x: at.minX, y: at.minY + 100, width: at.width - 40, height: at.height - 100), new: new)
  }

  private func look(_ at: CGRect, new: Bool = false) throws -> [Int] {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    format.preferredRange = .standard
    let image = UIGraphicsImageRenderer(bounds: at, format: format).image { _ in
      window.drawHierarchy(in: window.bounds, afterScreenUpdates: new)
    }
    let drawn = try XCTUnwrap(image.cgImage)
    let pixels = [UInt8](try XCTUnwrap(drawn.dataProvider?.data as Data?))
    return (0..<drawn.height).map { y in
      stride(from: 0, to: drawn.width, by: 5).reduce(0) { sum, x in
        let at = y * drawn.bytesPerRow + x * 4
        return sum + Int(pixels[at]) + Int(pixels[at + 1]) + Int(pixels[at + 2])
      }
    }
  }

  /// The tallest stretch of it with nothing there.
  private func bare(_ rows: [Int]) -> Int {
    var (most, now) = (0, 1)
    for (a, b) in zip(rows, rows.dropFirst()) {
      now = a == b ? now + 1 : 1
      most = max(most, now)
    }
    return most
  }

  /// How many points down (or up) from `a` what's in `b` is; nil when it's none of it there.
  private func moved(_ a: [Int], _ b: [Int]) -> Int? {
    func apart(_ by: Int) -> Int {
      let both = max(0, by)..<min(b.count, a.count + by)
      return both.reduce(0) { $0 + abs(b[$1] - a[$1 - by]) } / both.count
    }
    // Half of what a point's move makes of it.
    let near = zip(a, a.dropFirst()).reduce(0) { $0 + abs($1.0 - $1.1) } / a.count / 2
    let far = min(300, a.count - 1, b.count - 1)
    return apart(0) <= near ? 0 : (-far...far).first { apart($0) <= near }
  }

  /// Where what was in view stands in each frame of a second and a half after a change, from where it was.
  private func moves(_ page: UIScrollView, _ change: () -> Void) async throws -> Set<Int?> {
    let was = try look(page, new: true)
    XCTAssertGreaterThan(Set(was).count, 50, "nothing's drawn")
    change()
    var off: Set<Int?> = []
    for _ in 0..<90 {
      try await Task.sleep(for: .milliseconds(16))
      off.insert(moved(was, try look(page)))
    }
    return off
  }

  /// A page pushed on what's held has its last lines on it a frame after it's up, and they stay where they are as the
  /// others come in over them: it slid in blank, two frames and more. Only its own may be bare: made in that one, they
  /// held its sliding in up. It's counted as there (`Phone.showing`) once they are. Opened on its newest line, as a
  /// notification opens it, it's sent there as it appears, and is no later for it.
  func testComesUpOnItsLastLines() async throws {
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(true) }
    for (route, at) in [(.space("garden"), nil), (.space("garden"), 149), (.thread("task-1"), nil)] as [(Route, Int?)] {
      phone.brain.hold(
        1000,
        Snapshot([
          "spaces": [["id": .string(HOME), "name": "Home"], ["id": "garden", "name": "Garden", "parent": .string(HOME)]],
          "threads": [task(items(1180, 20))], "backgroundJobs": [], "actions": [],
          "chats": [["space": "garden", "lines": .array(lines(100, 50, long: true, in: "garden")), "more": true]],
        ]))
      window.rootViewController = UIHostingController(rootView: Pages(phone: phone))
      try await Task.sleep(for: .milliseconds(500))
      let screen = CGRect(x: 0, y: 0, width: window.bounds.width - 40, height: window.bounds.height)
      let under = try look(screen)
      let page = "\(route)\(at == nil ? "" : ", on its newest line")"
      if let at { phone.open("garden", at: at) } else { phone.open(route) }
      var (looks, there): ([[Int]], [Bool]) = ([], [])
      for _ in 0..<90 {
        await Frames.pass(1)
        looks.append(try look(screen))
        there.append(phone.showing)
      }
      try await atRest()
      // Its end, over the box: its column is the tallest of all that's scrolled there.
      let column = try XCTUnwrap(scrolls(window).max { $0.contentSize.height < $1.contentSize.height })
      let box = Int(column.convert(column.bounds, to: window).maxY)
      let end = box - 120..<box
      let last = Array(try look(screen)[end])
      XCTAssertGreaterThan(Set(last).count, 20, "nothing's drawn at the end of \(page)")
      // In each frame: the red page still, its last lines where they stay, nothing, or something else.
      let seen = looks.map { rows -> Character in
        let now = Array(rows[end])
        if zip(now, under[end]).allSatisfy({ abs($0 - $1) < $1 / 10 }) { return "r" }
        return moved(last, now) == 0 ? "l" : Set(now).count < 3 ? "0" : "x"
      }
      let up = try XCTUnwrap(seen.firstIndex { $0 != "r" }, "\(page) never came up")
      XCTAssertEqual(Set(seen[(up + 1)...]), ["l"], "\(page) came up without its last lines: \(String(seen))")
      let counted = try XCTUnwrap(there.firstIndex(of: true), "\(page) was never counted as there")
      let drawn = try XCTUnwrap(seen.firstIndex(of: "l"), "\(page): its last lines never came: \(String(seen))")
      XCTAssertLessThanOrEqual(drawn, counted + 2, "\(page) was counted as there before it was: \(String(seen))")
      window.rootViewController = nil
      phone.path = []
      phone.chatAt = [:]
      phone.brain.reset()
    }
  }

  /// Opened on what it last held and given what it missed, whenever that comes, it's at its end, and kept
  /// there as the next lands: it stayed at the few it opened on, less than a screenful.
  func testOpensAtItsEnd() async throws {
    for long in [false, true] {
      var (short, astray, blank): ([Int], [Int], [Int]) = ([], [], [])
      for wait in [0, 50, 100, 200, 300, 400, 500, 700, 1000] {
        hold(1000, lines(100, 50, long: long))
        window.rootViewController = UIHostingController(rootView: ChatPane(phone: phone, id: HOME))
        try await Task.sleep(for: .milliseconds(wait))
        hold(1010, lines(106, 50, long: long))
        let page = try await atRest()
        if page.contentSize.height <= page.bounds.height * 2 { short.append(wait) }
        if abs(end(page) - page.contentOffset.y) > 1 { astray.append(wait) }
        if bare(try look(page, new: true)) > 60 { blank.append(wait) }
        hold(1011, lines(106, 51, long: long))
        try await atRest()
        if abs(end(page) - page.contentOffset.y) > 1 { astray.append(-wait) }
        phone.brain.reset()
      }
      XCTAssertEqual(short, [], "less than two screenfuls, by how many ms after it opened what it missed came")
      XCTAssertEqual(astray, [], "not at its end, or as the next landed (minus)")
      XCTAssertEqual(blank, [], "nothing where there are lines")
    }
  }

  /// Wherever it's scrolled to there's what's said there, and it stays put, to the point and in every frame,
  /// as lines come in above it and below, and as those above it change.
  func testStaysPut() async throws {
    hold(1000, lines(300, 60, long: true))
    let page = try await open()
    var (first, last) = (300, 359)
    for y in [0, 60, 400, 2000] as [CGFloat] {
      // The ones changed at the last place, in view at this one, as they were.
      hold(1000, lines(first, last - first + 1, long: true))
      try await fly(page, to: top(page) + y)
      XCTAssertLessThan(bare(try look(page, new: true)), 60, "nothing there, \(y) from its top")
      first -= 50
      var off = try await moves(page) { hold(1010, lines(first, last - first + 1, long: true)) }
      XCTAssertEqual(off, [0], "moved as fifty came in above, \(y) from its top")
      last += 1
      off = try await moves(page) { hold(1011, lines(first, last - first + 1, long: true)) }
      XCTAssertEqual(off, [0], "moved as one landed below, \(y) from its top")
      // The fifty that came: above what's in view, or most of them.
      off = try await moves(page) { hold(1012, lines(first, 49, long: true, more: " and a word more") + lines(first + 49, last - first - 48, long: true)) }
      XCTAssertEqual(off, [0], "moved as those above it changed, \(y) from its top")
    }
  }

  /// At the top of all it holds as the core's older ones come in, it stays there. The time over the oldest
  /// it held, and an ask raised before that one, went as they came.
  func testStaysPutAsOlderOnesArrive() async throws {
    hold(1000, lines(300, 40, long: true), asks: [ask(after: 280)])
    let page = try await open()
    try await fly(page, to: top(page))
    let tall = page.contentSize.height
    let off = try await moves(page) { hold(1010, lines(250, 90, long: true), asks: [ask(after: 280)]) }
    XCTAssertEqual(off, [0], "moved as older ones came in")
    XCTAssertGreaterThan(page.contentSize.height, tall + page.bounds.height, "none came in")
  }

  /// Opened at a line it's in the middle, however far up it is, and stays there as others come and go around
  /// it; the oldest it holds, with no word from the core.
  func testOpensAtALine() async throws {
    for line in [100, 120, 300] {
      hold(1000, lines(100, 400, long: true))
      let page = try await open(at: line)
      XCTAssertGreaterThan(end(page) - page.contentOffset.y, 5000, "at its end, not at \(line)")
      XCTAssertLessThan(bare(try look(page, new: true)), 60, "nothing at \(line)")
      if line == 100 { XCTAssertEqual(page.contentOffset.y, top(page), accuracy: 1, "not at the oldest it holds") }
      let off = try await moves(page) { hold(1010, lines(line == 100 ? 100 : 60, line == 100 ? 401 : 441, long: true)) }
      XCTAssertEqual(off, [0], "moved as lines came in around \(line)")
      phone.brain.reset()
    }
  }

  /// Opened at its newest line, or one so near its end that there's no screenful after it, it's at its end.
  func testOpensAtItsLastLines() async throws {
    hold(1000, lines(100, 40, long: true), asks: [ask(after: 139)])
    let was = try look(await open(), new: true)
    for line in [139, 138, 137] {
      let page = try await open(at: line)
      XCTAssertEqual(end(page), page.contentOffset.y, accuracy: 1, "short of its end at \(line)")
      XCTAssertEqual(moved(was, try look(page, new: true)), 0, "its end isn't as it is at \(line)")
    }
  }

  /// Launched by a message's notification: at its end till the message is in, then there, though as many
  /// lines came as there were.
  func testOpensOnAMessageStillOnItsWay() async throws {
    hold(1000, lines(100, 50, long: true))
    let page = try await open(at: 220)
    XCTAssertEqual(end(page), page.contentOffset.y, accuracy: 1, "not at its end before the message is in")
    hold(1010, lines(200, 50, long: true))
    try await atRest()
    XCTAssertGreaterThan(end(page) - page.contentOffset.y, 1000, "not at the message, thirty lines up")
  }

  /// Sent to its top from its end, or from the line it was opened at, as a tap on the status bar does, it
  /// stays there: it went back to where it was with the next line that landed. Sent back to its end, it's kept there.
  func testStaysAtItsTop() async throws {
    for line in [nil, 300] {
      hold(1000, lines(100, 400, long: true))
      let page = try await open(at: line)
      try await fly(page, to: top(page))
      XCTAssertEqual(page.contentOffset.y, top(page), accuracy: 1, "it never got there")
      XCTAssertLessThan(bare(try look(page, new: true)), 60, "nothing at its top")
      let off = try await moves(page) { hold(1010, lines(100, 401, long: true)) }
      XCTAssertEqual(off, [0], "moved as one landed below")
      try await fly(page, to: end(page))
      hold(1011, lines(100, 402, long: true))
      try await atRest()
      XCTAssertEqual(end(page), page.contentOffset.y, accuracy: 1, "not kept at its end")
      XCTAssertLessThan(bare(try look(page, new: true)), 60, "nothing at its end")
      phone.brain.reset()
    }
  }

  /// Older ones come in while it's on its way to its top: it goes to the one it set out for, with them above
  /// it. It flew on to theirs, and to that of the ones before them, to the oldest there is.
  func testFliesToTheTopItSetOutFor() async throws {
    hold(1000, lines(300, 60, long: true))
    let page = try await open()
    try await fly(page, to: top(page))
    let was = try look(page, new: true)
    try await fly(page, to: end(page))
    try await fly(page, to: top(page)) { self.hold(1010, self.lines(250, 110, long: true)) }
    XCTAssertGreaterThan(page.contentOffset.y, page.bounds.height, "none came in above it")
    XCTAssertEqual(moved(was, try look(page, new: true)), 0, "not at the top it set out for")
  }

  /// A chat asks for older lines once little's left above what's in view: not as it opens, nor again as they come
  /// in. It did both.
  func testAsksForOlderOnce() async throws {
    for wait in [0, 50, 400] {
      let shelf = Shelf()
      window.rootViewController = UIHostingController(rootView: ShelfPage(shelf: shelf))
      try await Task.sleep(for: .milliseconds(wait))
      shelf.jars = (100..<150).map { .init(id: $0) }
      let page = try await atRest()
      XCTAssertEqual(end(page), page.contentOffset.y, accuracy: 1, "not at its end")
      XCTAssertEqual(shelf.asked, [], "asked as it opened, its rows in \(wait) ms after it")
      try await fly(page, to: top(page))
      XCTAssertEqual(shelf.asked, [100], "not asked once at its top")
      XCTAssertEqual(shelf.jars.count, 100, "older ones not in")
    }
  }

  /// A task opened on nothing, or on its last few steps, its transcript in at any moment after: at its end,
  /// with nothing bare, and kept there as it works. Once in three it stood past its end, on nothing.
  func testATaskOpensAtItsEnd() async throws {
    for on in [0, 10] {
      var (astray, blank): ([Int], [Int]) = ([], [])
      for wait in [0, 50, 150, 300, 600, 1000] {
        phone.brain.hold(
          2000,
          Snapshot(["spaces": [["id": .string(HOME), "name": "Home"]], "threads": [task(items(1200 - on, on))], "backgroundJobs": []]))
        window.rootViewController = UIHostingController(rootView: ThreadView(phone: phone, id: "task-1"))
        try await Task.sleep(for: .milliseconds(wait))
        phone.brain.addThreadPage("task-1", ["items": .array(items(1000, 200)), "more": true], before: .max)
        let page = try await atRest()
        if abs(end(page) - page.contentOffset.y) > 1 { astray.append(wait) }
        if bare(try look(page, new: true)) > 60 { blank.append(wait) }
        phone.brain.reset()
      }
      XCTAssertEqual(astray, [], "not at its end, by how many ms after it opened on \(on) its transcript came")
      XCTAssertEqual(blank, [], "nothing where there are steps, opened on \(on)")
    }
  }
}
