import SwiftUI

/// One choice of a few, side by side (desktop's Segmented): equal widths and heights, a strip of
/// raised keys on one ledge, the chosen one down in it, its words in ink. Choosing moves nothing.
struct Segments: View {
  let titles: [String]
  @Binding var chosen: Int
  /// What goes before each one's words, and which take no press.
  var icons: [Int: AnyView] = [:]
  var off: Set<Int> = []
  /// Each is at least as wide as its words, whatever the others are.
  var whole = false

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: SIS.controlRadius, style: .continuous)
    let line = whole ? AnyLayout(FlowLayout(.flow(Jot.Flow(dir: .across)))) : AnyLayout(HStackLayout(spacing: 0))
    line {
      ForEach(Array(titles.enumerated()), id: \.offset) { index, title in
        if index > 0 { Rectangle().fill(SIS.Key.border).frame(width: SIS.line) }
        Button {
          chosen = index
        } label: {
          HStack(spacing: 6) {
            icons[index]
            if !title.isEmpty || icons[index] == nil {
              Text(title)
                .font(SIS.text(13, weight: .medium))
                .foregroundStyle(index == chosen ? SIS.ink : SIS.ink2)
                .lineLimit(1)
                .fixedSize(horizontal: whole, vertical: false)
            }
          }
            .padding(.horizontal, SIS.gap)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(index == chosen ? AnyShapeStyle(SIS.Key.pressed.shadow(.inner(color: SIS.Key.down, radius: 1.5, y: 1))) : AnyShapeStyle(Color.clear))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(off.contains(index))
        .opacity(off.contains(index) ? 0.4 : 1)
        .accessibilityAddTraits(index == chosen ? .isSelected : [])
        .layoutValue(key: JotBox.self, value: Self.share)
      }
    }
    .frame(height: SIS.key)
    .background(KeyFace())
    .clipShape(shape)
    .overlay(shape.strokeBorder(SIS.Key.border, lineWidth: SIS.line))
    .background(shape.fill(SIS.Key.edge).offset(y: 1.5))
    .accessibilityElement(children: .contain)
    .accessibilityAddTraits(.isTabBar)
  }

  /// A share of the line like the others'.
  private static let share: Jot.Style = {
    var style = Jot.Style()
    style.grow = 1
    return style
  }()
}
