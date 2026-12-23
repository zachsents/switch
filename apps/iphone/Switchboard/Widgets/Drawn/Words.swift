import SwiftUI
import UIKit

/// Words as the engine sizes them, in the app's faces: runs in their own ink, weight and size, lines
/// at the height they're given, cut at their most with an ellipsis; links open, formulas are drawn.
struct JotWords: View {
  let text: Jot.Text
  @Environment(\.jotInk) private var ink
  @Environment(\.jotKeyed) private var keyed

  /// Words laid in their box: they wrap down to their longest word, or shorten when they've a most.
  struct Box: View {
    let text: Jot.Text
    let pad: [CGFloat]
    @Environment(\.jotKeyed) private var keyed

    var body: some View {
      let x: CGFloat = text.align == .center ? 0.5 : text.align == .end ? 1 : 0
      FlowLayout(.leaf(.init(least: text.lines > 0 || keyed > 0 ? 0 : JotWords.longest(text), x: x)), pad: pad) { JotWords(text: text) }
    }
  }

  var body: some View {
    let k = SIS.scale
    let extra = text.line * k - Self.natural(text)
    let (words, formulas) = Self.made(text, weight: max(text.weight, keyed))
    let shown = formulas.isEmpty ? SwiftUI.Text(words) : Math.text(words, formulas, size: text.size)
    Group {
      if let formula = Self.alone(text, formulas) {
        MathBlock(tex: formula.tex, size: text.size)
      } else {
        shown
          .tracking(text.face == .sign ? 0.3 : 0)
          .lineLimit(keyed > 0 ? 1 : text.lines > 0 ? text.lines : nil)
          .lineSpacing(max(0, extra))
          .multilineTextAlignment(text.align == .center ? .center : text.align == .end ? .trailing : .leading)
      }
    }
    .font(Self.font(text.face, size: text.size, weight: max(text.weight, keyed)))
    .foregroundStyle(JotInk.color(text.ink) ?? ink ?? SIS.ink)
    .tint(JotInk.color(text.ink) ?? ink ?? SIS.ink)
    // Half of what a line has over its letters goes above them, half below.
    .padding(.vertical, extra / 2)
    .when(text.select) { $0.textSelection(.enabled) }
  }

  static func weight(_ n: Int) -> Font.Weight { n >= 700 ? .bold : n >= 600 ? .semibold : n >= 500 ? .medium : n <= 300 ? .light : .regular }

  static func font(_ face: Jot.Face, size: CGFloat, weight: Int) -> Font {
    switch face {
    case .sans: SIS.text(size, weight: self.weight(weight))
    case .mono: SIS.data(size, weight: self.weight(weight))
    case .sign: SIS.sign(size)
    }
  }

  private static func ui(_ face: Jot.Face, size: CGFloat, weight: Int) -> UIFont {
    let size = size * SIS.scale
    let w: UIFont.Weight = weight >= 700 ? .bold : weight >= 600 ? .semibold : weight >= 500 ? .medium : .regular
    switch face {
    case .sans: return .monospacedDigitSystemFont(ofSize: size, weight: w)
    case .mono: return .monospacedSystemFont(ofSize: size, weight: w)
    case .sign: return UIFont(name: "DINCondensed-Bold", size: size) ?? .systemFont(ofSize: size, weight: .bold)
    }
  }

  /// How tall a line of it is by itself.
  private static func natural(_ text: Jot.Text) -> CGFloat { ui(text.face, size: text.size, weight: text.weight).lineHeight }

  // MARK: Runs

  private struct Key: Hashable {
    let text: Jot.Text
    let weight: Int
    let scale: CGFloat
  }

  private static var drawn: [Key: (AttributedString, [Math.Formula])] = [:]
  private static var longests: [Key: CGFloat] = [:]

  private static func made(_ text: Jot.Text, weight: Int) -> (AttributedString, [Math.Formula]) {
    let key = Key(text: text, weight: weight, scale: SIS.scale)
    if let made = drawn[key] { return made }
    var all = AttributedString()
    var formulas: [Math.Formula] = []
    // A formula may stand for a character only where every run's are numbered together.
    let maths = text.runs.count == 1 && text.runs[0].t.contains(where: { $0 == "$" || $0 == "\\" })
    for run in text.runs {
      var words = run.t
      if maths, !run.code { (words, formulas) = Math.tokened(run.t) }
      all.append(styled(run, words, text, weight: weight))
    }
    if drawn.count > 1000 { drawn.removeAll() }
    drawn[key] = (all, formulas)
    return (all, formulas)
  }

