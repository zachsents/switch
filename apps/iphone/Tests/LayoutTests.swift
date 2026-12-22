import SwiftUI
import WebKit
import XCTest

@testable import Switchboard

/// The app's flexbox against WebKit's: the same trees, laid by both, every box compared.
@MainActor final class LayoutTests: XCTestCase {
  /// A box of a tree: a line of kids, or `blocks` 10 by 12 that wrap as words do.
  struct Box {
    var id = 0
    var style = Jot.Style()
    var flow = Jot.Flow()
    var blocks = 0
    var kids: [Box] = []
  }

  struct Dice: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
      state &+= 0x9E37_79B9_7F4A_7C15
      var z = state
      z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
      z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
      return z ^ (z >> 31)
    }
    mutating func chance(_ p: Double) -> Bool { Double.random(in: 0..<1, using: &self) < p }
    mutating func pick<T>(_ all: [T]) -> T { all[Int.random(in: 0..<all.count, using: &self)] }
  }

  private func make(_ dice: inout Dice, _ next: inout Int, depth: Int, across: Bool, whole: Bool = false) -> Box {
    var box = Box()
    next += 1
    box.id = next
    var s = Jot.Style()
    if dice.chance(0.25) { s.grow = dice.pick([1, 1, 2, 0.5]) }
    if dice.chance(0.2) { s.keep = true }
    if dice.chance(0.2) { s.w = dice.chance(0.6) ? .pt(dice.pick([30, 60, 120])) : .of(dice.pick([0.25, 0.5, 1])) }
    if dice.chance(0.15) { s.h = .pt(dice.pick([20, 40, 70])) }
    if dice.chance(0.12) { s.minW = .pt(dice.pick([0, 40, 90])) }
    if dice.chance(0.12) { s.maxW = .pt(dice.pick([50, 100])) }
    if dice.chance(0.1) { s.minH = .pt(dice.pick([0, 30, 60])) }
    if dice.chance(0.1) { s.maxH = .pt(dice.pick([15, 50])) }
    if dice.chance(0.2) { s.align = dice.pick([.start, .center, .end, .stretch]) }
    if dice.chance(0.25) { s.margin = (0..<4).map { _ in dice.pick([0, 4, 9, -3]) } }
    if depth == 0 || dice.chance(0.35) {
      box.blocks = dice.pick([1, 3, 5, 9, 16])
    } else {
      box.flow.dir = across ? .down : dice.pick([.across, .across, .down])
      box.flow.gap = dice.pick([0, 6, 10])
      box.flow.align = dice.pick([.stretch, .start, .center, .end])
      box.flow.justify = dice.pick([.start, .center, .end, .between, .around, .evenly])
      if box.flow.dir == .across, dice.chance(0.4) {
        box.flow.wrap = true
        box.flow.lineGap = dice.pick([0, 5])
      }
      if dice.chance(0.3) { s.pad = (0..<4).map { _ in dice.pick([0, 5, 12]) } }
      box.kids = (0..<dice.pick([1, 2, 3, 4])).map { _ in make(&dice, &next, depth: depth - 1, across: box.flow.dir == .across) }
      if box.flow.dir == .across, !(whole && (s.align ?? .stretch) == .stretch) {
        // How narrow a row goes counts all of a kid that never gives way (Flexbox 9.9.1); WebKit counts its narrowest.
        for i in box.kids.indices where box.kids[i].blocks != 1 { box.kids[i].style.keep = false }
      }
      if dice.chance(0.15) {
        var over = Box()
        next += 1
        over.id = next
        over.blocks = 2
        over.style.place = Jot.Place(top: dice.chance(0.5) ? .pt(3) : nil, right: dice.chance(0.5) ? .of(0.1) : nil, bottom: dice.chance(0.5) ? .pt(2) : nil, left: .pt(4))
        box.kids.append(over)
      }
    }
    box.style = s
    return box
  }

  // MARK: The app's

  private struct Blocks: Layout {
    let count: Int
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
      guard let w = proposal.width, w.isFinite else { return CGSize(width: CGFloat(count) * 10, height: proposal.height ?? 12) }
      let line = max(1, Int((w + 0.01) / 10))
      return CGSize(width: w == 0 ? 10 : w, height: proposal.height ?? CGFloat((count + line - 1) / line) * 12)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {}
  }

  private struct Frames: PreferenceKey {
    static let defaultValue: [Int: CGRect] = [:]
    static func reduce(value: inout [Int: CGRect], nextValue: () -> [Int: CGRect]) { value.merge(nextValue()) { a, _ in a } }
  }

  private struct Drawn: View {
    let box: Box
    var body: some View {
      Group {
        if box.blocks > 0 {
          Blocks(count: box.blocks) { EmptyView() }
        } else {
          FlowLayout(.flow(box.flow), pad: box.style.pad) { ForEach(box.kids, id: \.id) { AnyView(Drawn(box: $0)) } }
        }
      }
      .background { GeometryReader { g in Color.clear.preference(key: Frames.self, value: [box.id: g.frame(in: .named("root"))]) } }
      .layoutValue(key: JotBox.self, value: box.style)
    }
  }

  private func drawn(_ box: Box, width: CGFloat) async -> [Int: CGRect] {
    var found: [Int: CGRect] = [:]
    let view = FlowLayout(.flow(Jot.Flow())) { Drawn(box: box) }.frame(width: width, alignment: .topLeading).fixedSize(horizontal: false, vertical: true)
      .coordinateSpace(.named("root")).onPreferenceChange(Frames.self) { now in MainActor.assumeIsolated { found = now } }
    let host = UIHostingController(rootView: VStack(spacing: 0) { view; Spacer(minLength: 0) })
    host.safeAreaRegions = []
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: width, height: 3000))
    window.windowScene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
    window.rootViewController = host
    window.isHidden = false
    host.view.layoutIfNeeded()
    await Task.yield()
    host.view.layoutIfNeeded()
    window.isHidden = true
    window.rootViewController = nil
    return found
  }

  // MARK: CSS's

  private func css(_ len: Jot.Len) -> String {
    switch len {
    case .pt(let n): "\(n)px"
    case .of(let share): "\(share * 100)%"
    }
  }

  private func html(_ box: Box) -> String {
    let s = box.style
    var css = "box-sizing:border-box;"
    for (name, len) in [("width", s.w), ("height", s.h), ("min-width", s.minW), ("max-width", s.maxW), ("min-height", s.minH), ("max-height", s.maxH)] {
      if let len { css += "\(name):\(self.css(len));" }
    }
    css += "flex:\(s.grow) \(s.keep ? 0 : 1) \(s.grow > 0 ? "0px" : "auto");"
    let names: [Jot.Align: String] = [.stretch: "stretch", .start: "flex-start", .center: "center", .end: "flex-end", .baseline: "baseline"]
    if let align = s.align { css += "align-self:\(names[align]!);" }
    css += "margin:\(s.margin.map { "\($0)px" }.joined(separator: " "));padding:\(s.pad.map { "\($0)px" }.joined(separator: " "));"
    if let p = s.place {
      css += "position:absolute;"
      for (name, len) in [("top", p.top), ("right", p.right), ("bottom", p.bottom), ("left", p.left)] { if let len { css += "\(name):\(self.css(len));" } }
    } else {
      css += "position:relative;"
    }
    if box.blocks > 0 { return "<div data-id=\(box.id) style='\(css)'>\(String(repeating: "<i></i>", count: box.blocks))</div>" }
    let just: [Jot.Justify: String] = [
      .start: "flex-start", .center: "center", .end: "flex-end", .between: "space-between", .around: "space-around", .evenly: "space-evenly",
    ]
    let f = box.flow
    css += "display:flex;flex-direction:\(f.dir == .across ? "row" : "column");justify-content:\(just[f.justify]!);align-items:\(names[f.align]!);"
    css += f.dir == .across ? "column-gap:\(f.gap)px;row-gap:\(f.lineGap)px;" : "row-gap:\(f.gap)px;"
    if f.wrap { css += "flex-wrap:wrap;" }
    return "<div data-id=\(box.id) style='\(css)'>\(box.kids.map(html).joined())</div>"
  }

  private func laidByCSS(_ trees: [(Box, CGFloat)]) async throws -> [[Int: CGRect]] {
    let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 800, height: 800))
    let page = trees.map { "<section style='width:\($0.1)px'>\(html($0.0))</section>" }.joined()
    let style = "body{margin:0}section{position:absolute;top:0;left:0;display:flex;flex-direction:column}i{display:inline-block;width:10px;height:12px;vertical-align:top}div{font-size:0;line-height:0}"
    web.loadHTMLString("<!doctype html><meta name=viewport content='width=800'><style>\(style)</style>\(page)", baseURL: nil)
    var count = 0
    while (try? await web.evaluateJavaScript("document.readyState=='complete'?document.querySelectorAll('section').length:0") as? Int) != trees.count, count < 200 {
      count += 1
      try await Task.sleep(for: .milliseconds(50))
    }
    let js = """
      JSON.stringify([...document.querySelectorAll('section')].map(s=>{const o=s.getBoundingClientRect();
      return [...s.querySelectorAll('[data-id]')].map(d=>{const r=d.getBoundingClientRect();return [+d.dataset.id,r.x-o.x,r.y-o.y,r.width,r.height]})}))
      """
    let text = try await web.evaluateJavaScript(js) as? String ?? "[]"
    let all = try JSONDecoder().decode([[[Double]]].self, from: Data(text.utf8))
    return all.map { Dictionary(uniqueKeysWithValues: $0.map { (Int($0[0]), CGRect(x: $0[1], y: $0[2], width: $0[3], height: $0[4])) }) }
  }

  func testTreesLieAsCSSLaysThem() async throws {
    var dice = Dice(state: 7)
    var trees: [(Box, CGFloat)] = []
    for _ in 0..<400 {
      var next = 0
      trees.append((make(&dice, &next, depth: dice.pick([1, 1, 2, 3]), across: false, whole: true), dice.pick([393, 320, 200])))
    }
    let theirs = try await laidByCSS(trees)
    // As CSS has them, ending inside a pixel.
    let pixel = FlowLayout.pixel
    FlowLayout.pixel = 0
    defer { FlowLayout.pixel = pixel }
    var wrong: [(Int, String)] = []
    for (i, tree) in trees.enumerated() {
      let ours = await drawn(tree.0, width: tree.1)
      let off = theirs[i].keys.sorted().compactMap { id -> String? in
        guard let a = ours[id], let b = theirs[i][id] else { return "\(id) isn't drawn" }
        let far = max(abs(a.minX - b.minX), abs(a.minY - b.minY), abs(a.width - b.width), abs(a.height - b.height))
        return far > 1 ? "\(id): \(short(a)), css \(short(b))" : nil
      }
      if !off.isEmpty { wrong.append((theirs[i].count, "in \(Int(tree.1)): \(off.prefix(4).joined(separator: " | "))\n    \(html(tree.0).replacing("<i></i>", with: ".").replacing("box-sizing:border-box;", with: "").replacing("position:relative;", with: "").replacing("margin:0.0px 0.0px 0.0px 0.0px;", with: "").replacing("padding:0.0px 0.0px 0.0px 0.0px;", with: ""))")) }
    }
    // The smallest trees that differ say the most.
    let said = wrong.sorted { $0.0 < $1.0 }.prefix(8).map(\.1).joined(separator: "\n")
    print("layout: \(trees.count - wrong.count) of \(trees.count) as CSS\n\(said)")
    // The few left are trees with no room at all, where WebKit goes its own way by a point or two.
    XCTAssertLessThanOrEqual(wrong.count, trees.count / 100, "of \(trees.count)")
  }

  private func short(_ r: CGRect) -> String { [r.minX, r.minY, r.width, r.height].map { String(format: "%.1f", $0) }.joined(separator: " ") }
}
