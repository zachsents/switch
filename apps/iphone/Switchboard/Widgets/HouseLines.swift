import A2UICore
import A2UISwiftUI
import SwiftUI

// Switch's catalog's lines that act: Row, Pick, Check and Entry, as desktop's widgets/row.tsx,
// pick.tsx, check.tsx and entry.tsx draw them. What they call goes through the widget host's
// `call`, as desktop's go through call.ts.

extension Node {
  /// It is a part of this type, or holds one.
  func holds(_ part: String) -> Bool { type == part || allChildNodes.contains { $0.holds(part) } }
}

/// What a Row is in a column with a Feed (desktop's index.css, a column with the house catalog's
/// picture and its lines): its line laid on the picture as its name plate, then what it holds under
/// the picture.
enum PlateRole {
  case none
  /// Only its line: a black plate flush left near the picture's top, as a space's banner carries its name.
  case tab
  /// Only its children, under the picture.
  case under
}

extension EnvironmentValues {
  @Entry var plate: PlateRole = .none
}

/// A line with its live mark, name and what's under it, data at the end, a progress rule along the
/// bottom and a countdown to `endsAt`; its children below, one equal column each, tucked under it.
/// With a `url`, the whole line opens it in the browser. On a picture, its line is the picture's
/// plate (black, the name in condensed capitals) and its children go under the picture.
struct RowView: View {
  let node: Node
  @Environment(\.plate) private var plate
  @Environment(\.a2uiCatalogs) private var catalogs
  @Environment(\.a2uiDefaultCatalogID) private var catalog

  var body: some View {
    let children = plate == .tab ? [] : node.renderedChildren(for: "children", in: catalogs, defaultCatalogID: catalog)
    RowHeld(line: line, url: node.string(for: "url") ?? "", least: node.double(for: "min") ?? 0, empty: children.isEmpty) {
      ForEach(children, id: \.id) { ComponentNodeView(node: $0) }
    }
  }

  private var line: RowLine {
    RowLine(
      label: node.string(for: "label") ?? "", mark: Self.marks[node.string(for: "mark") ?? ""], detail: node.string(for: "detail") ?? "",
      note: node.string(for: "note") ?? "", alert: node.bool(for: "alert") == true,
      values: (node.jsonValue(for: "values")?.arrayValue ?? []).compactMap(\.stringValue),
      progress: node.jsonValue(for: "progress")?.doubleValue, ends: node.jsonValue(for: "endsAt")?.doubleValue)
  }

  private static let marks: [String: Jot.Mark] = ["running": .running, "needsYou": .needs, "stop": .stop, "warn": .warn]
}

/// A Row whole: its line, or what of it belongs where it is on a picture, and what it holds.
struct RowHeld<Kids: View>: View {
  let line: RowLine
  let url: String
  /// How wide each of what it holds is on a picture, at least.
  let least: CGFloat
  let empty: Bool
  @ViewBuilder let kids: Kids
  @Environment(\.plate) private var plate
  @Environment(\.openURL) private var openURL

  var body: some View {
    VStack(spacing: 0) {
      if plate == .under {
        EmptyView()
      } else if plate == .tab {
        RowPlate(line: line)
      } else if let url = URL(string: url), !url.absoluteString.isEmpty {
        Button { openURL(url) } label: { line.contentShape(.rect) }
          .buttonStyle(Lit())
          .accessibilityLabel(line.label)
      } else {
        line
      }
      if !empty, plate == .under {
        // Under a picture: its cells at their own width (at least `min`), packed from the left,
        // wrapping when a line is full.
        BandFlow(least: least) { kids }
      } else if !empty, plate == .none {
        // Side by side in equal columns, a rule between each.
        SwiftUI.Group(subviews: kids) { kids in
          HStack(spacing: 0) {
            ForEach(Array(kids.enumerated()), id: \.element.id) { i, kid in
              if i > 0 { Rectangle().fill(SIS.rule).frame(width: SIS.line) }
              kid.frame(maxWidth: .infinity)
            }
          }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.top, -4)
        .padding(.bottom, 6)
      }
    }
  }
}

