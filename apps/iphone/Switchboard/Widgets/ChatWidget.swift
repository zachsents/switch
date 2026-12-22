import SwiftUI

/// A widget shown in a chat or on an ask, an app's or one the agent made: the whole width, a rule
/// above and below (desktop's widgets/chat-widget.tsx).
struct ChatWidget: View {
  let phone: Phone
  let shown: Shown
  /// Its chat line's; none on an ask, where it's the surface a Widget part draws it with, live
  /// wherever it shows.
  var seq: Int?

  var body: some View {
    if let widget {
      VStack(spacing: 0) {
        Rule()
        JotSurface(widget: widget)
        Rule()
      }
      .padding(.horizontal, seq == nil ? 0 : -SIS.inset)
    }
  }

  private var widget: DrawnWidget? {
    let host = phone.widgets
    if let seq { return host.surface(shown, seq: seq) }
    return host.surface(app: shown.app, name: shown.name, input: shown.input ?? .object([:]))
  }
}
