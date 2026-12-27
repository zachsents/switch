import SwiftUI
import XCTest

@testable import Switchboard

/// A chat opens on a few of its latest lines, and takes in the ones above them as its top comes near.
@MainActor final class ChatTests: XCTestCase {
  /// `count` lines, the user's and the agent's, from `first` on: a word or two each, or of all lengths.
  private func lines(_ first: Int, _ count: Int, long: Bool = false) -> [JSON] {
    (first..<first + count).map { n in
      [
        "seq": .number(Double(n)), "time": .number(1_798_000_000_000 + Double(n) * 60_000), "who": .string(n % 2 == 0 ? "user" : "agent"),
        "text": .string("Lemon \(n)" + String(repeating: " and garden", count: long ? n * 7 % 31 : 0)), "home": .string(HOME),
      ]
    }
  }

  private func held(_ lines: [JSON], asks: [JSON] = []) -> Snapshot {
    Snapshot([
      "spaces": [["id": .string(HOME), "name": "Home"]], "threads": [], "backgroundJobs": [], "actions": .array(asks),
      "chats": [["space": .string(HOME), "lines": .array(lines), "more": true]],
    ])
  }

  /// Open at a line some way up it, as find opens it, then stood at the oldest line it draws.
  private func atTop(of phone: Phone, in window: UIWindow, opened at: Int) async throws -> UIScrollView {
    phone.chatAt[HOME] = at
    showChat(in: window)
    try await Task.sleep(for: .milliseconds(300))
    phone.chatAt[HOME] = nil
    try await Task.sleep(for: .milliseconds(50))
    let chat = try scroll(in: window)
    chat.contentOffset.y = -chat.adjustedContentInset.top
    return chat
  }

  /// Where what was in view stands in each frame of two seconds, from where it was.
  private func moves(_ chat: UIScrollView, in window: UIWindow, from was: [Int]) async throws -> Set<Int?> {
    var off: Set<Int?> = []
    for _ in 0..<120 {
      try await Task.sleep(for: .milliseconds(16))
      off.insert(moved(was, try look(chat, in: window)))
    }
    return off
  }

  private func scrolls(_ view: UIView) -> [UIScrollView] { (view as? UIScrollView).map { [$0] } ?? view.subviews.flatMap(scrolls) }

  /// Home's chat, in a window of its own.
  private func showChat(in window: UIWindow) {
    window.rootViewController = UIHostingController(rootView: ChatPane(phone: .shared, id: HOME))
  }

  private func scroll(in window: UIWindow) throws -> UIScrollView {
    try XCTUnwrap(scrolls(window).max { $0.frame.height < $1.frame.height })
  }

