import SwiftUI

/// A key: raised, green, bare words or nothing of its own, its kids its words and glyphs. Its call
/// out, a spinner is where its glyph was.
struct JotKey: View {
  let node: JotNode
  let key: Jot.Key
  let down: Bool
  let pad: [CGFloat]
  @Environment(\.isEnabled) private var enabled

  private var height: CGFloat {
    switch key.size {
    case .small: SIS.keySmall
    case .regular: SIS.key
    case .large: SIS.keyLarge
    }
  }

  var body: some View {
    let glyph = node.kids.first { if case .icon = $0.own.part { true } else { false } }
    switch key.look {
    case .key, .go, .danger:
      let ink = key.look == .go ? Color.white : key.look == .danger ? SIS.stopped : SIS.ink
      FlowLayout(.leaf(.init())) {
        KeyBody(go: key.look == .go, down: down, latched: key.latched, height: height) { words(glyph, busy: key.busy, tint: ink) }
          .environment(\.jotInk, ink)
          .environment(\.jotKeyed, key.look == .go ? 600 : 500)
      }
    case .flat:
      // A key that's words alone is today's quiet key; one that's a glyph, a playing line's.
      let worded = node.kids.contains { if case .text = $0.own.part { true } else { false } }
      FlowLayout(.leaf(.init()), pad: pad) {
        words(glyph, busy: key.busy, tint: SIS.ink2)
          .underline(worded)
          // A glyph alone is as wide to press as a finger needs, its padding counted.
          .frame(minWidth: worded || key.size == .small ? height : max(height, SIS.row - (pad[1] + pad[3]) * SIS.scale), minHeight: height)
          .background { if key.latched { RoundedRectangle(cornerRadius: SIS.controlRadius, style: .continuous).fill(SIS.selected) } }
          .opacity(!enabled && !key.busy ? 0.4 : down ? 0.6 : 1)
          .environment(\.jotInk, worded ? SIS.ink : SIS.ink2)
          .environment(\.jotKeyed, 500)
      }
    case .bare:
      FlowLayout(.flow(Jot.Flow(dir: .across, gap: 6, align: .center)), pad: pad) {
        if key.busy, glyph == nil { spinner(SIS.ink3) }
        ForEach(node.kids) { kid in
          if key.busy, kid === glyph { spinner(SIS.ink3) } else { JotView(node: kid) }
        }
      }
      .background { if down || key.latched { RoundedRectangle(cornerRadius: node.own.style.radius * SIS.scale, style: .continuous).fill(SIS.selected) } }
      .opacity(!enabled && !key.busy ? 0.4 : 1)
    }
  }

  private func words(_ glyph: JotNode?, busy: Bool, tint: Color) -> some View {
    FlowLayout(.flow(Jot.Flow(dir: .across, gap: 6, align: .center, justify: .center))) {
      if busy, glyph == nil { spinner(tint) }
      ForEach(node.kids) { kid in
        if busy, kid === glyph { spinner(tint) } else { JotView(node: kid) }
      }
    }
  }

  private func spinner(_ tint: Color) -> some View {
    ProgressView().controlSize(.small).tint(tint).frame(width: 16, height: 16).accessibilityLabel("Loading")
  }
}

/// A switch, a box, a slider, choices, a field, a day or a wheel, in the app's own kit, telling the
/// widget each new value.
struct JotControl: View {
  let node: JotNode
  let own: Jot.Own
  @Environment(\.jot) private var widget

  private func change(_ value: JSON) { widget?.send(node.id, .change(value)) }
  private func commit(_ value: JSON) { widget?.send(node.id, .commit(value)) }