/// A Row's own line.
struct RowLine: View {
  let label: String
  let mark: Jot.Mark?
  let detail: String
  let note: String
  let alert: Bool
  let values: [String]
  let progress: Double?
  /// When it ends, in ms.
  let ends: Double?

  var body: some View {
    TimelineView(.periodic(from: .now, by: ends == nil ? 3600 : 30)) { t in
      HStack(spacing: 8) {
        if let mark { HouseMark(mark: mark) }
        // What's under it gives way first, then the name; figures and the time stay whole.
        Text(label).font(SIS.text(15, weight: .medium)).foregroundStyle(SIS.ink).lineLimit(1).layoutPriority(1)
        // With no room for a few letters of it, none of it.
        ViewThatFits(in: .horizontal) {
          Noted(note: note) {
            Text(detail).font(SIS.text(SIS.Size.caption)).foregroundStyle(alert ? SIS.ink : SIS.ink2)
              .lineLimit(1)
          }
          .frame(idealWidth: 28, maxWidth: .infinity, alignment: .leading)
          Color.clear.frame(height: 1)
        }
        ForEach(values, id: \.self) { Text($0).font(SIS.text(12)).foregroundStyle(SIS.ink2).lineLimit(1).padding(.leading, 4).layoutPriority(2) }
        if let ends {
          let left = max(0, ends - t.date.timeIntervalSince1970 * 1000)
          Text(span(left)).font(SIS.text(12)).foregroundStyle(SIS.ink2).lineLimit(1).padding(.leading, 4).layoutPriority(2)
        }
      }
      .padding(.horizontal, SIS.inset)
      .frame(maxWidth: .infinity, minHeight: SIS.row)
      .overlay(alignment: .bottomLeading) {
        if let progress {
          GeometryReader { g in
            Rectangle().fill(SIS.ink).frame(width: g.size.width * min(100, max(0, progress)) / 100, height: 2)
              .frame(maxHeight: .infinity, alignment: .bottom)
          }
        }
      }
    }
  }
}

/// A Row's line as the picture's name plate (desktop's index.css, ui/space-banner.tsx): black, flush
/// left, rounded at the right, the name in the sign face and where it's at after it. A line with
/// nothing to say draws none.
struct RowPlate: View {
  let line: RowLine

  var body: some View {
    if !line.label.isEmpty || line.mark != nil || !line.detail.isEmpty || !line.values.isEmpty || line.ends != nil {
      TimelineView(.periodic(from: .now, by: line.ends == nil ? 3600 : 30)) { t in
        HStack(spacing: 8) {
          if let mark = line.mark { HouseMark(mark: mark) }
          Text(line.label.uppercased()).font(SIS.sign(17)).tracking(0.3).foregroundStyle(.white).lineLimit(1)
            .fixedSize()
          Noted(note: line.note) {
            Text(line.detail).font(SIS.text(SIS.Size.caption)).foregroundStyle(.white.opacity(0.8)).lineLimit(1)
          }
          ForEach(line.values, id: \.self) { Text($0).font(SIS.data()).foregroundStyle(.white).lineLimit(1) }
          if let ends = line.ends {
            Text(span(max(0, ends - t.date.timeIntervalSince1970 * 1000))).font(SIS.data()).foregroundStyle(.white).lineLimit(1)
          }
        }
        .padding(.leading, 14)
        .padding(.trailing, 10)
        .padding(.vertical, 6)
        .background(Color.black, in: UnevenRoundedRectangle(bottomTrailingRadius: 6, topTrailingRadius: 6))
      }
    }
  }
}

/// A detail said short with a `note` (a printer's trouble in a word or two): a tap shows the whole
/// of it (desktop shows it while the pointer is over it).
private struct Noted<Detail: View>: View {
  let note: String
  @ViewBuilder let detail: Detail
  @State private var noting = false