  private func onScreen() throws -> UIWindow {
    let window = UIWindow(windowScene: try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first))
    window.makeKeyAndVisible()
    return window
  }

  /// Opened on what it last held and given what it missed, whenever that comes: it stayed at its first
  /// eight, less than a screenful, and no finger moved it.
  func testTakesInWhatIsAbove() async throws {
    let phone = Phone.shared
    let window = try onScreen()
    var stuck: [Int] = []
    for wait in [0, 50, 100, 200, 300, 400, 500, 700, 1000] {
      phone.brain.reset()
      phone.brain.hold(1000, held(lines(100, 50)))
      showChat(in: window)
      try await Task.sleep(for: .milliseconds(wait))
      phone.brain.hold(1010, held(lines(106, 50)))
      try await Task.sleep(for: .seconds(3))
      let chat = try scroll(in: window)
      if chat.contentSize.height <= chat.bounds.height { stuck.append(wait) }
    }
    window.isHidden = true
    phone.brain.reset()
    XCTAssert(stuck.isEmpty, "less than a screenful, with more above: what it missed came \(stuck) ms after it opened")
  }

  /// Launched by a message's notification: at its end till the message is in, then there, though as many
  /// lines came as there were.
  func testOpensOnAMessageStillOnItsWay() async throws {
    let phone = Phone.shared
    let window = try onScreen()
    phone.brain.reset()
    phone.brain.hold(1000, held(lines(100, 50, long: true)))
    phone.chatAt[HOME] = 220
    showChat(in: window)
    try await Task.sleep(for: .seconds(2))
    let chat = try scroll(in: window)
    func off() -> CGFloat { chat.contentSize.height - chat.bounds.height + chat.adjustedContentInset.bottom - chat.contentOffset.y }
    XCTAssertGreaterThan(chat.contentSize.height, chat.bounds.height, "less than a screenful")
    XCTAssertLessThan(off(), 24, "not at its end before the message is in")
    phone.brain.hold(1010, held(lines(200, 50, long: true)))
    try await Task.sleep(for: .seconds(3))
    XCTAssertGreaterThan(off(), 1000, "not at the message, thirty lines up")
    phone.chatAt[HOME] = nil
    window.isHidden = true
    phone.brain.reset()
  }

  /// What's on the screen of a chat, but for its scroll bar and the shade at its top: a number for each
  /// row of its pixels.
  private func look(_ chat: UIScrollView, in window: UIWindow, new: Bool = false) throws -> [Int] {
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
    return (0..<drawn.height).map { y in
      stride(from: 0, to: drawn.width, by: 5).reduce(0) { sum, x in
        let at = y * drawn.bytesPerRow + x * 4
        return sum + Int(pixels[at]) + Int(pixels[at + 1]) + Int(pixels[at + 2])
      }
    }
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

  /// Scrolled up to the oldest line it draws, it stays there as the lines above that one come in, to the
  /// point and in every frame, and as one lands below; and they stop coming once there's room. It ran on by
  /// itself to its oldest, or what was being read jumped. The lines under it were never made: their height's
  /// a guess, which each line that comes in changes.
  func testStaysPutAsLinesComeInAbove() async throws {
    let phone = Phone.shared
    let window = try onScreen()
    phone.brain.reset()
    phone.brain.hold(1000, held(lines(100, 400, long: true)))
    let chat = try await atTop(of: phone, in: window, opened: 300)
    let was = try look(chat, in: window, new: true)
    XCTAssertGreaterThan(Set(was).count, 50, "nothing's drawn")
    let off = try await moves(chat, in: window, from: was)
    XCTAssertEqual(off, [0], "moved as lines came in above")
    let above = chat.contentOffset.y
    XCTAssertGreaterThan(above, chat.bounds.height, "nothing came in above")
    XCTAssertLessThan(above, chat.bounds.height * 7, "they never stopped coming in")
    phone.brain.hold(1010, held(lines(100, 401, long: true)))
    try await Task.sleep(for: .seconds(1))
    XCTAssertEqual(moved(was, try look(chat, in: window)), 0, "moved as one landed below")
    XCTAssertEqual(chat.contentOffset.y, above, accuracy: 1, "more came in as one landed below")
    window.isHidden = true
    phone.brain.reset()
  }

  /// At the top of all it holds as the core's older ones come in, it stays there. The time over the oldest
  /// it held, and an ask raised before that one, went as they came.
  func testStaysPutAsOlderOnesArrive() async throws {
    let phone = Phone.shared
    let window = try onScreen()
    let ask: JSON = [
      "id": "i-1", "kind": "task", "title": "Water the garden", "body": "", "space": .string(HOME), "status": "open",
      "seq": .number(1_798_000_000_000 + 280.5 * 60_000),
    ]
    phone.brain.reset()
    phone.brain.hold(1000, held(lines(300, 40, long: true), asks: [ask]))
    let chat = try await atTop(of: phone, in: window, opened: 304)
    // All it holds is drawn by now.
    try await Task.sleep(for: .seconds(1))
    chat.contentOffset.y = -chat.adjustedContentInset.top
    let was = try look(chat, in: window, new: true)
    XCTAssertGreaterThan(Set(was).count, 50, "nothing's drawn")
    let tall = chat.contentSize.height
    phone.brain.hold(1010, held(lines(250, 90, long: true), asks: [ask]))
    let off = try await moves(chat, in: window, from: was)
    XCTAssertEqual(off, [0], "moved as older ones came in")
    XCTAssertGreaterThan(chat.contentSize.height, tall + chat.bounds.height, "none came in")
    window.isHidden = true
    phone.brain.reset()
  }
}
