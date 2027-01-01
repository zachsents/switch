import SwiftUI
import XCTest

@testable import Switchboard

/// An ask's card, whatever is on it, on the narrowest phone to the widest, at the standard text size and a
/// large one: nothing of it reaches the margins at the screen's edges, as one wider than the screen does.
@MainActor final class AskTests: XCTestCase {
  private let phone = Phone.shared

  override func tearDown() async throws { SIS.scale = 1 }

  /// A picture of a shape, drawn before: a dark thing on white, as a shop's are.
  private func picture(_ name: String, _ w: CGFloat, _ h: CGFloat) async throws -> JSON {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let size = CGSize(width: w, height: h)
    let drawn = UIGraphicsImageRenderer(size: size, format: format).image { c in
      UIColor.white.setFill()
      c.fill(CGRect(origin: .zero, size: size))
      UIColor.darkGray.setFill()
      c.cgContext.fillEllipse(in: CGRect(origin: .zero, size: size).insetBy(dx: w * 0.06, dy: h * 0.06))
    }
    let file = FileManager.default.temporaryDirectory.appending(path: "\(name).jpg")
    try XCTUnwrap(drawn.jpegData(compressionQuality: 0.8)).write(to: file)
    await Drawn.warm(file, as: name)
    return ["name": .string("\(name).jpg"), "type": "image/jpeg", "size": 1000, "blob": .string(name)]
  }

  private func beside(_ option: Int, _ file: JSON) -> JSON {
    var file = file.object
    file["option"] = .number(Double(option))
    return .object(file)
  }

  private func link(_ label: String) -> JSON { ["label": .string(label), "url": "https://example.com/a"] }

  private let word = String(repeating: "unbroken", count: 12)

  /// Each ask by its name.
  private func asks() async throws -> [(String, JSON)] {
    let wide = try await picture("wide", 500, 250)
    let tall = try await picture("tall", 300, 900)
    let square = try await picture("square", 400, 400)
    let pano = try await picture("pano", 1600, 200)
    return [
      (
        "pictures",
        [
          "title": "Which trail shoes? The same pair is $64.76", "kind": "question",
          "body": "1. **[Meridian 17, black/fog](https://example.com/a)**: $64.76, Friday. Same as the last pair, in a new color.\n2. **[Meridian 18, carbon/ember](https://example.com/b)**: $74.95, Saturday. The newer one, softer, its heel lower.",
          "options": ["Meridian 17, black/fog, $64.76", "Meridian 18, carbon/ember, $74.95", "Harbor 19, navy, $69.95", "None of these"],
          "attachments": [beside(0, wide), beside(1, tall), beside(2, square)],
          "links": [link("M17"), link("M18"), link("Harbor 19")],
        ]
      ),
      (
        "long",
        [
          "title": .string("Which one, \(word)?"), "kind": "question", "body": .string("https://example.com/\(word)\n\n\(word)"),
          "options": [.string("The one with \(word) in it, and the words that go on after it until they need a few lines"), .string(word), "No"],
          "attachments": [beside(0, pano), beside(1, wide), beside(1, tall), beside(1, pano), wide, tall],
          "links": .array((1...9).map { link("A link, number \($0)") } + [link(word)]),
        ]
      ),
      (
        "words",
        [
          "title": "Ship it?", "kind": "question",
          "body": .string("```\nlet \(word) = \(word)\n```\n\n| Name | Price | When | Where | How |\n|---|---|---|---|---|\n| \(word) | $10 | Friday | Here | By post |\n\n> \(word)\n\n- \(word)\n  - `\(word)`\n\n$$x = \(Array(repeating: "a + b", count: 30).joined(separator: " + "))$$"),
          "options": ["Yes", "No"],
        ]
      ),
      (
        "approval",
        [
          "title": "Send it?", "kind": "approval", "body": "",
          "drafts": [["name": "a", "label": .string("To \(word)@example.com"), "text": .string("Hello \(word)")]],
          "attachments": [
            ["name": .string("\(word).pdf"), "type": "application/pdf", "size": 120000, "blob": "pdf"],
            ["name": .string("A page called \(word)"), "type": "text/html", "url": "https://example.com/page"],
          ],
          "action": ["label": "Open the whole thing in its own app", "app": "a", "tool": "b"], "links": [link("The page it's from")],
        ]
      ),
    ]
  }