  var body: some View {
    if note.isEmpty {
      detail
    } else {
      Button { noting = true } label: { detail.contentShape(.rect) }
        .buttonStyle(.plain)
        .accessibilityHint(note)
        .popover(isPresented: $noting) { TipWords(words: note) }
    }
  }
}

/// One of the house's marks, by what it says.
struct HouseMark: View {
  let mark: Jot.Mark
  var size: CGFloat = SIS.mark

  var body: some View {
    switch mark {
    case .running: Runner(size: size)
    case .needs: Hand(size: size)
    case .stop: Stop(size: size)
    case .warn: Warn(size: size)
    case .done: Tick(size: size)
    case .spin:
      ProgressView().controlSize(.small).tint(SIS.ink3).scaleEffect(size / 20).frame(width: size, height: size).accessibilityLabel("Loading")
    case .paused:
      Image(systemName: "pause.fill").font(.system(size: size * 0.8)).foregroundStyle(SIS.ink3).frame(width: size, height: size)
        .accessibilityLabel("Paused")
    }
  }
}

/// A color as a dot, hairlined so black and white show on any ground, ringed when it's the one chosen;
/// a `square` one is its corners a little round. No color: an empty one.
struct Swatch: View {
  let color: String
  var size: CGFloat = 12
  /// The one chosen: ringed.
  var chosen = false
  var square = false

  static func dark(_ hex: UInt32) -> Bool {
    let r = Double(hex / 65536 % 256), g = Double(hex / 256 % 256), b = Double(hex % 256)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 40
  }

  var body: some View {
    let hex = UInt32(color, radix: 16)
    let shape = square ? AnyShape(RoundedRectangle(cornerRadius: min(4, size / 4), style: .continuous)) : AnyShape(Circle())
    shape
      .fill(hex.map { SIS.color(day: $0, night: $0) } ?? Color.clear)
      // A very dark one carries a soft highlight, so on a black band it reads as filled.
      .overlay {
        if let hex, Self.dark(hex) {
          shape.fill(RadialGradient(colors: [.white.opacity(0.55), .clear], center: UnitPoint(x: 0.35, y: 0.3), startRadius: 0, endRadius: size * 0.6))
        }
      }
      .frame(width: size, height: size)
      .overlay(shape.stroke(SIS.ink3, lineWidth: 1))
      .padding(chosen ? 2 : 0)
      .overlay { if chosen { shape.stroke(SIS.ink, lineWidth: 2) } }
  }
}

/// A cell that's a key: its swatch and label. It opens choices in groups (words, or colors as
/// swatches), and Set calls the extension's `action` with `args` and what was chosen.
struct PickView: View {
  let node: Node
  @Environment(\.widgetSurface) private var surface
  @State private var open = false
  @State private var pending = false
  @State private var error: String?

  var body: some View {
    let current = partJSON(node, "current").object
    let groups = partJSON(node, "groups").array.map { g in
      PickChoices(
        key: g["key"].str, choices: g["choices"].array.map { .init(value: $0.str, label: $0.str) }, swatches: g["swatches"].bool == true,
        custom: g["custom"].bool == true, now: current[g["key"].str]?.string?.uppercased() ?? "")
    }
    let call = PartCall(node, surface: surface)
    PickKey(
      label: node.string(for: "label") ?? "", swatch: node.string(for: "swatch") ?? "", title: node.string(for: "title") ?? "",
      strong: node.bool(for: "strong") == true, press: node.bool(for: "press") == true, groups: groups, pending: pending, error: error, open: $open
    ) { values in
      guard !pending else { return }
      pending = true
      error = nil
      Task {
        do {
          try await Phone.shared.widgets.set(surface, call.tool, call.with(values.mapValues { .string($0) }))
          pending = false
          open = false
        } catch {
          pending = false
          self.error = error.localizedDescription
        }
      }
    }
    .onChange(of: open) { _, now in if now, !pending { error = nil } }
  }
}

