import SwiftUI

extension EnvironmentValues {
  /// Drawn to look at only: a menu's trigger, an item held by a finger. Nothing in it takes a press.
  @Entry var jotInert = false
  /// Something round it has a height of its own, so a Scroll in it scrolls; without one it's as tall
  /// as what it holds, in what already scrolls.
  @Entry var jotBounded = false
  /// On a key: its words on one line, at least this heavy.
  @Entry var jotKeyed = 0
}

/// A widget in Jot, drawn: its tree, and over it the item a finger holds. It tells the widget the
/// room it has, the look it's in, and when it's in sight.
struct JotSurface: View {
  let widget: DrawnWidget
  var spot = Jot.Spot.chat
  @Environment(\.openURL) private var openURL
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var still

  var body: some View {
    VStack(spacing: 0) {
      if let root = widget.root, !widget.empty {
        JotStage { JotView(node: root) }
      }
    }
    .frame(maxWidth: .infinity, alignment: .topLeading)
    .modifier(JotShortcuts(widget: widget, whole: spot == .window))
    .environment(\.jot, widget)
    .environment(\.chartInset, false)
    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { wide in
      if wide > 0 { widget.room { $0.width = Double(wide / SIS.scale) } }
    }
    .onChange(of: scheme, initial: true) { _, now in widget.room { $0.look = Jot.Look(dark: now == .dark) } }
    .onChange(of: still, initial: true) { _, now in widget.room { $0.still = now } }
    .sheet(item: Binding(get: { widget.window }, set: { widget.window = $0 })) { WidgetWindow(window: $0) }
    .onChange(of: spot, initial: true) { _, now in widget.room { $0.spot = now } }
    .onAppear {
      widget.opens = { openURL($0) }
      widget.appeared()
    }
    .onDisappear { widget.gone() }
  }
}

/// A widget another opened, over it.
private struct WidgetWindow: View {
  let window: DrawnWidget.Window
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Button("Close") { dismiss() }.buttonStyle(KeyStyle())
        Spacer()
      }
      .padding(.horizontal, SIS.inset)
      .frame(height: SIS.row + SIS.gap)
      Rule()
      ScrollView { NestedWidget(app: window.app, name: window.name, input: window.input, spot: .window) }
    }
    .background(SIS.paper)
    .presentationDetents([.large])
    .presentationCornerRadius(SIS.radius)
  }
}

/// Where a tree, or what opens from one, is drawn: the space its boxes are measured in, and the item
/// a finger holds over it.
struct JotStage<Content: View>: View {
  @ViewBuilder let content: Content
  @Environment(\.jot) private var widget

  var body: some View {
    FlowLayout(.flow(Jot.Flow())) { content }
      .overlay(alignment: .topLeading) {
        if let lifted = widget?.lifted {
          FlowLayout(.over) { JotView(node: lifted.node) }
            .environment(\.jotInert, true)
            .frame(width: lifted.size.width, height: lifted.size.height)
            .background(SIS.paper)
            .overlay(Rectangle().strokeBorder(SIS.rule, lineWidth: SIS.line))
            .offset(x: lifted.at.x, y: lifted.at.y)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
      }
      .coordinateSpace(.named(JotHands.space))
  }
}

extension Jot.Look {
  /// The house's colors in one appearance, as the engine takes them.
  @MainActor init(dark: Bool) {
    let traits = UITraitCollection(userInterfaceStyle: dark ? .dark : .light)
    func hex(_ color: Color) -> String {
      var (r, g, b, a): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
      UIColor(color).resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a)
      return String(format: "#%02x%02x%02x", Int((r * 255).rounded()), Int((g * 255).rounded()), Int((b * 255).rounded()))
    }
    self.init(
      dark: dark, bg: hex(SIS.paper), hover: hex(SIS.selected), ink: hex(SIS.ink), ink2: hex(SIS.ink2), ink3: hex(SIS.ink3), hair: hex(SIS.hair),
      section: hex(SIS.rule), strong: hex(SIS.heavy), go: hex(SIS.Key.goTop), needs: hex(SIS.needs), running: hex(SIS.running), danger: hex(SIS.stopped),
      series: SIS.series.map(hex), steps: SIS.magnitude.map(hex))
  }
}