  var body: some View {
    let pad = own.style.pad
    switch own.part {
    case .toggle(let on):
      FlowLayout(.leaf(.init()), pad: pad) {
        Toggle("", isOn: Binding(get: { on }, set: { change(.bool($0)) })).labelsHidden().tint(SIS.Key.goTop).fixedSize()
          .when(!own.said.label.isEmpty) { $0.accessibilityLabel(own.said.label) }
      }
    case .check(let check):
      FlowLayout(.leaf(.init()), pad: pad) {
        Button { change(.bool(check.mixed || !check.value)) } label: {
          Group {
            if check.round { RadioMark(on: check.value) } else { CheckSquare(on: check.value, mixed: check.mixed) }
          }
          .contentShape(Reach())
        }
        .buttonStyle(.plain)
        .accessibilityRepresentation { Toggle(own.said.label, isOn: Binding(get: { check.value }, set: { change(.bool($0)) })) }
      }
    // A slider and a strip of tabs keep their own room from the widget's edges, as the desktop's do.
    case .slider(let slider):
      leaf(roomed(pad, SIS.gap), least: 120) { JotSlider(slider: slider, label: own.said.label, change: change, commit: commit) }
    case .segmented(let few): leaf(few.strip ? roomed(pad, HouseBasic.keyRoom) : pad, least: 60) { JotSegments(few: few, change: change) }
    case .select(let select): leaf(pad, least: 60) { JotSelect(select: select, label: own.said.label, change: change) }
    case .field(let field): leaf(pad, least: 60) { JotField(node: node, field: field, fault: own.style.paint.lines.contains { $0?.ink != nil }) }
    case .when(let when): FlowLayout(.leaf(.init()), pad: pad) { JotWhen(when: when, change: change) }
    case .wheel(let wheel):
      leaf(pad, least: 60) {
        Picker("", selection: Binding(get: { wheel.value }, set: { change(.string($0)) })) {
          ForEach(wheel.options, id: \.value) { Text($0.label).font(SIS.text(18)).foregroundStyle(SIS.ink).tag($0.value) }
        }
        .pickerStyle(.wheel)
        .labelsHidden()
        .frame(minWidth: 60, idealWidth: 100, maxWidth: .infinity)
        .frame(height: 132)
        .clipped()
        .when(!own.said.label.isEmpty) { $0.accessibilityLabel(own.said.label) }
      }
    default: EmptyView()
    }
  }

  private func roomed(_ pad: [CGFloat], _ over: CGFloat) -> [CGFloat] { pad == [0, 0, 0, 0] ? [over, SIS.inset, over, SIS.inset] : pad }

  private func leaf(_ pad: [CGFloat], least: CGFloat? = nil, @ViewBuilder _ drawing: () -> some View) -> some View {
    FlowLayout(.leaf(.init(least: least)), pad: pad) { drawing() }
  }
}

/// A value on the machined track, its label over it, its figure on the drum and its ticks under it.
private struct JotSlider: View {
  let slider: Jot.Slider
  let label: String
  let change: (JSON) -> Void
  let commit: (JSON) -> Void

  var body: some View {
    let high = max(slider.min + 0.001, slider.max)
    VStack(alignment: .leading, spacing: SIS.gap / 2 + 1) {
      if !slider.label.isEmpty {
        Text(slider.label).font(SIS.text(SIS.Size.label)).foregroundStyle(SIS.ink3).lineLimit(1).accessibilityHidden(true)
      }
      VStack(spacing: 0) {
        SliderTrack(
          value: Binding(get: { min(high, max(slider.min, slider.value)) }, set: { change(.number($0)) }), low: slider.min, high: high,
          step: slider.step.flatMap { $0 > 0 ? $0 : nil }, shown: slider.figure, widest: widest
        ) { commit(.number(slider.value)) }
        .accessibilityLabel(label.isEmpty ? slider.label : label)
        if !slider.ticks.isEmpty { ticks(high) }
      }
    }
  }

  /// Its figure at its most: as many digits as the drum keeps room for.
  private var widest: String {
    let (lead, number, unit) = Drum.dialed(slider.figure)
    guard !number.isEmpty else { return slider.figure }
    let places = number.firstIndex(of: ".").map { number.distance(from: $0, to: number.endIndex) - 1 } ?? 0
    return lead + String(format: "%.\(places)f", slider.max) + unit
  }