  private static func styled(_ run: Jot.Run, _ words: String, _ text: Jot.Text, weight: Int) -> AttributedString {
    var s = AttributedString(words)
    let size = run.size ?? text.size
    let heavy = max(run.weight ?? weight, run.bold ? max(600, weight) : 0)
    if run.code {
      s.swiftUI.font = SIS.data(size * 0.92, weight: self.weight(heavy))
    } else if run.size != nil || run.weight != nil || run.bold || run.italic {
      let font = font(text.face, size: size, weight: heavy)
      s.swiftUI.font = run.italic ? font.italic() : font
    }
    if let ink = run.ink { s.swiftUI.foregroundColor = JotInk.color(ink) }
    if run.strike { s.swiftUI.strikethroughStyle = .single }
    if run.mark { s.swiftUI.backgroundColor = SIS.needs.opacity(0.35) }
    if let href = run.href, let url = Blobs.resolve(href) ?? URL(string: href) {
      s.link = url
      s.swiftUI.underlineStyle = SwiftUI.Text.LineStyle(pattern: .solid, color: SIS.ink3)
      if run.ink == nil, let ink = text.ink { s.swiftUI.foregroundColor = JotInk.color(ink) }
    }
    return s
  }

  private static func alone(_ text: Jot.Text, _ formulas: [Math.Formula]) -> Math.Formula? {
    guard formulas.count == 1, let run = text.runs.first else { return nil }
    let (words, found) = Math.tokened(run.t)
    return Math.alone(words, found)
  }

  /// How wide its longest word is, unscaled: words go no narrower.
  static func longest(_ text: Jot.Text) -> CGFloat {
    let key = Key(text: text, weight: text.weight, scale: SIS.scale)
    if let known = longests[key] { return known }
    var most: CGFloat = 0
    var word: CGFloat = 0
    for run in text.runs {
      let font = ui(run.code ? .mono : text.face, size: (run.size ?? text.size) * (run.code ? 0.92 : 1), weight: max(run.weight ?? text.weight, run.bold ? 600 : 0))
      // A word may run on from one run to the next.
      var first = true
      for piece in run.t.split(omittingEmptySubsequences: false, whereSeparator: \.isWhitespace) {
        if !first { word = 0 }
        first = false
        for part in piece.split(separator: "-", omittingEmptySubsequences: false) {
          word += (String(part) as NSString).size(withAttributes: [.font: font]).width
          most = max(most, word)
          if part.endIndex != piece.endIndex { word = 0 }
        }
      }
    }
    if longests.count > 2000 { longests.removeAll() }
    let wide = ceil(most + 1)
    longests[key] = wide
    return wide
  }
}

/// Code in a block: mono, a line too long for the width going on under itself.
struct JotCode: View {
  let code: String

