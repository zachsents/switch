import SwiftUI

// The controls a finger moves, drawn as things (the desktop's `kit::key_face`, `go_key`,
// `machined_line` and `drum`): keys raised on a ledge that go down when held, the green key's cap in
// its well, a machined slide on a slot under a ruler, a drum counter. Words and lists stay flat.

nonisolated extension SIS.Key {
  /// The go key's well, its cap's lit top edge, the ledge under the cap and the side below that.
  static let goWell = SIS.color(day: 0x214837, night: 0x1E4632)
  /// The face's light under the go key's well: faint at night, so it never reads as a glow.
  static let goLip = SIS.color(day: 0xFFFFFF, night: 0xFFFFFF, alpha: (1, 0.1))
  static let goLight = SIS.color(day: 0xB3FFE0, night: 0x8FE6C2, alpha: (0.85, 0.6))
  static let goShade = SIS.color(day: 0x003823, night: 0x002818)
  static let goLedge = SIS.color(day: 0x007446, night: 0x006A40)
  static let goSide = SIS.color(day: 0x004D34, night: 0x003A27)
  /// The light along the foot of a well, where the face meets it.
  static let lip = SIS.color(day: 0xFFFFFF, night: 0xFFFFFF, alpha: (1, 0.3))
  /// A key latched down (a chosen chip): deeper than a held key, so the choice reads at a glance.
  static let latched = SIS.color(day: 0xD4D4D4, night: 0x0E0E0E)
  /// The rim round a dark slot at night, so it holds its shape on the dark face.
  static let rim = SIS.color(day: 0xFFFFFF, night: 0xFFFFFF, alpha: (0, 0.16))
  /// The shade along the top of whatever is down (a held key, a ticked box, a well).
  static let down = SIS.color(day: 0x000000, night: 0x000000, alpha: (0.28, 0.7))
}

/// A key's face: raised on its ledge, lit along its top; held (or latched on), down a point, shaded
/// along its top, its ledge gone. `go`: the green cap in its well, which goes down into it.
struct KeyFace: View {
  var go = false
  var pressed = false
  var latched = false

  var body: some View {
    if go {
      GoFace(pressed: pressed)
    } else {
      let shape = RoundedRectangle(cornerRadius: SIS.controlRadius, style: .continuous)
      Group {
        if pressed {
          shape.fill((latched ? SIS.Key.latched : SIS.Key.pressed).shadow(.inner(color: SIS.Key.down, radius: 1.5, y: 1)))
        } else {
          shape.fill(
            LinearGradient(colors: [SIS.Key.top, SIS.Key.bottom], startPoint: .top, endPoint: .bottom)
              .shadow(.inner(color: SIS.Key.light, radius: 0, y: 1))
          )
        }
      }
      .overlay(shape.strokeBorder(SIS.Key.border, lineWidth: SIS.line))
      .background(shape.fill(SIS.Key.edge).offset(y: pressed ? 0 : 1.5))
      .offset(y: pressed ? SIS.sink : 0)
    }
  }
}

/// The green key (the prototype's send key): a cap on its green ledge, standing in a dark well.
struct GoFace: View {
  let pressed: Bool

  var body: some View {
    let well = RoundedRectangle(cornerRadius: SIS.controlRadius + 1, style: .continuous)
    let cap = RoundedRectangle(cornerRadius: SIS.controlRadius, style: .continuous)
    ZStack {
      well.fill(SIS.Key.goWell.shadow(.inner(color: .black.opacity(0.9), radius: 2, y: 1)))
      Group {
        if pressed {
          cap.fill(SIS.Key.goBottom.shadow(.inner(color: Color(red: 0, green: 0.1, blue: 0.07).opacity(0.75), radius: 2.5, y: 1.5)))
            .overlay { cap.stroke(SIS.Key.goLight.opacity(0.6), lineWidth: 1).mask(alignment: .bottom) { Rectangle().frame(height: 1.5) } }
        } else {
          cap.fill(
            LinearGradient(colors: [SIS.Key.goTop, SIS.Key.goBottom], startPoint: .top, endPoint: .bottom)
              .shadow(.inner(color: SIS.Key.goLight, radius: 0, y: 1))
              .shadow(.inner(color: SIS.Key.goShade.opacity(0.6), radius: 1, x: -1, y: -1))
          )
          .background(cap.fill(SIS.Key.goSide).offset(y: 2.5))
          .background(cap.fill(SIS.Key.goLedge).offset(y: 1))
          .shadow(color: .black.opacity(0.25), radius: 1.5, y: 2.5)
        }
      }
      .padding(EdgeInsets(top: pressed ? 4 : 1, leading: 1.5, bottom: pressed ? 1 : 4, trailing: 1.5))
    }
    .background(well.fill(SIS.Key.goLip).offset(y: 1))
  }
}