  /// Words under the track, each at its value, where the slide's middle would be.
  private func ticks(_ high: Double) -> some View {
    HStack(spacing: 10) {
      GeometryReader { g in
        ForEach(Array(slider.ticks.enumerated()), id: \.offset) { _, tick in
          let at = 15 + (g.size.width - 30) * CGFloat((tick.at - slider.min) / (high - slider.min))
          Text(tick.words).font(SIS.text(SIS.Size.label)).foregroundStyle(SIS.ink3).fixedSize()
            .position(x: at, y: g.size.height / 2)
        }
      }
      .frame(height: 14 * SIS.scale)
      // As wide as the track is: the drum's room kept.
      if !slider.figure.isEmpty { Drum(shown: slider.figure, widest: widest).frame(height: 1).hidden() }
    }
    .accessibilityHidden(true)
  }
}

/// One of a few, side by side.
private struct JotSegments: View {
  let few: Jot.Segmented
  let change: (JSON) -> Void

  var body: some View {
    let options = few.options
    let chosen = options.firstIndex { $0.value == few.value } ?? -1
    var icons: [Int: AnyView] = [:]
    for (i, o) in options.enumerated() {
      if let swatch = o.swatch {
        icons[i] = AnyView(Swatch(color: String(swatch.dropFirst().prefix(6))).accessibilityLabel(o.label))
      } else if let icon = o.icon {
        icons[i] = AnyView(JotIcon(glyph: icon, size: 14).environment(\.jotInk, i == chosen ? SIS.ink : SIS.ink2))
      }
    }
    let segments = Segments(
      titles: options.map { $0.swatch == nil ? $0.label : "" },
      chosen: Binding(get: { chosen }, set: { if options.indices.contains($0), $0 != chosen { change(.string(options[$0].value)) } }), icons: icons,
      off: Set(options.indices.filter { options[$0].off }), whole: true)
    // More than fit scroll sideways, never cut.
    return ViewThatFits(in: .horizontal) {
      segments
      ScrollView(.horizontal, showsIndicators: false) { segments.padding(.bottom, 2) }
    }
  }
}

/// One of a list, or several: its words and a ⌃⌄. The system's menu opens from it, or, with a search
/// or more than a menu holds, a list in a sheet.
private struct JotSelect: View {
  let select: Jot.Select
  let label: String
  let change: (JSON) -> Void
  @State private var finding = false

  private var chosen: [Jot.Opt] { select.options.filter { select.value.contains($0.value) } }

  var body: some View {
    Group {
      if select.find || select.options.count > 30 {
        Button { finding = true } label: { key }.buttonStyle(PictureKey())
      } else {
        Menu {
          ForEach(groups, id: \.name) { group in Section(group.name) { ForEach(group.options, id: \.value) { item($0) } } }
        } label: {
          key
        }
        .menuActionDismissBehavior(select.many ? .disabled : .automatic)
        .menuOrder(.fixed)
        .buttonStyle(.plain)
      }
    }
    .accessibilityLabel(label.isEmpty ? select.placeholder : label)
    .accessibilityValue(chosen.map(\.label).joined(separator: ", "))
    .sheet(isPresented: $finding) { SelectList(select: select, groups: groups, pick: pick) }
  }

  private var key: some View {
    KeyBody(down: finding) {
      HStack(spacing: 6) {
        if chosen.count == 1, let swatch = chosen[0].swatch { Swatch(color: String(swatch.dropFirst().prefix(6))) }
        if chosen.count == 1, let icon = chosen[0].icon { JotIcon(glyph: icon, size: 14) }
        Text(chosen.isEmpty ? (select.placeholder.isEmpty ? " " : select.placeholder) : chosen.map(\.label).joined(separator: ", "))
          .foregroundStyle(chosen.isEmpty ? SIS.ink3 : SIS.ink).lineLimit(1)
        Spacer(minLength: 4)
        Image(systemName: "chevron.up.chevron.down").font(.system(size: 10 * SIS.scale, weight: .semibold)).foregroundStyle(SIS.ink3)
      }
    }
    .contentShape(Reach())
  }

  struct Named {
    let name: String
    let options: [Jot.Opt]
  }

  /// The options under their groups, in the order they come.
  private var groups: [Named] {
    var all: [Named] = []
    for option in select.options {
      if let i = all.firstIndex(where: { $0.name == option.group }) {
        all[i] = Named(name: option.group, options: all[i].options + [option])
      } else {
        all.append(Named(name: option.group, options: [option]))
      }
    }
    return all
  }

