import SwiftUI

// How a view of the engine's is painted: its ground, its lines, its corners.

/// The engine's colors ("#rrggbb", "#rrggbbaa") as the screen's, each made once.
@MainActor enum JotInk {
  private static var made: [String: Color] = [:]

  static func color(_ hex: String) -> Color {
    if let color = made[hex] { return color }
    let (r, g, b, a) = Self.parts(hex)
    let color = Color(.sRGB, red: r, green: g, blue: b, opacity: a)
    if made.count > 500 { made.removeAll() }
    made[hex] = color
    return color
  }

  static func color(_ hex: String?) -> Color? { hex.map { color($0) } }

  nonisolated static func parts(_ hex: String) -> (Double, Double, Double, Double) {
    let digits = hex.hasPrefix("#") ? hex.dropFirst() : Substring(hex)
    guard digits.count == 6 || digits.count == 8, let n = UInt64(digits, radix: 16) else { return (0, 0, 0, 0) }
    let v = digits.count == 6 ? n << 8 | 0xFF : n
    return (Double(v >> 24 & 0xFF) / 255, Double(v >> 16 & 0xFF) / 255, Double(v >> 8 & 0xFF) / 255, Double(v & 0xFF) / 255)
  }
}

extension EnvironmentValues {
  /// The ink of words that have none of their own: the nearest `fg` above them.
  @Entry var jotInk: Color?
}

extension Jot.Weight {
  /// The house's line of this weight.
  @MainActor var line: (color: Color, width: CGFloat) {
    switch self {
    case .hair: (SIS.hair, SIS.hairWidth)
    case .section: (SIS.rule, SIS.line)
    case .strong: (SIS.heavy, SIS.heavyWidth)
    }
  }
}

/// A view's ground under it, its lines just inside its edges, its corners and what's cut at them.
struct JotPainted: ViewModifier {
  let style: Jot.Style
  let paint: Jot.Paint
  /// Lit under a finger: the selection's wash.
  var lit = false

  func body(content: Content) -> some View {
    let shape = RoundedRectangle(cornerRadius: style.radius * SIS.scale, style: .continuous)
    let cut = style.clip
    content
      .modifier(Inked(ink: paint.fg))
      .background { if lit { shape.fill(SIS.selected.opacity(paint.bg == nil ? 1 : 0.5)) } }
      .background { if let bg = paint.bg { shape.fill(JotInk.color(bg)) } }
      .modifier(Cut(shape: shape, on: cut))
      .overlay { if paint.lines.contains(where: { $0 != nil }) { JotLines(lines: paint.lines, shape: shape).allowsHitTesting(false) } }
      .opacity(paint.opacity ?? 1)
  }

  private struct Inked: ViewModifier {
    let ink: String?
    @Environment(\.jotInk) private var above
    func body(content: Content) -> some View { content.environment(\.jotInk, JotInk.color(ink) ?? above) }
  }

  private struct Cut: ViewModifier {
    let shape: RoundedRectangle
    let on: Bool
    func body(content: Content) -> some View { if on { content.clipShape(shape) } else { content } }
  }
}

/// The lines along a view's edges: one round it all when they're the same, else each its own.
private struct JotLines: View {
  let lines: [Jot.Edge?]
  let shape: RoundedRectangle

  var body: some View {
    if let first = lines[0], lines.allSatisfy({ $0 == first }) {
      shape.strokeBorder(Self.color(first), lineWidth: first.weight.line.width)
    } else {
      ZStack {
        ForEach(0..<4, id: \.self) { side in
          if let edge = lines[side] {
            let across = side % 2 == 0
            Rectangle().fill(Self.color(edge))
              .frame(width: across ? nil : edge.weight.line.width, height: across ? edge.weight.line.width : nil)
              .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: [.top, .trailing, .bottom, .leading][side])
          }
        }
      }
      .clipShape(shape)
    }
  }

  private static func color(_ edge: Jot.Edge) -> Color { JotInk.color(edge.ink) ?? edge.weight.line.color }
}