extension View {
  /// The system's control under a drawing of ours: too faint to see, and still there for a finger
  /// and VoiceOver.
  func unpainted() -> some View { opacity(0.02) }
}

/// A slider's slot and ruler, and its machined slide where the value is (paint only: a system
/// slider under it keeps the touch, its sizing and VoiceOver's actions).
struct MachinedTrack: View {
  /// Where the slide is, from 0 to 1.
  let fraction: CGFloat
  /// Where the slide's middle stops short of each end, as the control under it stops.
  var inset: CGFloat = 15
  let pressed: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  static let slide = CGSize(width: 26, height: 22)

  var body: some View {
    GeometryReader { g in
      let width = g.size.width
      let edge = min(inset, width / 2)
      let x = edge + (width - 2 * edge) * min(max(fraction, 0), 1)
      let mid = g.size.height / 2
      let slot = Capsule()
      let tick = SIS.color(day: 0x5A5F63, night: 0xA0A4A8).opacity(0.63)
      ZStack(alignment: .topLeading) {
        ForEach(0...20, id: \.self) { i in
          let long = i % 5 == 0
          Rectangle()
            .fill(tick)
            .frame(width: 1, height: long ? 5 : 2.5)
            .offset(x: edge - 0.5 + (width - 2 * edge) * CGFloat(i) / 20, y: mid - 5.5 - (long ? 5 : 2.5))
        }
        slot.fill(SIS.Key.lip).frame(width: width, height: 6).offset(y: mid - 3 + 1)
        slot.fill(Color(red: 0.098, green: 0.11, blue: 0.118).shadow(.inner(color: .black, radius: 1.5, y: 1.5)))
          .overlay(slot.strokeBorder(SIS.Key.rim, lineWidth: 1))
          .frame(width: width, height: 6).offset(y: mid - 3)
        Image("SliderThumb").renderingMode(.original)
          .resizable()
          .frame(width: Self.slide.width, height: Self.slide.height)
          .shadow(color: pressed ? Color(white: 0.2) : Color(red: 0.33, green: 0.35, blue: 0.36), radius: 0, y: 1)
          .shadow(color: pressed ? .clear : Color(red: 0.14, green: 0.14, blue: 0.15), radius: 0, y: 2)
          .shadow(color: .black.opacity(pressed ? 0.5 : 0.4), radius: pressed ? 1.5 : 2, x: 0.5, y: pressed ? 1.5 : 3)
          .offset(x: x - Self.slide.width / 2, y: mid - Self.slide.height / 2 + (pressed ? 1 : 0))
          .animation(reduceMotion ? nil : .easeOut(duration: 0.08), value: pressed)
      }
      .frame(width: width, height: g.size.height, alignment: .topLeading)
    }
    .allowsHitTesting(false)
    .accessibilityHidden(true)
  }
}

/// A figure on a drum counter: its digits each on a dark wheel, as many as `widest` has (leading
/// noughts), what's before it ("$") and its unit after it in print. Words with no number have no drum.
struct Drum: View {
  let shown: String
  let widest: String

  /// A figure in its parts: what's said before its number, the number, and what's after it. Words with
  /// no number are all before it.
  static func dialed(_ shown: String) -> (lead: String, number: String, unit: String) {
    func numeric(_ ch: Character) -> Bool { ch.isASCII && ch.isNumber || ".,-\u{2212}".contains(ch) }
    guard let digit = shown.firstIndex(where: { $0.isASCII && $0.isNumber }) else { return (shown, "", "") }
    let lead = String(shown[..<digit].reversed().drop(while: numeric).reversed())
    let rest = shown.dropFirst(lead.count)
    let number = rest.prefix(while: numeric)
    return (lead, String(number), String(rest.dropFirst(number.count)))
  }