/// One view of a widget's tree: its part in its box, painted, answering to what its `on` says and
/// saying what its `said` says. It's drawn again only when its own node changes.
struct JotView: View {
  let node: JotNode
  @Environment(\.jotInert) private var inert
  @Environment(\.jot) private var widget
  @State private var focused = false
  @State private var hovered = false
  @State private var held = false
  @State private var tipped = false

  var body: some View {
    let own = node.own
    Group {
      if inert || own.said.off || !presses(own) {
        box(own, down: false)
      } else if node.acts {
        // Something in it takes presses of its own, which a button round them would take from it.
        box(own, down: held).contentShape(.rect).modifier(JotTaps(node: node, down: $held, tipped: $tipped))
      } else {
        JotButton(node: node, press: own.on.press || own.isKey, radius: own.isKey ? SIS.controlRadius : own.style.radius * SIS.scale) { box(own, down: $0) }
      }
    }
    .when(!inert) { $0.modifier(JotActs(node: node, focused: $focused, hovered: $hovered)) }
    .modifier(JotSaid(node: node))
    .background { if node.asked?.what == .reveal, let asked = node.asked { JotReveal(number: asked.number) } }
    .layoutValue(key: JotBox.self, value: laid(own))
    .layoutValue(key: Scrolls.self, value: own.scrolls)
  }

  /// It's a key, or it has a press, a hold or a tip to show.
  private func presses(_ own: Jot.Own) -> Bool {
    let on = own.on
    if case .key(let key) = own.part { return !key.busy }
    return on.press || on.double || on.hold != nil || on.again || own.tip != nil
  }

  private func box(_ own: Jot.Own, down: Bool) -> some View {
    var paint = own.style.paint
    if hovered { paint = paint.under(own.style.hover) }
    if focused { paint = paint.under(own.style.focused) }
    if down { paint = paint.under(own.style.pressed) }
    if own.isField {
      paint.lines = [nil, nil, nil, nil]
    } else if case .flow = own.part, let first = paint.lines[0], paint.lines.allSatisfy({ $0 == first }), let ink = Self.wrong(in: node) {
      // It's the box of a bare field in it, whose fault shows on the box.
      for side in paint.lines.indices { paint.lines[side]?.ink = ink }
    }
    let lit = (down || hovered) && own.on.press && !own.on.quiet && !own.isKey && own.style.pressed?.bg == nil
    return JotPart(node: node, own: own, down: down)
      .when(own.style.h != nil || own.style.maxH != nil) { $0.environment(\.jotBounded, true) }
      .modifier(JotPainted(style: own.style, paint: paint, lit: lit))
  }

  /// The ink of what's wrong with a bare field a box is round: beside its glyph or chips, or under what it offers.
  private static func wrong(in node: JotNode, deep: Int = 3) -> String? {
    for kid in node.kids {
      if case .field(let field) = kid.own.part {
        if field.bare, let ink = kid.own.style.paint.lines.lazy.compactMap({ $0?.ink }).first { return ink }
      } else if deep > 0, let ink = wrong(in: kid, deep: deep - 1) {
        return ink
      }
    }
    return nil
  }

  /// Its style as its parent lays it: a rule runs the whole way whatever its line says.
  private func laid(_ own: Jot.Own) -> Jot.Style {
    var style = own.style
    if case .rule = own.part, style.align == nil { style.align = .stretch }
    if let shape = node.shape { style.aspect = shape }
    return style
  }
}

extension Jot.Own {
  var isKey: Bool { if case .key = part { true } else { false } }
  var isField: Bool { if case .field = part { true } else { false } }
  var scrolls: Bool { if case .scroll = part { true } else { false } }
}

/// A press, a hold, a repeat or a tip on a view with keys of its own in it: they're theirs first.
private struct JotTaps: ViewModifier {
  let node: JotNode
  @Binding var down: Bool
  @Binding var tipped: Bool
  @Environment(\.jot) private var widget
  @State private var again: Task<Void, Never>?

  func body(content: Content) -> some View {
    let on = node.own.on
    content
      .when(on.double) { $0.onTapGesture(count: 2) { widget?.send(node.id, .double) } }
      .when(on.press) { $0.onTapGesture { widget?.send(node.id, .press()) } }
      .onLongPressGesture(minimumDuration: (on.hold ?? 500) / 1000) {
        if on.hold != nil {
          UIImpactFeedbackGenerator(style: .medium).impactOccurred()
          widget?.send(node.id, .hold)
        } else if on.again {
          again = Task { [weak widget] in
            while !Task.isCancelled {
              widget?.send(node.id, .press())
              try? await Task.sleep(for: .milliseconds(80))
            }
          }
        } else if node.own.tip != nil {
          tipped = true
        }
      } onPressingChanged: { now in
        down = now
        if !now {
          again?.cancel()
          again = nil
        }
      }
      .overlay { if let hold = on.hold { HoldFill(ms: hold, on: down) } }
      .modifier(JotTip(words: node.own.tip, shown: $tipped))
  }
}