/// A group of a Pick's choices: one of them chosen, what it holds now first.
struct PickChoices {
  struct Choice: Hashable {
    let value: String
    let label: String
    /// Its color as RRGGBB; none, its value is one.
    var color: String?
    var off = false
  }

  let key: String
  /// Its words over it, when there are any.
  var label = ""
  let choices: [Choice]
  let swatches: Bool
  /// Any RRGGBB too, typed under the swatches.
  let custom: Bool
  let now: String

  /// A value it takes: one of its choices, or for a custom group any RRGGBB.
  func takes(_ value: String) -> Bool { has(value) || (custom && value.count == 6 && UInt32(value, radix: 16) != nil) }

  func has(_ value: String) -> Bool { choices.contains { $0.value == value } }

  /// What's chosen as it opens.
  var first: String {
    if let same = choices.first(where: { $0.value.caseInsensitiveCompare(now) == .orderedSame }) { return same.value }
    return takes(now) ? now : choices.first?.value ?? ""
  }
}

/// A Pick: its key, and the choices it opens.
struct PickKey: View {
  let label: String
  let swatch: String
  let title: String
  let strong: Bool
  let press: Bool
  let groups: [PickChoices]
  let pending: Bool
  let error: String?
  /// A key to press has its words in its middle and stands clear of its line's edges.
  var centered = false
  @Binding var open: Bool
  /// Set was pressed, with what's chosen in each group.
  let set: ([String: String]) -> Void
  /// Along a picture's foot (a band) its key is compact, so the band leaves the picture seen.
  @Environment(\.plate) private var plate

  var body: some View {
    // With no choices it's only its key: a tap opens nothing.
    if groups.isEmpty {
      key
    } else {
      Button { open = true } label: { key }
        .buttonStyle(Lit())
        .accessibilityLabel("\(title) \(label)")
        .popover(isPresented: $open) {
          ChoicesView(groups: groups, pending: pending, error: error, set: set).float()
        }
    }
  }

  private var key: some View {
    let compact = plate == .under
    let clear: CGFloat = compact ? (press ? 4 : 0) : centered && press ? 4 : 0
    return HStack(spacing: 6) {
      if centered && press { Spacer(minLength: 0) }
      if !swatch.isEmpty { Swatch(color: swatch) }
      if !title.isEmpty {
        Text(title).font(SIS.text(12, weight: .semibold)).foregroundStyle(SIS.ink3).lineLimit(1).fixedSize()
      }
      Text(label)
        .font(SIS.text(12, weight: strong ? .semibold : .regular))
        .foregroundStyle(strong || press ? SIS.ink : SIS.ink2)
        .lineLimit(1)
      Spacer(minLength: 0)
    }
    .padding(.horizontal, compact ? 6 : SIS.inset)
    .frame(maxWidth: .infinity, minHeight: compact ? (press ? 24 : 32) : SIS.row - 2 * clear)
    // An action is a key to press, outlined; a reading is bare.
    .background {
      if press {
        RoundedRectangle(cornerRadius: 5).fill(open ? SIS.selected : Color.clear)
        RoundedRectangle(cornerRadius: 5).strokeBorder(SIS.ink3, lineWidth: SIS.line)
      } else if open {
        SIS.selected
      }
    }
    .padding(.vertical, clear)
    .contentShape(.rect)
  }
}

/// A Pick's choices: a row of keys per group, one chosen in each, and Set, which calls the
/// extension; it closes when the extension takes it.
private struct ChoicesView: View {
  let groups: [PickChoices]
  let pending: Bool
  let error: String?
  let set: ([String: String]) -> Void
  @State private var values: [String: String]

  init(groups: [PickChoices], pending: Bool, error: String?, set: @escaping ([String: String]) -> Void) {
    self.groups = groups
    self.pending = pending
    self.error = error
    self.set = set
    _values = State(initialValue: Dictionary(groups.map { ($0.key, $0.first) }, uniquingKeysWith: { a, _ in a }))
  }