  var body: some View {
    let (before, number, after) = Self.dialed(shown)
    let lead = before.trimmingCharacters(in: .whitespaces)
    let unit = after.trimmingCharacters(in: .whitespaces)
    let pad = number.isEmpty || number.contains(where: { ",-\u{2212}".contains($0) }) ? 0 : max(0, Self.dialed(widest).number.count - number.count)
    let wheels = Array(String(repeating: "0", count: pad) + number)
    HStack(spacing: 5) {
      if !lead.isEmpty { print(lead) }
      if !wheels.isEmpty {
        HStack(spacing: 1) {
          ForEach(Array(wheels.enumerated()), id: \.offset) { _, ch in wheel(ch) }
        }
        .padding(1)
        .background(Color(red: 0.03, green: 0.035, blue: 0.04))
        .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(Color(red: 0.094, green: 0.098, blue: 0.106), lineWidth: 1.5))
        .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(SIS.Key.rim, lineWidth: 1))
        .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(SIS.Key.lip).offset(y: 1))
      }
      if !unit.isEmpty { print(unit) }
    }
    .accessibilityHidden(true)
  }

  private func print(_ words: String) -> some View { Text(words).font(SIS.text(SIS.Size.caption, weight: .bold)).foregroundStyle(SIS.ink2) }

  private func wheel(_ ch: Character) -> some View {
    let narrow = !(ch.isASCII && ch.isNumber)
    return Text(String(ch))
      .font(.system(size: 16 * SIS.scale, weight: .semibold).monospacedDigit())
      .foregroundStyle(.white)
      .shadow(color: .black, radius: 0, y: 1)
      .frame(width: narrow ? 6 : 14, height: 22)
      .background(
        LinearGradient(
          stops: [
            .init(color: Color(red: 0.04, green: 0.047, blue: 0.055), location: 0),
            .init(color: Color(red: 0.22, green: 0.235, blue: 0.24), location: 0.35),
            .init(color: Color(red: 0.16, green: 0.176, blue: 0.188), location: 0.49),
            .init(color: Color(red: 0.067, green: 0.067, blue: 0.067), location: 0.5),
            .init(color: Color(red: 0.145, green: 0.153, blue: 0.165), location: 0.54),
            .init(color: Color(red: 0.043, green: 0.05, blue: 0.06), location: 1),
          ], startPoint: .top, endPoint: .bottom)
      )
  }
}

/// A round box to choose, a small raised key; chosen, down and solid ink with a dot.
struct RadioMark: View {
  let on: Bool

  var body: some View {
    Group {
      if on {
        InkSeat(shape: Circle())
          .overlay(Circle().fill(SIS.paper).frame(width: SIS.checkbox * 0.36, height: SIS.checkbox * 0.36))
      } else {
        Circle()
          .fill(LinearGradient(colors: [SIS.Box.top, SIS.Box.bottom], startPoint: .top, endPoint: .bottom).shadow(.inner(color: SIS.Key.light, radius: 0, y: 1)))
          .overlay(Circle().strokeBorder(SIS.Box.border, lineWidth: SIS.line))
          .background(Circle().fill(SIS.Key.edge.opacity(0.5)).offset(y: SIS.line))
      }
    }
    .frame(width: SIS.checkbox, height: SIS.checkbox)
  }
}

/// What's on in a box (a tick's box, a chosen round): ink down in its seat, shaded from its top,
/// the face's light along its foot.
struct InkSeat<S: Shape>: View {
  let shape: S

  var body: some View {
    shape
      .fill(
        LinearGradient(colors: [SIS.ink.opacity(0.72), SIS.ink], startPoint: .top, endPoint: UnitPoint(x: 0.5, y: 0.7))
          .shadow(.inner(color: .black.opacity(0.5), radius: 1, y: 1))
      )
      .background(shape.fill(SIS.Key.light).offset(y: 1))
  }
}
