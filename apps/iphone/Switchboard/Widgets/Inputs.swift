import SwiftUI

// What the inputs are drawn with: a key that's a picture, a slider's track, a day's line, a check's square.

/// A key that's a picture: the picture as it is, dimmed while held.
struct PictureKey: ButtonStyle {
  @Environment(\.isEnabled) private var enabled

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .contentShape(.rect)
      .opacity(!enabled ? 0.4 : configuration.isPressed ? 0.85 : 1)
  }
}

/// A slider's track and its slide, the value on a drum counter beside it.
struct SliderTrack: View {
  @Binding var value: Double
  let low: Double
  let high: Double
  let step: Double?
  /// The value in words, and the longest it gets; none, no drum.
  let shown: String
  let widest: String
  /// Told once it's let go.
  var settled: () -> Void = {}
  @State private var adjusting = false

  var body: some View {
    HStack(spacing: 10) {
      // The system slider keeps its touch, sizing and VoiceOver's actions; only its paint is ours.
      Group {
        if let step {
          Slider(value: $value, in: low...high, step: step, onEditingChanged: moving)
        } else {
          Slider(value: $value, in: low...high, onEditingChanged: moving)
        }
      }
      .unpainted()
      .overlay { MachinedTrack(fraction: CGFloat((value - low) / (high - low)), pressed: adjusting) }
      .accessibilityValue(shown)
      if !shown.isEmpty { Drum(shown: shown, widest: widest) }
    }
  }

  private func moving(_ now: Bool) {
    adjusting = now
    if !now { settled() }
  }
}

/// The system's picker of a day, a time or both, in ink.
struct DateLine: View {
  @Binding var selection: Date
  let parts: DatePickerComponents
  let low: Date?
  let high: Date?

  var body: some View {
    Group {
      switch (low, high) {
      case (let low?, let high?) where low <= high: DatePicker("", selection: $selection, in: low...high, displayedComponents: parts)
      case (let low?, _): DatePicker("", selection: $selection, in: low..., displayedComponents: parts)
      case (_, let high?): DatePicker("", selection: $selection, in: ...high, displayedComponents: parts)
      default: DatePicker("", selection: $selection, displayedComponents: parts)
      }
    }
    .labelsHidden()
    .tint(SIS.ink)
  }
}

/// A DateTimeInput's value: ISO 8601 text (`2026-11-13`, `09:50`, `2026-11-13T09:50:00Z`), read in
/// its own zone and written back in the shape it came in; a new date and time goes as UTC.
enum Stamp {
  struct Read {
    let date: Date
    let format: String
    let zone: String
  }

  private static let formats = [
    "yyyy-MM-dd'T'HH:mm:ss.SSS", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd", "HH:mm:ss", "HH:mm",
  ]

  static func read(_ text: String) -> Read? {
    var body = text.trimmingCharacters(in: .whitespaces)
    var zone = ""
    if body.contains("T") || body.contains("t") {
      body = body.replacingOccurrences(of: "t", with: "T")
      if body.hasSuffix("Z") || body.hasSuffix("z") {
        zone = "Z"
        body.removeLast()
      } else if let offset = body.firstMatch(of: /[+-]\d{2}(?::?\d{2})?$/), body[..<offset.range.lowerBound].contains("T") {
        zone = String(offset.output)
        body.removeSubrange(offset.range)
      }
    }
    guard let timeZone = timeZone(zone) else { return nil }
    for format in formats {
      let formatter = formatter(format, timeZone)
      // Whole and exact: a formatter rolls `24:00` and `02-30` over, which writing it back catches.
      if let date = formatter.date(from: body), formatter.string(from: date) == body {
        return Read(date: date, format: format, zone: zone)
      }
    }
    return nil
  }

  static func write(_ date: Date, date withDate: Bool, time withTime: Bool, like previous: String?) -> String {
    let before = previous.flatMap(read)
    switch (withDate, withTime) {
    case (true, true):
      let kept = before.flatMap { $0.format.contains("T") ? $0 : nil }
      let format = kept?.format ?? "yyyy-MM-dd'T'HH:mm:ss"
      let zone = kept?.zone ?? "Z"
      return formatter(format, timeZone(zone) ?? .gmt).string(from: date) + zone
    case (false, true):
      let seconds = before.map { $0.format.contains("ss") } ?? true
      return formatter(seconds ? "HH:mm:ss" : "HH:mm", .current).string(from: date)
    default:
      return formatter("yyyy-MM-dd", .current).string(from: date)
    }
  }