  var body: some View {
    VStack(spacing: 0) {
      ForEach(groups, id: \.key) { g in
        let columns = g.swatches ? 8 : max(1, min(g.choices.count, g.choices.count > 5 ? 4 : 5))
        if !g.label.isEmpty {
          Text(g.label).font(SIS.text(SIS.Size.label)).foregroundStyle(SIS.ink3).lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 2)
        }
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 0), count: columns), spacing: 0) {
          ForEach(g.choices, id: \.self) { c in
            Button { values[g.key] = c.value } label: {
              SwiftUI.Group {
                if g.swatches { Swatch(color: c.color ?? c.value, size: 16, chosen: values[g.key] == c.value) } else { Text(c.label).font(SIS.text(12)).foregroundStyle(SIS.ink).lineLimit(1) }
              }
              .frame(maxWidth: .infinity, minHeight: g.swatches ? 34 : SIS.row)
              .background(!g.swatches && values[g.key] == c.value ? SIS.selected : Color.clear)
              .overlay { if !g.swatches && values[g.key] == c.value { Rectangle().strokeBorder(SIS.ink, lineWidth: 2) } }
              .contentShape(.rect)
            }
            .buttonStyle(Lit())
            .disabled(c.off)
            .opacity(c.off ? 0.4 : 1)
            .accessibilityLabel(g.swatches && c.label == c.value ? "#\(c.value)" : c.label)
            .accessibilityAddTraits(values[g.key] == c.value ? .isSelected : [])
          }
        }
        .overlay(alignment: .bottom) { Rule() }
      }
      HStack(spacing: 8) {
        if let error {
          Stop(size: 12)
          Text(error).font(SIS.text(12)).foregroundStyle(SIS.ink).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
        } else if let g = groups.first(where: \.custom) {
          // Any other color, typed beside Set.
          if g.takes(values[g.key] ?? ""), !g.has(values[g.key] ?? "") { Swatch(color: values[g.key] ?? "") }
          TextField(
            "Hex",
            text: Binding(
              get: { g.has(values[g.key] ?? "") ? "" : values[g.key] ?? "" },
              set: { values[g.key] = $0.replacing("#", with: "").trimmingCharacters(in: .whitespaces).uppercased() }
            )
          )
          .font(SIS.data())
          .textInputAutocapitalization(.characters)
          .autocorrectionDisabled()
        } else {
          Spacer(minLength: 0)
        }
        Button {
          set(values)
        } label: {
          HStack(spacing: 6) {
            if pending { ProgressView().controlSize(.small).tint(.white) }
            Text("Set")
          }
        }
        .buttonStyle(KeyStyle(go: true))
        // Pending, Set stays at full strength (its spinner says so); another press is ignored.
        .disabled(!groups.allSatisfy { $0.takes(values[$0.key] ?? "") })
      }
      .padding(.horizontal, 12)
      .frame(minHeight: SIS.row)
    }
    .frame(width: 280)
  }
}

/// A line that ticks off: its ring, its name and its data. The ring calls the extension's `action`
/// with `args`; a done one's ring is filled and its name dimmed. A hairline under each.
struct CheckView: View {
  let node: Node
  @Environment(\.widgetSurface) private var surface
  @State private var pending = false
  @State private var error: String?

  var body: some View {
    TickLine(
      label: node.string(for: "label") ?? "", detail: error ?? node.string(for: "detail") ?? "", done: node.bool(for: "done") == true,
      pending: pending, tick: tick)
  }

  private func tick() {
    let call = PartCall(node, surface: surface)
    pending = true
    error = nil
    Task {
      do {
        try await Phone.shared.widgets.set(surface, call.tool, call.with([:]))
      } catch {
        self.error = error.localizedDescription
      }
      pending = false
    }
  }
}

/// A line that ticks off, drawn.
struct TickLine: View {
  let label: String
  let detail: String
  let done: Bool
  let pending: Bool
  let tick: () -> Void

