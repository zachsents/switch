import SwiftUI

// Switch's layout parts (desktop's widgets/house/layout.rs, gallery.rs): Grid lays its children in
// up to `columns` equal columns, as many as fit at `min` points each, row after row, a rule between
// cells; Gallery lays them one after another, a strip or a slider (Attached.swift's Gallery);
// Widget draws another widget in its place, live.

/// The grid's own layout: its subviews are its `count` cells, then a rule for each cell's right,
/// then one for each cell's top. Every cell in a row is that row's tallest cell's height.
struct GridFlow: Layout {
  let most: Int
  let least: CGFloat
  let count: Int
  let line: CGFloat
  /// Between cells, both ways.
  var gap: CGFloat = 0

  private func columns(_ width: CGFloat) -> Int {
    max(1, min(most, max(count, 1), Int((width + gap) / max(1, least + gap))))
  }

  /// How many cells row `r` holds: `columns`, fewer in a short last row.
  private func cells(in r: Int, columns: Int) -> Int {
    min(columns, count - r * columns)
  }

  /// Each row's height, its cells sharing `width`.
  private func heights(_ cells: Subviews, columns: Int, width: CGFloat) -> [CGFloat] {
    stride(from: 0, to: cells.count, by: columns).map { start in
      let row = cells.dropFirst(start).prefix(columns)
      let w = (width - gap * CGFloat(row.count - 1)) / CGFloat(row.count)
      return row.map { $0.sizeThatFits(ProposedViewSize(width: w, height: nil)).height }.max() ?? 0
    }
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let width = proposal.width ?? least * CGFloat(min(most, max(count, 1))) + gap * CGFloat(min(most, max(count, 1)) - 1)
    let k = columns(width)
    let rows = heights(subviews.prefix(count), columns: k, width: width)
    return CGSize(width: width, height: rows.reduce(gap * CGFloat(max(0, rows.count - 1)), +))
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let k = columns(bounds.width)
    let rows = heights(subviews.prefix(count), columns: k, width: bounds.width)
    var y = bounds.minY
    for (r, h) in rows.enumerated() {
      let n = cells(in: r, columns: k)
      let w = (bounds.width - gap * CGFloat(n - 1)) / CGFloat(n)
      for c in 0..<n {
        let i = r * k + c
        guard i < count else { break }
        let x = bounds.minX + CGFloat(c) * (w + gap)
        subviews[i].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: w, height: h))
        guard line > 0 else { continue }
        let right = subviews[count + i]
        if c < n - 1 {
          right.place(at: CGPoint(x: x + w - line, y: y), proposal: ProposedViewSize(width: line, height: h))
        } else {
          right.place(at: bounds.origin, proposal: .zero)
        }
        let top = subviews[2 * count + i]
        if r > 0 {
          top.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: w, height: line))
        } else {
          top.place(at: bounds.origin, proposal: .zero)
        }
      }
      y += h + gap
    }
  }
}

/// A widget in another.
struct NestedWidget: View {
  let app: String
  let name: String
  let input: JSON
  var spot = Jot.Spot.chat

  var body: some View {
    let host = Phone.shared.widgets
    if !app.isEmpty, !name.isEmpty, let widget = host.surface(app: app, name: name, input: input.object.isEmpty ? .object([:]) : input) {
      JotSurface(widget: widget, spot: spot)
    }
  }
}