  /// A picked time with the seconds the one before it had (none, on the minute).
  static func keeping(_ picked: Date, secondsOf before: Date?) -> Date {
    let minute = (picked.timeIntervalSince1970 / 60).rounded(.down) * 60
    let past = before.map { $0.timeIntervalSince1970 - ($0.timeIntervalSince1970 / 60).rounded(.down) * 60 } ?? 0
    return Date(timeIntervalSince1970: minute + past)
  }

  /// Local time for none, UTC for `Z`, else the offset (`+02:00`, `+0200`, `+02`).
  private static func timeZone(_ zone: String) -> TimeZone? {
    if zone.isEmpty { return .current }
    if zone == "Z" { return .gmt }
    let digits = zone.dropFirst().replacingOccurrences(of: ":", with: "")
    let rest = digits.dropFirst(2)
    guard let hours = Int(digits.prefix(2)), let minutes = rest.isEmpty ? 0 : Int(rest), hours <= 18, minutes < 60 else { return nil }
    let seconds = (hours * 60 + minutes) * 60
    return TimeZone(secondsFromGMT: zone.hasPrefix("-") ? -seconds : seconds)
  }

  private static func formatter(_ format: String, _ zone: TimeZone) -> DateFormatter {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.timeZone = zone
    formatter.dateFormat = format
    return formatter
  }
}

/// A checkbox's box: a small raised key on its ledge when empty; ticked, down and solid ink with a
/// tick.
struct CheckSquare: View {
  let on: Bool
  var error = false
  /// Some of what it stands for is on: a bar in it, not a tick.
  var mixed = false

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: SIS.boxRadius, style: .continuous)
    Group {
      if mixed {
        InkSeat(shape: shape).overlay(Capsule().fill(SIS.paper).frame(width: SIS.checkbox * 0.5, height: SIS.glyph))
      } else if on {
        InkSeat(shape: shape)
          .overlay(CheckTick().stroke(SIS.paper, style: StrokeStyle(lineWidth: SIS.glyph * SIS.checkbox / 16, lineCap: .round, lineJoin: .round)))
      } else {
        shape.fill(LinearGradient(colors: [SIS.Box.top, SIS.Box.bottom], startPoint: .top, endPoint: .bottom).shadow(.inner(color: SIS.Key.light, radius: 0, y: 1)))
          .overlay(shape.strokeBorder(error ? SIS.stopped : SIS.Box.border, lineWidth: SIS.line))
          .background(shape.fill(SIS.Key.edge.opacity(0.5)).offset(y: SIS.line))
      }
    }
    .frame(width: SIS.checkbox, height: SIS.checkbox)
  }
}

/// A box's tick, on the marks' 16-unit grid.
nonisolated private struct CheckTick: Shape {
  func path(in rect: CGRect) -> Path {
    let k = min(rect.width, rect.height) / 16
    return Path { p in
      p.move(to: CGPoint(x: rect.minX + 4.7 * k, y: rect.minY + 8.1 * k))
      p.addLine(to: CGPoint(x: rect.minX + 6.9 * k, y: rect.minY + 10.3 * k))
      p.addLine(to: CGPoint(x: rect.minX + 11.3 * k, y: rect.minY + 5.9 * k))
    }
  }
}

extension View {
  /// The box a person types in: flat, inside its hairline border (no shade).
  func field(error: Bool = false, least: CGFloat = SIS.fieldHeight) -> some View {
    let shape = RoundedRectangle(cornerRadius: SIS.fieldRadius, style: .continuous)
    return padding(.horizontal, SIS.cellInset + 2)
      .frame(minHeight: least)
      .background(shape.fill(SIS.Field.fill))
      .overlay(shape.strokeBorder(error ? SIS.stopped : SIS.Field.border, lineWidth: SIS.line))
  }
}