  var body: some View {
    HStack(spacing: 10) {
      Button {
        tick()
      } label: {
        Circle()
          .fill(done ? SIS.ink3 : Color.clear)
          .strokeBorder(done ? SIS.ink3 : SIS.ink2, lineWidth: 1.5)
          .frame(width: 16, height: 16)
          .frame(width: SIS.row, height: SIS.row)
          .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .disabled(pending)
      .opacity(pending ? 0.4 : 1)
      .padding(.horizontal, -(SIS.row - 16) / 2)
      .accessibilityLabel(done ? "Not done" : "Done")
      Text(label).font(SIS.text(15)).foregroundStyle(done ? SIS.ink3 : SIS.ink).lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
      if !detail.isEmpty { Figure(detail) }
    }
    .padding(.horizontal, SIS.inset)
    .frame(minHeight: SIS.row)
    .overlay(alignment: .bottom) { Hairline() }
  }
}

/// A line to write in: no border, its placeholder a word or two. Return calls the extension's
/// `action` with `args` and what was written under `field`, and clears it once the extension takes
/// it.
struct EntryView: View {
  let node: Node
  @Environment(\.widgetSurface) private var surface
  @State private var text = ""
  @State private var pending = false
  @State private var error: String?

  var body: some View {
    EntryLine(placeholder: node.string(for: "placeholder") ?? "", text: $text, pending: pending, error: error, add: add)
  }

  private func add() {
    let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !words.isEmpty, let field = node.string(for: "field") else { return }
    let call = PartCall(node, surface: surface)
    pending = true
    error = nil
    Task {
      do {
        try await Phone.shared.widgets.set(surface, call.tool, call.with([field: .string(words)]))
        text = ""
      } catch {
        self.error = error.localizedDescription
      }
      pending = false
    }
  }
}

/// A line to write in, drawn.
struct EntryLine: View {
  let placeholder: String
  @Binding var text: String
  let pending: Bool
  let error: String?
  let add: () -> Void

  var body: some View {
    HStack(spacing: 10) {
      TextField(placeholder, text: $text, prompt: Text(placeholder).foregroundStyle(SIS.ink3))
        .font(SIS.text(15))
        .foregroundStyle(SIS.ink)
        .tint(SIS.ink)
        .submitLabel(.done)
        .disabled(pending)
        .onSubmit(add)
        .accessibilityLabel(placeholder)
      if let error { Text(error).font(SIS.text(12)).foregroundStyle(SIS.stopped).lineLimit(1) }
    }
    .padding(.horizontal, SIS.inset)
    .frame(minHeight: SIS.row)
  }
}

/// What's playing (desktop's widgets/playing.tsx): its art at the leading edge, its title and who by,
/// keys back, play or pause, and next, each calling its extension's tool, and a rule along the foot
/// that runs while it plays. Paused, one quiet line: its title and the play key.
struct PlayingView: View {
  let node: Node
  @Environment(\.widgetSurface) private var surface
  @State private var pending = false
  @State private var error: String?

  private func along(_ now: Date, playing: Bool) -> Double? {
    guard let at = node.double(for: "at"), let length = node.double(for: "length"), length > 0 else { return nil }
    let ran = playing ? max(0, now.timeIntervalSince1970 * 1000 - (node.double(for: "asOf") ?? now.timeIntervalSince1970 * 1000)) : 0
    return min(1, max(0, (at + ran) / length))
  }

  private func key(_ tool: String, _ label: String, _ symbol: String) -> some View {
    Button {
      press(tool)
    } label: {
      Image(systemName: symbol).font(.system(size: 15)).foregroundStyle(SIS.ink2).frame(width: SIS.row, height: SIS.row).contentShape(.rect)
    }
    .buttonStyle(.plain)
    .disabled(pending)
    .opacity(pending ? 0.4 : 1)
    .accessibilityLabel(label)
  }

