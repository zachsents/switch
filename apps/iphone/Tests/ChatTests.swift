import SwiftUI
import XCTest

@testable import Switchboard

/// A chat opens on a few of its latest lines, and takes in the ones above them while its top's in view.
@MainActor final class ChatTests: XCTestCase {
  /// `count` lines of a word or two, the user's and the agent's, from `first` on.
  private func lines(_ first: Int, _ count: Int) -> [JSON] {
    (first..<first + count).map { n in
      [
        "seq": .number(Double(n)), "time": .number(1_798_000_000_000 + Double(n) * 60_000), "who": .string(n % 2 == 0 ? "user" : "agent"),
        "text": .string("Lemon \(n)"), "home": .string(HOME),
      ]
    }
  }

  private func held(_ lines: [JSON]) -> Snapshot {
    Snapshot([
      "spaces": [["id": .string(HOME), "name": "Home"]], "threads": [], "backgroundJobs": [],
      "chats": [["space": .string(HOME), "lines": .array(lines), "more": true]],
    ])
  }

  private func scrolls(_ view: UIView) -> [UIScrollView] { (view as? UIScrollView).map { [$0] } ?? view.subviews.flatMap(scrolls) }

  /// Opened on what it last held and given what it missed, whenever that comes: it stayed at its first
  /// eight, less than a screenful, and no finger moved it.
  func testTakesInWhatIsAbove() async throws {
    let phone = Phone.shared
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    window.makeKeyAndVisible()
    var stuck: [Int] = []
    for wait in [0, 50, 100, 200, 300, 400, 500, 700, 1000] {
      phone.brain.reset()
      phone.brain.hold(1000, held(lines(100, 50)))
      window.rootViewController = UIHostingController(rootView: ChatPane(phone: phone, id: HOME))
      try await Task.sleep(for: .milliseconds(wait))
      phone.brain.hold(1010, held(lines(106, 50)))
      try await Task.sleep(for: .seconds(3))
      let chat = try XCTUnwrap(scrolls(window).max { $0.frame.height < $1.frame.height })
      if chat.contentSize.height <= chat.bounds.height { stuck.append(wait) }
    }
    window.isHidden = true
    phone.brain.reset()
    XCTAssert(stuck.isEmpty, "less than a screenful, with more above: what it missed came \(stuck) ms after it opened")
  }
}
