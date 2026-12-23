import SwiftUI

/// A space's widgets, down the board: each fills its cell, rules between.
struct WidgetsView: View {
  let phone: Phone
  let placed: [Placement]
  var first = false

  var body: some View {
    let host = phone.widgets
    let shown = placed.compactMap { w in host.surface(w).map { (w, $0) } }
    if !shown.isEmpty {
      VStack(spacing: 0) {
        if !first { Rectangle().fill(SIS.heavy).frame(height: SIS.heavyWidth) }
        ForEach(Array(shown.enumerated()), id: \.element.0.key) { i, item in
          DrawnCell(widget: item.1, ruled: i > 0)
            .modifier(Seen(phone: phone, surface: "widget", item: item.0.key))
        }
      }
    }
  }
}

/// A widget in the column: it says itself when there's nothing in it to show.
private struct DrawnCell: View {
  let widget: DrawnWidget
  let ruled: Bool

  var body: some View {
    VStack(spacing: 0) {
      if ruled && !widget.empty { Rule() }
      JotSurface(widget: widget, spot: .column)
    }
  }
}