  var body: some View {
    let playing = node.bool(for: "playing") == true
    let title = node.string(for: "title") ?? ""
    if !playing {
      HStack(spacing: 8) {
        Text(title).font(SIS.text(15)).foregroundStyle(SIS.ink2).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
        key(node.string(for: "toggle") ?? "", "Play", "play.fill")
      }
      .padding(.leading, SIS.inset)
      .frame(minHeight: SIS.row)
    } else {
      TimelineView(.periodic(from: .now, by: 1)) { t in
        HStack(spacing: 0) {
          if let art = URL(string: node.string(for: "art") ?? ""), art.scheme != nil {
            AsyncImage(url: art) { $0.resizable().scaledToFill() } placeholder: { Color.clear }
              .frame(width: 56, height: 56).clipped()
          }
          VStack(alignment: .leading, spacing: 4) {
            Text(title).font(SIS.text(15)).fontWeight(.medium).foregroundStyle(SIS.ink).lineLimit(1)
            let by = error ?? node.string(for: "by") ?? ""
            if !by.isEmpty { Text(by).font(SIS.text(13)).foregroundStyle(error == nil ? SIS.ink2 : SIS.ink).lineLimit(1) }
          }
          .padding(.horizontal, SIS.inset)
          .frame(maxWidth: .infinity, alignment: .leading)
          key(node.string(for: "back") ?? "", "Back", "backward.end.fill")
          key(node.string(for: "toggle") ?? "", "Pause", "pause.fill")
          key(node.string(for: "next") ?? "", "Next", "forward.end.fill")
        }
        .frame(height: 56)
        .overlay(alignment: .bottomLeading) {
          if let done = along(t.date, playing: true) {
            GeometryReader { g in SIS.ink.frame(width: g.size.width * done, height: 2).frame(maxHeight: .infinity, alignment: .bottom) }
          }
        }
      }
    }
  }

  private func press(_ tool: String) {
    pending = true
    error = nil
    Task {
      do {
        try await Phone.shared.widgets.set(surface, tool, .object([:]))
      } catch {
        self.error = error.localizedDescription
      }
      pending = false
    }
  }
}

/// A band's cells along a line at their own width (never under `least`, never over the line),
/// packed from the left `gap` apart, wrapping onto the next when the line is full (desktop's band,
/// a page's `.s-cells`).
struct BandFlow: Layout {
  var least: CGFloat
  var gap: CGFloat = 4
  var inset: CGFloat = 4

  private func widths(_ subviews: Subviews, _ width: CGFloat) -> [CGFloat] {
    subviews.map { min(width, max(least, $0.sizeThatFits(.unspecified).width)) }
  }

  private func lines(_ widths: [CGFloat], _ width: CGFloat) -> [[Int]] {
    var lines: [[Int]] = [[]]
    var x: CGFloat = 0
    for (i, w) in widths.enumerated() {
      if x > 0 && x + w > width {
        lines.append([])
        x = 0
      }
      lines[lines.count - 1].append(i)
      x += w + gap
    }
    return lines
  }

  private func height(_ line: [Int], _ subviews: Subviews, _ widths: [CGFloat]) -> CGFloat {
    line.map { subviews[$0].sizeThatFits(ProposedViewSize(width: widths[$0], height: nil)).height }.max() ?? 0
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let width = proposal.width ?? subviews.map { max(least, $0.sizeThatFits(.unspecified).width) + gap }.reduce(2 * inset, +)
    let room = max(0, width - 2 * inset)
    let w = widths(subviews, room)
    return CGSize(width: width, height: lines(w, room).map { height($0, subviews, w) }.reduce(0, +))
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let room = max(0, bounds.width - 2 * inset)
    let w = widths(subviews, room)
    var y = bounds.minY
    for line in lines(w, room) {
      let tall = height(line, subviews, w)
      var x = bounds.minX + inset
      for i in line {
        subviews[i].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: w[i], height: tall))
        x += w[i] + gap
      }
      y += tall
    }
  }
}
