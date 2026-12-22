import SwiftUI

/// How full something is (desktop's meter.tsx): a line with its label, a track filled to the value of
/// its most, and the figure (with a prefix or suffix, else the share).
struct MeterView: View {
  let label: String
  let value: Double
  let most: Double
  let fig: Figures

  var body: some View {
    MeterLine(
      label: label, share: value / most, figure: fig.prefix.isEmpty && fig.suffix.isEmpty ? Figures.percent(value / most) : fig.figure(value))
  }
}

/// A meter's line, drawn: the fill is the first series' color (or its own, red when it's worth a
/// look), square where it starts and rounded at its end; the track the lightest step of its hue. In
/// `cells`, it's as many small blocks. With no label and no figure it's its track alone.
struct MeterLine: View {
  let label: String
  let share: Double
  let figure: String
  var unit = ""
  var cells = 0
  var alert = false
  var ink: Color?
  /// How far isn't known: a piece of it runs along the track.
  var waiting = false

  private static let track: CGFloat = 6

  var body: some View {
    if label.isEmpty && figure.isEmpty {
      bar.frame(height: Self.track).frame(maxWidth: .infinity)
    } else {
      HStack(spacing: 10) {
        if alert { Warn() }
        if !label.isEmpty {
          Text(label).font(SIS.text(SIS.Size.body)).foregroundStyle(SIS.ink).lineLimit(1)
            .containerRelativeFrame(.horizontal, alignment: .leading) { width, _ in width / 4 }
        }
        bar.frame(height: Self.track)
        if !figure.isEmpty {
          (Text(figure).font(SIS.text(12)) + Text(unit).font(SIS.text(SIS.Size.label))).foregroundStyle(SIS.ink3).lineLimit(1)
        }
      }
      .padding(.horizontal, SIS.inset)
      .frame(minHeight: SIS.row)
    }
  }

  private var bar: some View {
    let share = min(1, max(0, share.isFinite ? share : 0))
    let end = UnevenRoundedRectangle(bottomTrailingRadius: Self.track / 2, topTrailingRadius: Self.track / 2)
    let color = alert ? SIS.stopped : ink ?? SIS.series[0]
    let ground = alert || ink != nil ? color.opacity(0.2) : SIS.magnitude[0]
    return GeometryReader { geo in
      if waiting {
        end.fill(ground).overlay(alignment: .leading) { Running(color: color, width: geo.size.width) }.clipShape(end)
      } else if cells > 0 {
        let wide = max(1, (geo.size.width - 2 * CGFloat(cells - 1)) / CGFloat(cells))
        HStack(spacing: 2) {
          ForEach(0..<cells, id: \.self) { i in
            Rectangle().fill(Double(i) < (share * Double(cells)).rounded(.toNearestOrAwayFromZero) ? color : ground).frame(width: wide)
          }
        }
      } else {
        ZStack(alignment: .leading) {
          end.fill(ground)
          if share > 0 { end.fill(color).frame(width: geo.size.width * share) }
        }
      }
    }
  }

  /// A third of the track, along it and round again; still, with motion reduced.
  private struct Running: View {
    let color: Color
    let width: CGFloat
    @Environment(\.accessibilityReduceMotion) private var still

    var body: some View {
      TimelineView(.animation(paused: still)) { t in
        let at = still ? 0.33 : t.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6
        Rectangle().fill(color).frame(width: width / 3).offset(x: (width * 4 / 3) * at - width / 3)
      }
    }
  }
}
