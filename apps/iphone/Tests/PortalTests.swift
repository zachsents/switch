import WebKit
import XCTest

@testable import Switchboard

/// An ask's live screen, in the app's own windows, with a core that never answers: its web view is made once
/// what it's in has come up, and a notification's waits for its ask.
@MainActor final class PortalTests: XCTestCase {
  private let phone = Phone.shared
  private var link: CADisplayLink?
  /// In each frame that had a web view, whether what it's in was still coming up.
  private var moving: [Bool] = []

  override func setUp() async throws {
    phone.pairing.paired(Credential(core: try XCTUnwrap(URL(string: "http://127.0.0.1:9")), token: "lemon"))
    // The last run's, read from disk.
    try await rest(1)
    PortalWeb.loaded = false
    moving = []
    link = CADisplayLink(target: self, selector: #selector(frame))
    link?.add(to: .main, forMode: .common)
  }

  override func tearDown() async throws {
    link?.invalidate()
    phone.asking = nil
    phone.portal = nil
    try await rest(1)
    phone.unpair()
  }

  private func rest(_ seconds: Double) async throws { try await Task.sleep(for: .seconds(seconds)) }

  private var windows: [UIWindow] { UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows) }

  /// What's over the app's page: the ask's sheet, or the full screen.
  private var shown: UIViewController? { windows.lazy.compactMap { $0.rootViewController?.presentedViewController }.first }

  @objc private func frame() {
    func web(_ view: UIView) -> Bool { view is WKWebView || view.subviews.contains(where: web) }
    if let shown, web(shown.view) { moving.append(shown.isBeingPresented) }
  }

  private func hold(_ seq: Int, ask: Bool) {
    let item: JSON = [
      "id": "gate", "kind": "task", "title": "Unlock the garden gate", "space": .string(HOME), "status": "open", "seq": 1,
      "portal": ["app": "garden", "session": "s"],
    ]
    phone.brain.hold(
      seq,
      Snapshot([
        "spaces": [["id": .string(HOME), "name": "Home"]], "threads": [], "backgroundJobs": [], "chats": [],
        "actions": .array(ask ? [item] : []),
      ]))
  }

  func testACardsScreenIsMadeOnceItsSheetIsUp() async throws {
    hold(1, ask: true)
    phone.asking = "gate"
    try await rest(0.1)
    XCTAssertEqual(shown?.isBeingPresented, true)
    phone.asking = nil
    try await rest(2)
    XCTAssertFalse(PortalWeb.loaded, "closed on its way up, it was made anyway")
    phone.asking = "gate"
    try await rest(3)
    XCTAssertFalse(moving.isEmpty, "never made")
    XCTAssertFalse(moving.contains(true), "made while its sheet was coming up")
  }

  func testANotificationsScreenIsMadeOnceItsUp() async throws {
    hold(1, ask: true)
    phone.portal = "gate"
    try await rest(3)
    XCTAssertFalse(moving.isEmpty, "never made")
    XCTAssertFalse(moving.contains(true), "made while it was coming up")
  }

  func testANotificationsScreenWaitsForItsAsk() async throws {
    hold(1, ask: false)
    phone.portal = "gate"
    try await rest(2)
    XCTAssertEqual(phone.portal, "gate", "it closed before its ask came")
    XCTAssertFalse(PortalWeb.loaded)
    hold(2, ask: true)
    try await rest(2)
    XCTAssertFalse(moving.isEmpty, "never made")
    hold(3, ask: false)
    try await rest(2)
    XCTAssertNil(phone.portal, "its ask closed, and it stayed")
  }
}