  func testNothingReachesTheScreensEdges() async throws {
    for (name, fields) in try await asks() {
      var open = fields.object
      open["id"] = .string(name)
      let item = ActionItem(.object(open), at: 1)
      for (width, text) in [(320.0, 1.0), (375, 1), (440, 1), (320, 1.6), (440, 1.6)] {
        SIS.scale = text
        let at = "\(name) \(Int(width)) \(Int(text * 100))%"
        let shot = try await draw(AskCard(phone: phone, item: item) {}, width: width, as: at)
        XCTAssertLessThanOrEqual(shot.wide, width, at)
        for (side, tall) in strays(shot.image, margin: 14) { XCTAssertLessThanOrEqual(tall, 2, "\(at): something in the \(side) margin") }
      }
    }
  }

  /// The page without the system's blur at its top, which tints the margins too.
  private struct Plain: ViewModifier {
    func body(content: Content) -> some View {
      if #available(iOS 26, *) { content.scrollEdgeEffectHidden() } else { content }
    }
  }

  /// The card in a window of its own, tall enough to show all of it, and how wide its page is.
  private func draw(_ card: some View, width: CGFloat, as name: String) async throws -> (image: UIImage, wide: CGFloat) {
    let host = UIHostingController(rootView: card.modifier(Plain()).background(SIS.paper).preferredColorScheme(.dark))
    host.safeAreaRegions = []
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: width, height: 2400))
    window.windowScene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
    window.overrideUserInterfaceStyle = .dark
    window.rootViewController = host
    window.isHidden = false
    try await Task.sleep(for: .seconds(0.5))
    func pages(_ view: UIView) -> [UIScrollView] { (view as? UIScrollView).map { [$0] } ?? view.subviews.flatMap(pages) }
    let page = try XCTUnwrap(pages(host.view).first, name)
    let image = UIGraphicsImageRenderer(bounds: CGRect(x: 0, y: 0, width: width, height: min(2400, page.contentSize.height + 20))).image { _ in
      window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
    }
    window.isHidden = true
    window.rootViewController = nil
    let kept = XCTAttachment(image: image)
    kept.name = name
    kept.lifetime = .keepAlways
    add(kept)
    return (image, page.contentSize.width)
  }

  /// The tallest run of rows, in points, with anything on the paper in each side's margin: a line across the
  /// card is one of a point at most, and words, a key or a picture are more.
  private func strays(_ image: UIImage, margin: CGFloat) -> [(String, CGFloat)] {
    guard let cg = image.cgImage else { return [("whole", .infinity)] }
    let (w, h) = (cg.width, cg.height)
    var bytes = [UInt8](repeating: 0, count: w * h * 4)
    let space = CGColorSpaceCreateDeviceRGB()
    bytes.withUnsafeMutableBytes { raw in
      let drawn = CGContext(
        data: raw.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: space,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
      drawn?.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    }
    let most = Int(margin * image.scale)
    return [("left", 0..<most), ("right", (w - most)..<w)].map { side, columns in
      var (run, tallest) = (0, 0)
      for y in 0..<h {
        let paper = columns.allSatisfy { x in
          let at = (y * w + x) * 4
          return (0..<3).allSatisfy { abs(Int(bytes[at + $0]) - 0x0D) <= 3 }
        }
        run = paper ? 0 : run + 1
        tallest = max(tallest, run)
      }
      return (side, CGFloat(tallest) / image.scale)
    }
  }
}
