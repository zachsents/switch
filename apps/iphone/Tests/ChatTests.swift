import SwiftUI
import XCTest

@testable import Switchboard

/// A chat opened on what it last held, and given what it missed. It draws a few of its latest lines at
/// first, and takes in the ones above them while its top's in view.
@MainActor final class ChatTests: XCTestCase {
  private let phone = Phone.shared
  private var window: UIWindow!

  override func setUp() async throws {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    window = UIWindow(windowScene: scene)
    window.makeKeyAndVisible()
  }

  override func tearDown() async throws {
    window.isHidden = true
    phone.chatAt = [:]
    phone.brain.reset()
  }

  /// `count` lines, the user's and the agent's, from `first` on: a word or two each, or a paragraph.
  private func lines(_ first: Int, _ count: Int, long: Bool = false) -> Snapshot {
    let lines = (first..<first + count).map { n -> JSON in
      [
        "seq": .number(Double(n)), "time": .number(1_798_000_000_000 + Double(n) * 60_000), "who": .string(n % 2 == 0 ? "user" : "agent"),
        "text": .string("Lemon \(n)" + (long ? String(repeating: " by the sea", count: 25) : "")), "home": .string(HOME),
      ]
    }
    return Snapshot([
      "spaces": [["id": .string(HOME), "name": "Home"]], "threads": [], "backgroundJobs": [],
      "chats": [["space": .string(HOME), "lines": .array(lines), "more": true]],
    ])
  }

  /// Opened on `was`, and given `now` after `wait`: how much of it there is, in screens, and how far it
  /// stands from its end, before and three seconds after.
  private func opened(on was: Snapshot, given now: Snapshot, after wait: Duration) async throws -> [(screens: CGFloat, off: CGFloat)] {
    func stands() throws -> (screens: CGFloat, off: CGFloat) {
      func all(_ view: UIView) -> [UIScrollView] { (view as? UIScrollView).map { [$0] } ?? view.subviews.flatMap(all) }
      let chat = try XCTUnwrap(all(window).max { $0.frame.height < $1.frame.height })
      let end = chat.contentSize.height - chat.bounds.height + chat.adjustedContentInset.bottom
      return (chat.contentSize.height / chat.bounds.height, max(0, end - chat.contentOffset.y))
    }
    phone.brain.reset()
    phone.brain.hold(1000, was)
    window.rootViewController = UIHostingController(rootView: ChatPane(phone: phone, id: HOME))
    try await Task.sleep(for: wait)
    let before = try stands()
    phone.brain.hold(1010, now)
    try await Task.sleep(for: .seconds(3))
    return [before, try stands()]
  }

  /// Whenever what it missed comes: it stayed at its first eight, less than a screenful, and no finger
  /// moved it.
  func testTakesInWhatIsAbove() async throws {
    var stuck: [Int] = []
    for wait in [0, 50, 100, 200, 300, 400, 500, 700, 1000] {
      let stood = try await opened(on: lines(100, 50), given: lines(106, 50), after: .milliseconds(wait))
      if stood[1].screens <= 1 { stuck.append(wait) }
    }
    XCTAssert(stuck.isEmpty, "less than a screenful, with more above: what it missed came \(stuck) ms after it opened")
  }

  /// Launched by a message's notification: at its end till the message is in, then there, though as many
  /// lines came as there were.
  func testOpensOnAMessageStillOnItsWay() async throws {
    phone.chatAt[HOME] = 220
    let stood = try await opened(on: lines(100, 50, long: true), given: lines(200, 50, long: true), after: .seconds(2))
    XCTAssertLessThan(stood[0].off, 24, "not at its end before the message is in")
    XCTAssertGreaterThan(stood[1].off, 1000, "not at the message, thirty lines up")
  }
}