  private func item(_ option: Jot.Opt) -> some View {
    Toggle(isOn: Binding(get: { select.value.contains(option.value) }, set: { _ in pick(option.value) })) {
      Text(option.label)
      if !option.sub.isEmpty { Text(option.sub) }
      if let icon = option.icon.flatMap({ JotIcon.symbol($0.name, solid: false) }) { Image(systemName: icon) }
      if let swatch = option.swatch { Image(uiImage: SwatchImage.dot(swatch)) }
    }
    .disabled(option.off)
  }

  private func pick(_ value: String) {
    guard select.many else { return change(.string(value)) }
    // In the options' order, however they're pressed.
    let now = select.value.contains(value) ? select.value.filter { $0 != value } : select.value + [value]
    change(.array(select.options.filter { now.contains($0.value) }.map { .string($0.value) }))
  }
}

/// A color as a picture, for the system's menus.
enum SwatchImage {
  static func dot(_ hex: String) -> UIImage {
    let (r, g, b, a) = JotInk.parts(hex)
    return UIGraphicsImageRenderer(size: CGSize(width: 16, height: 16)).image { c in
      let box = CGRect(x: 1, y: 1, width: 14, height: 14)
      UIColor(red: r, green: g, blue: b, alpha: a).setFill()
      c.cgContext.fillEllipse(in: box)
      UIColor.gray.setStroke()
      c.cgContext.strokeEllipse(in: box)
    }
    .withRenderingMode(.alwaysOriginal)
  }
}

/// A select's options in a sheet, a search over them.
private struct SelectList: View {
  let select: Jot.Select
  let groups: [JotSelect.Named]
  let pick: (String) -> Void
  @State private var words = ""
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(spacing: 0) {
      TextField("Search", text: $words, prompt: Text("Search").foregroundStyle(SIS.ink3))
        .font(SIS.text(SIS.Size.control + 1)).foregroundStyle(SIS.ink).tint(SIS.ink).autocorrectionDisabled().field()
        .padding(SIS.inset)
      Rule()
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0) {
          ForEach(groups, id: \.name) { group in
            let options = group.options.filter { words.isEmpty || "\($0.label) \($0.sub)".localizedCaseInsensitiveContains(words) }
            if !options.isEmpty {
              if !group.name.isEmpty {
                Text(group.name).font(SIS.text(SIS.Size.label, weight: .semibold)).foregroundStyle(SIS.ink3)
                  .padding(.horizontal, SIS.inset).padding(.top, 12).padding(.bottom, 4).accessibilityAddTraits(.isHeader)
              }
              ForEach(options, id: \.value) { line($0) }
            }
          }
        }
      }
      .scrollDismissesKeyboard(.interactively)
    }
    .background(SIS.paper)
    .presentationDetents([.medium, .large])
    .presentationCornerRadius(SIS.radius)
  }

  private func line(_ option: Jot.Opt) -> some View {
    let on = select.value.contains(option.value)
    return RowButton {
      pick(option.value)
      if !select.many { dismiss() }
    } content: {
      if select.many { CheckSquare(on: on) }
      if let swatch = option.swatch { Swatch(color: String(swatch.dropFirst().prefix(6))) }
      if let icon = option.icon { JotIcon(glyph: icon, size: 16) }
      Text(option.label).lineLimit(1)
      if !option.sub.isEmpty { Figure(option.sub) }
      Spacer(minLength: 0)
      if on, !select.many { Tick() }
    }
    .disabled(option.off)
    .opacity(option.off ? 0.4 : 1)
    .accessibilityAddTraits(on ? .isSelected : [])
  }
}

/// A field to type in: its words are the person's while they type, the widget's otherwise.
private struct JotField: View {
  let node: JotNode
  let field: Jot.Field
  let fault: Bool
  @Environment(\.jot) private var widget
  @State private var text: String
  @FocusState private var here: Bool
  @State private var caret: TextSelection?
  @State private var told: Int?