/// What's in a view's box: a container's kids laid, or a drawing.
struct JotPart: View {
  let node: JotNode
  let own: Jot.Own
  let down: Bool

  var body: some View {
    let pad = own.style.pad
    switch own.part {
    case .flow(let flow): FlowLayout(.flow(flow), pad: pad) { kids }
    case .over: FlowLayout(.over, pad: pad) { kids }
    case .grid(let grid): leaf(least: 0, fills: true) { JotGrid(node: node, grid: grid) }
    case .scroll(let scroll): leaf(least: scroll.axis == .down ? nil : 0, fills: true) { JotScroll(node: node, scroll: scroll) }
    case .rule(let rule): leaf(least: 0, fills: rule.down, middle: true) { JotRule(rule: rule) }

    case .text(let text): JotWords.Box(text: text, pad: pad)
    case .icon(let icon): leaf { JotIcon(icon: icon) }
    case .mark(let mark): leaf { HouseMark(mark: mark.mark, size: mark.size * SIS.scale) }
    case .image(let image): leaf(least: 0, fills: true) { JotImage(node: node, image: image, boxed: own.style.h != nil || own.style.aspect != nil) }
    case .swatch(let swatch): leaf { JotSwatch(swatch: swatch) }
    case .markdown(let md): leaf(least: 60) { JotMarkdown(md: md) }
    case .code(let code): leaf(least: 0) { JotCode(code: code.code) }

    case .key(let key): JotKey(node: node, key: key, down: down, pad: pad)
    case .toggle, .check, .slider, .segmented, .select, .field, .when, .wheel: JotControl(node: node, own: own)

    case .popup(let popup): leaf(least: 0, fills: true) { JotPopup(node: node, popup: popup) }
    case .menu(let menu): leaf(fills: true) { JotMenu(node: node, menu: menu) }
    case .modal(let modal): leaf { JotModal(node: node, modal: modal) }
    case .toast(let toast): leaf { JotToast(node: node, toast: toast) }
    case .swipe(let swipe): leaf(least: 0) { JotSwipe(node: node, swipe: swipe) }
    case .pager(let pager): leaf(least: 0, fills: pager.down && own.style.h != nil) { JotPager(node: node, pager: pager) }

    case .feed(let feed): leaf(least: 0, fills: true) { JotFeed(node: node, feed: feed) }
    case .model(let model): leaf(least: 0, fills: true) { JotModel(model: model) }
    case .video(let video): leaf(least: 0, fills: true) { JotVideo(node: node, video: video, own: own.style.h == nil && own.style.aspect == nil) }
    case .audio(let audio): leaf(least: 0) { JotAudio(node: node, audio: audio) }
    case .canvas(let seq): leaf(least: 0, fills: true) { JotCanvas(node: node, seq: seq) }
    case .shader(let msl): leaf(least: 0, fills: true) { JotShader(node: node, msl: msl) }
    case .html(let html): leaf(least: 0) { JotHtml(html: html, title: own.said.label) }
    case .widget(let nested): leaf(least: 0) { NestedWidget(app: nested.app, name: nested.name, input: nested.input) }

    case .pair, .row, .pick, .tick, .entry, .diff, .gallery, .meter: leaf(least: 0) { JotHouse(node: node, own: own) }
    case .chart(let chart): leaf(least: 0, fills: true) { JotChart(chart: chart) }
    }
  }

  private var kids: some View { ForEach(node.kids) { JotView(node: $0) } }

  /// A drawing in the view's box, inside its padding.
  private func leaf(least: CGFloat? = nil, fills: Bool = false, middle: Bool = false, @ViewBuilder _ drawing: () -> some View) -> some View {
    let at: CGFloat = middle ? 0.5 : 0
    return FlowLayout(.leaf(.init(least: least.map { $0 * SIS.scale }, fillsDown: fills, x: at, y: at)), pad: own.style.pad) { drawing() }
  }
}

