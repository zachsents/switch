import SwiftUI
import XCTest

@testable import Switchboard

/// A chat opens on a few of its latest lines, and takes in the ones above them before they're scrolled up
/// to: what's in view stays where it is as they come.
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
    phone.chatAt[HOME] = nil
    phone.brain.reset()
  }

  /// `count` lines, the user's and the agent's, a minute apart from `first` on: a word or two each, or of
  /// all lengths.
  private func lines(_ first: Int, _ count: Int, long: Bool = false) -> [JSON] {
    (first..<first + count).map { n in
      [
        "seq": .number(Double(n)), "time": .number(time(n)), "who": .string(n % 2 == 0 ? "user" : "agent"),
        "text": .string("Lemon \(n)" + String(repeating: " and garden", count: long ? n * 7 % 31 : 0)), "home": .string(HOME),
      ]
    }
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

  private func show() { window.rootViewController = UIHostingController(rootView: ChatPane(phone: phone, id: HOME)) }

  private func chat() throws -> UIScrollView {
    func scrolls(_ view: UIView) -> [UIScrollView] { (view as? UIScrollView).map { [$0] } ?? view.subviews.flatMap(scrolls) }
    return try XCTUnwrap(scrolls(window).max { $0.frame.height < $1.frame.height })
  }

  /// Once it's stood still for a second: lines come in a few at a time till there's room.
  private func atRest() async throws -> UIScrollView {
    var (stood, was) = (0, [CGFloat]())
    for _ in 0..<300 where stood < 20 {
      try await Task.sleep(for: .milliseconds(50))
      let chat = try chat()
      let now = [chat.contentSize.height, chat.contentOffset.y]
      (stood, was) = (now == was ? stood + 1 : 0, now)
    }
    XCTAssertEqual(stood, 20, "never at rest")
    return try chat()
  }

  /// Opened at its end, or at a line as find opens it.
  private func open(at line: Int? = nil) async throws -> UIScrollView {
    phone.chatAt[HOME] = line
    show()
    return try await atRest()
  }

  /// Moved, and no longer held at the line it was opened at.
  private func move(_ chat: UIScrollView, to y: (UIScrollView) -> CGFloat) async throws {
    phone.chatAt[HOME] = nil
    try await Task.sleep(for: .milliseconds(100))
    chat.contentOffset.y = y(chat)
  }

  private func top(_ chat: UIScrollView) -> CGFloat { -chat.adjustedContentInset.top }
  private func end(_ chat: UIScrollView) -> CGFloat { chat.contentSize.height - chat.bounds.height + chat.adjustedContentInset.bottom }

  /// What's on its screen, but for its scroll bar and the shade at its top: a number for each row of pixels.
  private func look(_ chat: UIScrollView, new: Bool = false) throws -> [Int] {
    var at = chat.convert(chat.bounds, to: window)
    at = CGRect(x: at.minX, y: at.minY + 100, width: at.width - 40, height: at.height - 100)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    format.preferredRange = .standard
    let image = UIGraphicsImageRenderer(bounds: at, format: format).image { _ in
      window.drawHierarchy(in: window.bounds, afterScreenUpdates: new)
    }
    let drawn = try XCTUnwrap(image.cgImage)
    let pixels = [UInt8](try XCTUnwrap(drawn.dataProvider?.data as Data?))
    let rows = (0..<drawn.height).map { y in
      stride(from: 0, to: drawn.width, by: 5).reduce(0) { sum, x in
        let at = y * drawn.bytesPerRow + x * 4
        return sum + Int(pixels[at]) + Int(pixels[at + 1]) + Int(pixels[at + 2])
      }
    }
    if new { XCTAssertGreaterThan(Set(rows).count, 50, "nothing's drawn") }
    return rows
  }

  /// How many points down (or up) from `a` what's in `b` is; nil when it's none of it there.
  private func moved(_ a: [Int], _ b: [Int]) -> Int? {
    func apart(_ by: Int) -> Int {
      let both = max(0, by)..<min(b.count, a.count + by)
      return both.reduce(0) { $0 + abs(b[$1] - a[$1 - by]) } / both.count
    }
    // Half of what a point's move makes of it.
    let near = zip(a, a.dropFirst()).reduce(0) { $0 + abs($1.0 - $1.1) } / a.count / 2
    return apart(0) <= near ? 0 : (-300...300).first { apart($0) <= near }
  }

  /// Where what was in view stands in each frame of two seconds, from where it was.
  private func moves(_ chat: UIScrollView, from was: [Int]) async throws -> Set<Int?> {
    var off: Set<Int?> = []
    for _ in 0..<120 {
      try await Task.sleep(for: .milliseconds(16))
      off.insert(moved(was, try look(chat)))
    }
    return off
  }

  /// Opened on what it last held and given what it missed, whenever that comes, it's at its end with more
  /// above it than it opened on: it stayed at that, less than a screenful, and no finger moved it. And it's
  /// kept at its end as the next one lands.
  func testTakesInWhatIsAbove() async throws {
    var (stuck, astray): ([Int], [Int]) = ([], [])
    for wait in [0, 50, 100, 200, 300, 400, 500, 700, 1000] {
      hold(1000, lines(100, 50))
      show()
      try await Task.sleep(for: .milliseconds(wait))
      hold(1010, lines(106, 50))
      let chat = try await atRest()
      if chat.contentSize.height <= chat.bounds.height * 2 { stuck.append(wait) }
      if abs(end(chat) - chat.contentOffset.y) > 2 { astray.append(wait) }
      hold(1011, lines(106, 51))
      _ = try await atRest()
      if abs(end(chat) - chat.contentOffset.y) > 2 { astray.append(-wait) }
      phone.brain.reset()
    }
    XCTAssertEqual(stuck, [], "less than two screenfuls, by how many ms after it opened what it missed came")
    XCTAssertEqual(astray, [], "not at its end, or as the next landed (minus)")
  }

  /// Scrolled up to the oldest line it draws, it stays there as the lines above that one come in, to the
  /// point and in every frame, and as one lands below; and they stop coming once there's room. It ran on by
  /// itself to its oldest, or what was being read jumped. The lines under it were never made: their height's
  /// a guess, which each line that comes in changes.
  func testStaysPutAsLinesComeInAbove() async throws {
    hold(1000, lines(100, 400, long: true))
    let chat = try await open(at: 300)
    try await move(chat, to: top)
    let was = try look(chat, new: true)
    let off = try await moves(chat, from: was)
    XCTAssertEqual(off, [0], "moved as lines came in above")
    let above = chat.contentOffset.y
    XCTAssertGreaterThan(above, chat.bounds.height, "nothing came in above")
    XCTAssertLessThan(above, chat.bounds.height * 7, "they never stopped coming in")
    hold(1010, lines(100, 401, long: true))
    try await Task.sleep(for: .seconds(1))
    XCTAssertEqual(moved(was, try look(chat)), 0, "moved as one landed below")
    XCTAssertEqual(chat.contentOffset.y, above, accuracy: 1, "more came in as one landed below")
  }

  /// At the top of all it holds as the core's older ones come in, it stays there. The time over the oldest
  /// it held, and an ask raised before that one, went as they came.
  func testStaysPutAsOlderOnesArrive() async throws {
    hold(1000, lines(300, 40, long: true), asks: [ask(after: 280)])
    let chat = try await open(at: 304)
    try await move(chat, to: top)
    _ = try await atRest()
    let (was, tall) = (try look(chat, new: true), chat.contentSize.height)
    hold(1010, lines(250, 90, long: true), asks: [ask(after: 280)])
    let off = try await moves(chat, from: was)
    XCTAssertEqual(off, [0], "moved as older ones came in")
    XCTAssertGreaterThan(chat.contentSize.height, tall + chat.bounds.height, "none came in")
  }

  /// Opened at the oldest line it holds, it's there with no word from the core; and what's at its end is
  /// what's there when it's opened at that, an ask here.
  func testOpensAtTheOldestItHolds() async throws {
    hold(1000, lines(100, 40, long: true), asks: [ask(after: 139)])
    let was = try look(await open(), new: true)
    let chat = try await open(at: 100)
    XCTAssertLessThan(chat.contentOffset.y - top(chat), 2, "not at the oldest it holds")
    // What's below was never made, and its height's a guess till it is.
    for _ in 0..<10 { try await move(chat, to: end) }
    _ = try await atRest()
    XCTAssertEqual(moved(was, try look(chat)), 0, "its end isn't as it was")
  }

  /// Opened at its newest line, or one so near its end that there's no screenful after it, it's at its end.
  func testOpensAtItsLastLines() async throws {
    hold(1000, lines(100, 40, long: true))
    let was = try look(await open(), new: true)
    for line in [139, 138, 137] {
      let chat = try await open(at: line)
      XCTAssertEqual(end(chat), chat.contentOffset.y, accuracy: 2, "short of its end at \(line)")
      XCTAssertEqual(moved(was, try look(chat, new: true)), 0, "its end isn't as it is at \(line)")
    }
  }

  /// Launched by a message's notification: at its end till the message is in, then there, though as many
  /// lines came as there were.
  func testOpensOnAMessageStillOnItsWay() async throws {
    hold(1000, lines(100, 50, long: true))
    let chat = try await open(at: 220)
    XCTAssertGreaterThan(chat.contentSize.height, chat.bounds.height * 2, "it took in no more")
    XCTAssertEqual(end(chat), chat.contentOffset.y, accuracy: 2, "not at its end before the message is in")
    hold(1010, lines(200, 50, long: true))
    _ = try await atRest()
    XCTAssertGreaterThan(end(chat) - chat.contentOffset.y, 1000, "not at the message, thirty lines up")
  }

  /// Sent to its top from its end, or from the line it was opened at, as a tap on the status bar does, it
  /// stays there: it went back to where it was with the next ones that came in.
  func testStaysAtItsTopSentThere() async throws {
    for line in [nil, 300] {
      hold(1000, lines(100, 400, long: true))
      let chat = try await open(at: line)
      let (was, from) = (try look(chat, new: true), chat.contentOffset.y)
      chat.setContentOffset(CGPoint(x: 0, y: top(chat)), animated: true)
      for n in 0..<300 where n == 0 || chat.isScrollAnimating { try await Task.sleep(for: .milliseconds(16)) }
      XCTAssertLessThan(chat.contentOffset.y, from - 1000, "it never got there")
      let off = try await moves(chat, from: look(chat, new: true))
      XCTAssertEqual(off, [0], "moved as lines came in above")
      XCTAssertNil(moved(was, try look(chat)), "back where it was sent from")
      phone.brain.reset()
    }
  }
}