  init(node: JotNode, field: Jot.Field, fault: Bool) {
    (self.node, self.field, self.fault) = (node, field, fault)
    _text = State(initialValue: field.value)
  }

  private var many: Bool { field.long || field.lines.count > 1 && field.lines[1] != 1 }

  var body: some View {
    // Always one, if of nothing: without it the system shows the label in its place, said twice.
    let prompt = Text(field.placeholder).foregroundStyle(SIS.ink3)
    let label = node.own.said.label.isEmpty ? field.placeholder : node.own.said.label
    Group {
      if field.fixed {
        Text(field.kind == .secret ? String(repeating: "•", count: field.value.count) : field.value).textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: field.align == .center ? .center : field.align == .end ? .trailing : .leading)
          .padding(.vertical, field.bare ? 0 : SIS.cellInset)
      } else if field.kind == .secret {
        SecureField(label, text: $text, prompt: prompt)
      } else if many {
        let least = max(1, field.lines.first ?? 1)
        let most = field.lines.count > 1 ? field.lines[1] : 1
        line(label, prompt, axis: .vertical)
          .when(most > 0) { $0.lineLimit(least...max(least, most)) }
          .when(most == 0) { $0.lineLimit(least...) }
          .padding(.vertical, field.bare ? 0 : SIS.cellInset)
      } else {
        line(label, prompt, axis: .horizontal)
      }
    }
    .focused($here)
    .font(field.mono ? SIS.data(SIS.Size.control) : SIS.text(SIS.Size.control + 1))
    .foregroundStyle(SIS.ink)
    .tint(SIS.ink)
    .multilineTextAlignment(field.align == .center ? .center : field.align == .end ? .trailing : .leading)
    .modifier(Typed(field: field))
    .submitLabel(field.kind == .search ? .search : many ? .return : .done)
    // A count between its keys on a line is as tall as they are.
    // Asked how wide it likes to be, one with a box says a box's width, not its words'.
    .when(!field.bare) { $0.frame(minWidth: 0, idealWidth: 137 * SIS.scale, maxWidth: .infinity, alignment: .leading).field(error: fault, least: field.kind == .number && node.own.style.keep ? SIS.key : SIS.fieldHeight) }
    .when(field.bare) { $0.frame(minHeight: SIS.row) }
    .accessibilityLabel(label)
    .accessibilityIdentifier("jot-\(node.id)")
    .contentShape(.rect)
    .when(!field.fixed) { $0.onTapGesture { here = true } }
    .onSubmit(commit)
    .onKeyPress(.return, phases: .down) { press in
      guard field.long, !press.modifiers.isDisjoint(with: [.command, .control]) else { return .ignored }
      commit()
      return .handled
    }
    .onChange(of: text) { was, now in typed(was, now) }
    .onChange(of: field.seq) {
      put(field.value)
      guard field.tells else { return }
      let all = field.value.unicodeScalars
      told = min(field.caret ?? all.count, all.count)
      // Once the words are in: a place in them past the ones before is no place.
      Task { caret = TextSelection(insertionPoint: text.unicodeScalars.index(text.startIndex, offsetBy: min(told ?? 0, text.unicodeScalars.count))) }
    }
    .onChange(of: caret) { tell() }
    .onChange(of: field.value) { if !here { put(field.value) } }
    .onChange(of: here) { _, now in
      if now { widget?.focused.insert(node.id) } else { widget?.focused.remove(node.id) }
      if now { widget?.typing = node.id } else if widget?.typing == node.id { widget?.typing = nil }
      widget?.send(node.id, .focus(now))
      if !now { put(field.value) }
    }
    .onChange(of: node.asked, initial: true) { _, asked in
      if asked?.what == .focus, widget?.take(asked) == true { here = true }
    }
    .onAppear { if field.first { here = true } }
  }

  /// Its words from elsewhere than its keys. A caret kept from the old ones may lie past the end of
  /// these, which the system's field can't take.
  private func put(_ words: String) {
    guard text != words else { return }
    caret = nil
    text = words
  }

  private func typed(_ was: String, _ now: String) {
    var now = now
    // A field that grows but isn't long: Enter sends it.
    if many, !field.long, now.contains("\n"), !was.contains("\n") {
      put(now.replacing("\n", with: ""))
      return commit()
    }
    if let most = field.most, now.count > most {
      now = String(now.prefix(most))
      put(now)
    }
    guard now != field.value else { return }
    tell()
    widget?.send(node.id, .change(.string(now)))
  }

  /// Its words on the system's field; one that tells its caret holds it too.
  @ViewBuilder private func line(_ label: String, _ prompt: Text?, axis: Axis) -> some View {
    if field.tells {
      TextField(label, text: $text, selection: $caret, prompt: prompt, axis: axis)
    } else {
      TextField(label, text: $text, prompt: prompt, axis: axis)
    }
  }

  /// Says where the caret is, when it's somewhere else than it last said.
  private func tell() {
    guard field.tells, let caret else { return }
    let end: String.Index
    switch caret.indices {
    case .selection(let range): end = range.upperBound
    case .multiSelection(let ranges): end = ranges.ranges.last?.upperBound ?? text.endIndex
    @unknown default: return
    }
    // The field may tell it before its words, or after they've gone: then it's no place in these.
    guard let end = String.Index(end, within: text) else { return }
    let at = text.unicodeScalars.distance(from: text.startIndex, to: end)
    guard at != told else { return }
    told = at
    widget?.send(node.id, .caret(at))
  }

  private func commit() { widget?.send(node.id, .commit(.string(text.replacing("\n", with: field.long ? "\n" : "")))) }

  /// The keyboard for its kind, and what the system may fill in.
  private struct Typed: ViewModifier {
    let field: Jot.Field

    func body(content: Content) -> some View {
      let plain = field.kind != .words || field.mono || !field.fills.isEmpty
      content
        .keyboardType(keyboard)
        .textContentType(fills)
        .textInputAutocapitalization(plain ? .never : .sentences)
        .autocorrectionDisabled(plain)
    }

    private var keyboard: UIKeyboardType {
      switch field.kind {
      case .email: .emailAddress
      case .url: .URL
      case .tel: .phonePad
      case .search: .webSearch
      case .number: .numbersAndPunctuation
      case .words, .secret: field.fills == "one-time-code" ? .numberPad : .default
      }
    }

    private var fills: UITextContentType? {
      switch field.fills {
      case "email": .emailAddress
      case "url": .URL
      case "tel": .telephoneNumber
      case "username": .username
      case "current-password", "password": .password
      case "new-password": .newPassword
      case "one-time-code": .oneTimeCode
      case "name": .name
      case "given-name": .givenName
      case "family-name": .familyName
      case "organization": .organizationName
      case "street-address": .fullStreetAddress
      case "address-line1": .streetAddressLine1
      case "address-line2": .streetAddressLine2
      case "address-level2": .addressCity
      case "address-level1": .addressState
      case "postal-code": .postalCode
      case "country", "country-name": .countryName
      case "cc-number": .creditCardNumber
      case "bday": .birthdate
      default: nil
      }
    }
  }
}