/// A view's kids one under another, each laid as its style says: what a part with one kid holds.
struct JotKids: View {
  let kids: [JotNode]

  init(_ kids: some Sequence<JotNode>) { self.kids = Array(kids) }

  var body: some View { FlowLayout(.flow(Jot.Flow())) { ForEach(kids) { JotView(node: $0) } } }
}

/// Kids in equal columns, a rule between each when it's ruled (Layout.swift's GridFlow).
private struct JotGrid: View {
  let node: JotNode
  let grid: Jot.Grid

  var body: some View {
    let count = node.kids.count
    GridFlow(
      most: max(1, grid.most), least: max(1, grid.least * SIS.scale), count: count, line: grid.ruled ? SIS.line : 0, gap: grid.gap * SIS.scale
    ) {
      ForEach(node.kids) { kid in FlowLayout(.over) { JotView(node: kid) }.accessibilityElement(children: .contain) }
      if grid.ruled {
        ForEach(0..<count, id: \.self) { _ in Rectangle().fill(SIS.rule) }
        ForEach(0..<count, id: \.self) { _ in Rectangle().fill(SIS.rule) }
      }
    }
  }
}

/// One of the house's lines, across or down.
private struct JotRule: View {
  let rule: Jot.Rule

  var body: some View {
    let line = rule.weight.line
    if rule.down {
      Rectangle().fill(line.color).frame(width: line.width).frame(minHeight: 0, idealHeight: 0, maxHeight: .infinity)
    } else {
      Rectangle().fill(line.color).frame(height: line.width).frame(minWidth: 0, idealWidth: 0, maxWidth: .infinity)
    }
  }
}

/// What it holds, scrolled. In a line with no height of its own a list down is only as tall as it
/// is: what's round it scrolls.
private struct JotScroll: View {
  let node: JotNode
  let scroll: Jot.Scroll
  @Environment(\.jot) private var widget
  @Environment(\.jotBounded) private var bounded
  @State private var position = ScrollPosition()
  @State private var ended = true
  @State private var size = CGSize.zero

  var body: some View {
    if scroll.axis == .down, !bounded, node.own.style.h == nil, node.own.style.maxH == nil {
      JotKids(node.kids)
        .when(node.own.on.scroll) { view in
          view.onGeometryChange(for: CGSize.self) { $0.size } action: { size in
            let inner = CGSize(width: size.width / SIS.scale, height: size.height / SIS.scale)
            widget?.send(node.id, .scroll(CGRect(origin: .zero, size: inner), inner: inner))
          }
        }
    } else {
      let axes: Axis.Set = scroll.axis == .down ? .vertical : scroll.axis == .across ? .horizontal : [.vertical, .horizontal]
      ScrollView(axes) { JotKids(node.kids) }
        .scrollPosition($position)
        .scrollBounceBehavior(.basedOnSize, axes: axes)
        .scrollIndicators(scroll.axis == .across ? .hidden : .automatic)
        .defaultScrollAnchor(scroll.stick ? (scroll.axis == .across ? .trailing : .bottom) : nil, for: .initialOffset)
        .onScrollGeometryChange(for: ScrollGeometry.self) { $0 } action: { before, now in moved(before, now) }
        .onChange(of: node.asked, initial: true) { _, asked in
          if asked?.what == .end, widget?.take(asked) == true { withAnimation(SIS.change) { toEnd() } }
        }
    }
  }

  private func toEnd() { position.scrollTo(edge: scroll.axis == .across ? .trailing : .bottom) }

  private func moved(_ before: ScrollGeometry, _ now: ScrollGeometry) {
    let k = SIS.scale
    if scroll.stick {
      let across = scroll.axis == .across
      let grew = across ? now.contentSize.width != before.contentSize.width : now.contentSize.height != before.contentSize.height
      // It was at its end as it grew: it stays there.
      if grew && ended {
        toEnd()
      } else {
        ended = across ? now.visibleRect.maxX >= now.contentSize.width - 8 : now.visibleRect.maxY >= now.contentSize.height - 8
      }
    }
    if node.own.on.scroll {
      let seen = now.visibleRect
      widget?.send(
        node.id,
        .scroll(
          CGRect(x: max(0, seen.minX / k), y: max(0, seen.minY / k), width: now.containerSize.width / k, height: now.containerSize.height / k),
          inner: CGSize(width: now.contentSize.width / k, height: now.contentSize.height / k)))
    }
  }
}