  var body: some View {
    Text(code).font(SIS.data(12)).foregroundStyle(SIS.ink).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// A glyph: the system's own of the same thing, else its strokes.
struct JotIcon: View {
  let name: String
  let path: String
  let size: CGFloat
  var ink: String?
  var solid = false
  @Environment(\.jotInk) private var above

  init(name: String, path: String, size: CGFloat, ink: String? = nil, solid: Bool = false) {
    (self.name, self.path, self.size, self.ink, self.solid) = (name, path, size, ink, solid)
  }

  init(icon: Jot.Icon) { self.init(name: icon.name, path: icon.path, size: icon.size, ink: icon.ink, solid: icon.solid) }

  init(glyph: Jot.Glyph, size: CGFloat) { self.init(name: glyph.name, path: glyph.path, size: size) }

  var body: some View {
    let side = size * SIS.scale
    Group {
      if let symbol = Self.symbol(name, solid: solid) {
        if Self.letters.contains(name) {
          // A letter's no taller than capitals are: at this size, as tall as the lines of the glyphs it's beside.
          Image(systemName: symbol).font(.system(size: side * 17 / 16, weight: .medium)).fixedSize()
        } else {
          // At the size of type its box is for (15 in 16), so those of a set are of one weight; one that's
          // bigger than the box so is fitted to it.
          ViewThatFits {
            Image(systemName: symbol).font(.system(size: side * 15 / 16, weight: .medium))
            Image(systemName: symbol).resizable().scaledToFit().fontWeight(.medium).padding(side * 0.06)
          }
        }
      } else if solid {
        GlyphShape(path: path).fill(.foreground, style: FillStyle(eoFill: false))
      } else {
        GlyphShape(path: path).stroke(.foreground, style: StrokeStyle(lineWidth: side / 12, lineCap: .round, lineJoin: .round))
      }
    }
    .frame(width: side, height: side)
    .foregroundStyle(JotInk.color(ink) ?? above ?? SIS.ink)
    .accessibilityHidden(true)
  }

  /// Jot's icon names as SF Symbols.
  static func symbol(_ name: String, solid: Bool) -> String? {
    guard let known = symbols[name] else { return nil }
    if solid, !known.hasSuffix(".fill"), UIImage(systemName: known + ".fill") != nil { return known + ".fill" }
    return known
  }

  private static let letters: Set = ["bold", "italic", "underline", "strikethrough"]

  private static let symbols = [
    "plus": "plus", "minus": "minus", "check": "checkmark", "x": "xmark", "trash": "trash", "help": "questionmark.circle", "info": "info.circle",
    "chevron": "chevron.down", "chevron-right": "chevron.right", "chevron-left": "chevron.left", "chevron-up": "chevron.up", "more": "ellipsis",
    "play": "play.fill", "pause": "pause.fill", "stop": "stop.fill", "restart": "arrow.counterclockwise", "skip": "forward.end.fill",
    "next": "forward.end.fill", "prev": "backward.end.fill", "skip-back": "backward.end.fill", "skip-forward": "forward.end.fill", "send": "paperplane", "code": "chevron.left.forwardslash.chevron.right",
    "braces": "curlybraces", "eye": "eye", "eye-off": "eye.slash", "visibility": "eye", "visibility-off": "eye.slash", "panel": "sidebar.right",
    "external": "arrow.up.right.square", "globe": "globe", "bed": "bed.double", "star": "star", "heart": "heart", "bell": "bell", "wifi": "wifi",
    "settings": "gearshape", "printer": "printer", "pencil": "pencil", "zap": "bolt", "bolt": "bolt", "sun": "sun.max", "moon": "moon",
    "copy": "doc.on.doc", "map": "map", "calendar": "calendar", "user": "person", "search": "magnifyingglass", "folder": "folder", "file": "doc",
    "image": "photo", "film": "film", "inbox": "tray", "mail": "envelope", "phone": "phone", "lock": "lock", "download": "arrow.down.to.line",
    "upload": "arrow.up.to.line", "share": "square.and.arrow.up", "refresh": "arrow.clockwise", "warning": "exclamationmark.triangle",
    "error": "exclamationmark.octagon", "home": "house", "cart": "cart", "volume": "speaker.wave.2", "muted": "speaker.slash", "link": "link",
    "list": "list.bullet", "grid": "square.grid.2x2", "sort": "arrow.up.arrow.down", "bold": "bold", "italic": "italic", "underline": "underline",
    "strikethrough": "strikethrough", "align-left": "text.alignleft", "align-center": "text.aligncenter", "align-right": "text.alignright",
    "align-justify": "text.justify", "rotate": "rotate.right", "zoom-in": "plus.magnifyingglass", "zoom-out": "minus.magnifyingglass",
    "move-h": "arrow.left.and.right", "pipette": "eyedropper",
  ]
}

/// A color's dot, or square; none, an empty one.
struct JotSwatch: View {
  let swatch: Jot.Swatch

  var body: some View {
    let hex = swatch.color.map { String($0.drop(while: { $0 == "#" }).prefix(6)) } ?? ""
    Swatch(color: hex, size: swatch.size * SIS.scale, chosen: swatch.chosen, square: swatch.square)
  }
}

/// An SVG path's outline on its 24 box.
nonisolated struct GlyphShape: Shape {
  let path: String

  func path(in rect: CGRect) -> Path {
    let k = min(rect.width, rect.height) / 24
    return SvgPath.read(path).applying(
      CGAffineTransform(translationX: rect.midX - 12 * k, y: rect.midY - 12 * k).scaledBy(x: k, y: k))
  }
}

/// SVG's path language as a path: every command, whole or relative.
nonisolated enum SvgPath {
  static func read(_ text: String) -> Path {
    var reader = Reader(Array(text.utf8))
    return reader.path()
  }

  private struct Reader {
    let bytes: [UInt8]
    var i = 0
    init(_ bytes: [UInt8]) { self.bytes = bytes }

    mutating func gap() { while i < bytes.count, bytes[i] == 32 || bytes[i] == 44 || (bytes[i] >= 9 && bytes[i] <= 13) { i += 1 } }

    mutating func number() -> CGFloat? {
      gap()
      let start = i
      if i < bytes.count, bytes[i] == 43 || bytes[i] == 45 { i += 1 }
      var dot = false
      var digits = false
      while i < bytes.count {
        let c = bytes[i]
        if c >= 48, c <= 57 { digits = true } else if c == 46, !dot { dot = true } else if c | 32 == 101, digits {
          // An exponent, only with digits after it.
          var j = i + 1
          if j < bytes.count, bytes[j] == 43 || bytes[j] == 45 { j += 1 }
          guard j < bytes.count, bytes[j] >= 48, bytes[j] <= 57 else { break }
          i = j
          while i < bytes.count, bytes[i] >= 48, bytes[i] <= 57 { i += 1 }
          break
        } else {
          break
        }
        i += 1
      }
      guard digits else {
        i = start
        return nil
      }
      return Double(String(decoding: bytes[start..<i], as: UTF8.self)).map { CGFloat($0) }
    }

    /// An arc's flag may run into what's after it ("a1 1 0 01.5.5").
    mutating func flag() -> Bool? {
      gap()
      guard i < bytes.count, bytes[i] == 48 || bytes[i] == 49 else { return nil }
      i += 1
      return bytes[i - 1] == 49
    }

    mutating func path() -> Path {
      var p = Path()
      var at = CGPoint.zero
      var start = CGPoint.zero
      /// The last curve's far handle, for the smooth ones.
      var cubic: CGPoint?
      var quad: CGPoint?
      var command: UInt8 = 0
      while true {
        gap()
        guard i < bytes.count else { break }
        let c = bytes[i]
        if (c | 32) >= 97, (c | 32) <= 122 {
          command = c
          i += 1
        } else if command == 0 {
          break
        }
        let relative = command >= 97
        let from = relative ? at : .zero
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: from.x + x, y: from.y + y) }
        var (nextCubic, nextQuad): (CGPoint?, CGPoint?) = (nil, nil)
        switch command | 32 {
        case 109:  // m
          guard let x = number(), let y = number() else { return p }
          at = pt(x, y)
          start = at
          p.move(to: at)
          command = relative ? 108 : 76
        case 108:  // l
          guard let x = number(), let y = number() else { return p }
          at = pt(x, y)
          p.addLine(to: at)
        case 104:  // h
          guard let x = number() else { return p }
          at.x = from.x + x
          p.addLine(to: at)
        case 118:  // v
          guard let y = number() else { return p }
          at.y = from.y + y
          p.addLine(to: at)
        case 99, 115:  // c, s
          var one = cubic.map { CGPoint(x: 2 * at.x - $0.x, y: 2 * at.y - $0.y) } ?? at
          if command | 32 == 99 {
            guard let x = number(), let y = number() else { return p }
            one = pt(x, y)
          }
          guard let x2 = number(), let y2 = number(), let x = number(), let y = number() else { return p }
          let two = pt(x2, y2)
          at = pt(x, y)
          p.addCurve(to: at, control1: one, control2: two)
          nextCubic = two
        case 113, 116:  // q, t
          var one = quad.map { CGPoint(x: 2 * at.x - $0.x, y: 2 * at.y - $0.y) } ?? at
          if command | 32 == 113 {
            guard let x = number(), let y = number() else { return p }
            one = pt(x, y)
          }
          guard let x = number(), let y = number() else { return p }
          at = pt(x, y)
          p.addQuadCurve(to: at, control: one)
          nextQuad = one
        case 97:  // a
          guard let rx = number(), let ry = number(), let turn = number(), let large = flag(), let sweep = flag(), let x = number(), let y = number()
          else { return p }
          let to = pt(x, y)
          Self.arc(&p, from: at, to: to, rx: abs(rx), ry: abs(ry), turn: turn * .pi / 180, large: large, sweep: sweep)
          at = to
        case 122:  // z
          p.closeSubpath()
          at = start
          command = 0
        default: return p
        }
        (cubic, quad) = (nextCubic, nextQuad)
      }
      return p
    }

    /// An arc by its ends (SVG's F.6.5), drawn as a turned circle's.
    static func arc(_ p: inout Path, from: CGPoint, to: CGPoint, rx: CGFloat, ry: CGFloat, turn: CGFloat, large: Bool, sweep: Bool) {
      if from == to { return }
      guard rx > 0, ry > 0 else { return p.addLine(to: to) }
      let (s, c) = (sin(turn), cos(turn))
      let (dx, dy) = ((from.x - to.x) / 2, (from.y - to.y) / 2)
      let (x, y) = (c * dx + s * dy, c * dy - s * dx)
      let grow = max(1, (x * x / (rx * rx) + y * y / (ry * ry)).squareRoot())
      let (rx, ry) = (rx * grow, ry * grow)
      let top = max(0, rx * rx * ry * ry - rx * rx * y * y - ry * ry * x * x)
      let k = (large == sweep ? -1 : 1) * (top / (rx * rx * y * y + ry * ry * x * x)).squareRoot()
      let (cx, cy) = (k * rx * y / ry, -k * ry * x / rx)
      let center = CGPoint(x: c * cx - s * cy + (from.x + to.x) / 2, y: s * cx + c * cy + (from.y + to.y) / 2)
      let a = atan2((y - cy) / ry, (x - cx) / rx)
      let b = atan2((-y - cy) / ry, (-x - cx) / rx)
      let m = CGAffineTransform(translationX: center.x, y: center.y).rotated(by: turn).scaledBy(x: rx, y: ry)
      p.addArc(center: .zero, radius: 1, startAngle: .radians(a), endAngle: .radians(b), clockwise: !sweep, transform: m)
    }
  }
}