/// A day, a time or both on the system's picker, told as ISO text.
private struct JotWhen: View {
  let when: Jot.When
  let change: (JSON) -> Void
  /// What's open in the popover, and the moment it was opened: the popover's own, so it never draws
  /// what was open before.
  @State private var turning: Turning?

  private struct Turning: Identifiable {
    let parts: DatePickerComponents
    let from: Date
    var id: UInt { parts.rawValue }
  }

  private var parts: DatePickerComponents { when.date && when.time ? [.date, .hourAndMinute] : when.time ? .hourAndMinute : .date }

  var body: some View {
    // Keys in our own words, the system's calendar or wheels in a popover: its own compact picker has no
    // seconds, always says some day, and hidden under other words it takes no touch.
    HStack(spacing: 6) {
      if when.value.isEmpty {
        // Never a day nobody chose.
        let words = when.placeholder.isEmpty ? blank : when.placeholder
        Button { turn(parts) } label: {
          Text(words).font(SIS.text(SIS.Size.control)).foregroundStyle(SIS.ink3).fixedSize().frame(minHeight: SIS.key).contentShape(.rect)
        }
        .accessibilityLabel(words)
        .accessibilityValue("Not set")
      } else {
        let chosen = Stamp.read(when.value)?.date ?? Date()
        if when.date { key("Date", day.string(from: chosen), .date) }
        if when.time { key("Time", clock.string(from: chosen), .hourAndMinute) }
      }
    }
    .buttonStyle(.plain)
    .popover(item: $turning) { picker($0).environment(\.locale, locale).float() }
  }

  private func turn(_ parts: DatePickerComponents) { turning = Turning(parts: parts, from: Stamp.read(when.value)?.date ?? Date()) }

  /// The system's picker, at the moment it's turned to and never back at the widget's own, which follows
  /// a while after: a wheel would be pulled back under the finger.
  private struct Turned: View {
    @State var at: Date
    let parts: DatePickerComponents
    let low: Date?
    let high: Date?
    let unset: Bool
    let change: (Date) -> Void
    let done: () -> Void

    var body: some View {
      VStack(alignment: .trailing, spacing: 8) {
        let line = DateLine(
          selection: Binding(
            get: { at },
            set: {
              at = $0
              change($0)
            }), parts: parts, low: low, high: high)
        if parts == .hourAndMinute {
          line.datePickerStyle(.wheel).fixedSize()
        } else {
          line.datePickerStyle(.graphical).frame(width: 320)
        }
        // The one it opens on is chosen here: a tap on what's already picked says nothing.
        if unset {
          Button("Set") {
            change(at)
            done()
          }
          .buttonStyle(KeyStyle(go: true))
        }
      }
      .padding(12)
    }
  }

  private func key(_ name: String, _ words: String, _ parts: DatePickerComponents) -> some View {
    Button { turn(parts) } label: {
      Text(words).font(.body).monospacedDigit().foregroundStyle(SIS.ink).fixedSize()
        .padding(.horizontal, 11).padding(.vertical, 6)
        .background(Color(uiColor: .tertiarySystemFill), in: .capsule)
        .contentShape(.rect)
    }
    .accessibilityLabel(name)
    .accessibilityValue(words)
  }

  private func picker(_ turning: Turning) -> some View {
    Turned(
      at: turning.from, parts: turning.parts, low: Stamp.read(when.min)?.date, high: Stamp.read(when.max)?.date, unset: when.value.isEmpty,
      change: { change(.string(write($0))) }, done: { self.turning = nil })
  }

  /// The person's own, on the clock it asks for.
  private var locale: Locale {
    guard when.cycle == 12 || when.cycle == 24 else { return .current }
    var parts = Locale.Components(locale: .current)
    parts.hourCycle = when.cycle == 24 ? .zeroToTwentyThree : .oneToTwelve
    return Locale(components: parts)
  }

  /// A day in words, as the system's picker says it.
  private var day: DateFormatter {
    let day = DateFormatter()
    day.locale = locale
    day.dateStyle = .medium
    return day
  }

  /// A time in words, to the second when it asks.
  private var clock: DateFormatter {
    let clock = DateFormatter()
    clock.locale = locale
    clock.setLocalizedDateFormatFromTemplate(when.seconds ? "jms" : "jm")
    return clock
  }

  /// How one is written here, for one with no words of its own.
  private var blank: String {
    let day = (DateFormatter.dateFormat(fromTemplate: "yyyyMMdd", options: 0, locale: .current) ?? "MM/dd/yyyy").lowercased()
    return [when.date ? day : "", when.time ? when.seconds ? "--:--:--" : "--:--" : ""].filter { !$0.isEmpty }.joined(separator: " ")
  }

  /// As the value is written, or to the minute (the second, when it asks) for its first; the seconds
  /// it has are kept, the picker turning only its hour and minute.
  private func write(_ date: Date) -> String {
    let zero = when.seconds ? "00:00:00" : "00:00"
    let like = when.value.isEmpty ? (when.date && when.time ? "2000-01-01T" + zero : when.time ? zero : "2000-01-01") : when.value
    return Stamp.write(Stamp.keeping(date, secondsOf: Stamp.read(when.value)?.date), date: when.date, time: when.time, like: like)
  }
}
