import SwiftUI
import UIKit

// What opens from a widget: a popup by its key, the system's menus, sheets, a toast at the screen's
// foot, the keys behind a row, and pages.

/// What a widget opened starts afresh in: none of the key, the picture or the box it opened from.
private struct Opened: ViewModifier {
  let widget: DrawnWidget?

  func body(content: Content) -> some View {
    content
      .modifier(JotShortcuts(widget: widget, whole: false))
      .environment(\.jot, widget)
      .environment(\.jotInk, nil)
      .environment(\.jotKeyed, 0)
      .environment(\.jotInert, false)
      .environment(\.jotBounded, false)
      .environment(\.plate, .none)
  }
}

/// Its first kid, and by it while it's open its second, in the system's popover.
struct JotPopup: View {
  let node: JotNode
  let popup: Jot.Popup
  @Environment(\.jot) private var widget
  @State private var wide: CGFloat = 0
  @State private var resting: Task<Void, Never>?

  var body: some View {
    // Nothing opens over a field being typed in: the system's popover would take its keyboard. What it offers is under it.
    if node.kids.first?.own.isField == true {
      VStack(alignment: .leading, spacing: 4) {
        anchor
        if popup.open, node.kids.count > 1 {
          PopupBody(kids: Array(node.kids.dropFirst()), wide: wide).modifier(Opened(widget: widget)).background(SIS.paper).framed()
        }
      }
      .background { if popup.open { Color.clear.modifier(JotCloses(node: node)) } }
    } else {
      floating
    }
  }

  private var anchor: some View {
    JotKids(node.kids.prefix(1)).onGeometryChange(for: CGFloat.self) { $0.size.width } action: { wide = $0 }
  }

  private var floating: some View {
    let shown = Binding(get: { popup.open && node.kids.count > 1 }, set: { if !$0, popup.open { widget?.send(node.id, .dismiss) } })
    return anchor
      .when(popup.hover && !node.acts) { view in
        // A finger can't rest over it: a tap opens it.
        view.contentShape(.rect).onTapGesture { if !popup.open { widget?.send(node.id, .open) } }.accessibilityAddTraits(.isButton)
      }
      .when(popup.hover) { view in
        view.onHover { over in
          resting?.cancel()
          guard over, !popup.open else { return }
          resting = Task {
            try? await Task.sleep(for: .milliseconds(popup.delay > 0 ? popup.delay : 300))
            if !Task.isCancelled { widget?.send(node.id, .open) }
          }
        }
      }
      .popover(isPresented: shown, attachmentAnchor: .rect(.bounds), arrowEdge: edge) {
        PopupBody(kids: Array(node.kids.dropFirst()), wide: popup.matchWidth ? wide : nil).modifier(Opened(widget: widget)).float()
      }
  }

  private var edge: Edge {
    switch popup.side {
    case .top: .top
    case .bottom: .bottom
    case .left: .leading
    case .right: .trailing
    }
  }
}

/// A popup's inside: as wide as it asks, no wider than the screen takes, scrolled when it's taller.
struct PopupBody: View {
  let kids: [JotNode]
  /// As wide as what it opened from.
  var wide: CGFloat?

  var body: some View {
    Hugging(wide: wide, most: 360) {
      ViewThatFits(in: .vertical) {
        JotStage { ForEach(kids) { JotView(node: $0) } }
        ScrollView { JotStage { ForEach(kids) { JotView(node: $0) } } }
      }
    }
  }

  private struct Hugging: Layout {
    let wide: CGFloat?
    let most: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
      guard let kid = subviews.first else { return .zero }
      let w = wide ?? min(most, ceil(kid.sizeThatFits(.unspecified).width))
      let tall = kid.sizeThatFits(ProposedViewSize(width: w, height: nil)).height
      return CGSize(width: w, height: min(tall, 560))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
      subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
  }
}

/// The system's menu from its first kid: on a press, or held when it's a context menu.
struct JotMenu: View {
  let node: JotNode
  let menu: Jot.Menu
  @Environment(\.jot) private var widget

  var body: some View {
    if menu.context {
      JotKids(node.kids.prefix(1)).contentShape(.rect).contextMenu { MenuLines(items: menu.items, choose: choose) }
    } else {
      SwiftUI.Menu {
        MenuLines(items: menu.items, choose: choose)
      } label: {
        JotKids(node.kids.prefix(1)).environment(\.jotInert, true).contentShape(Reach())
      }
      .menuOrder(.fixed)
      .buttonStyle(.plain)
      .accessibilityIdentifier("jot-\(node.id)")
    }
  }

  private func choose(_ id: String) { widget?.send(node.id, .choose(id)) }
}

/// A menu's items as the system's: a line's rule between groups, a tick by what's on, menus in menus.
private struct MenuLines: View {
  let items: [Jot.MenuItem]
  let choose: (String) -> Void

  var body: some View {
    ForEach(Array(groups.enumerated()), id: \.offset) { _, group in
      if let name = group.name { Section(name) { lines(group.items) } } else { lines(group.items) }
    }
  }

  /// The items under each heading, those before the first under none.
  private var groups: [(name: String?, items: [Jot.MenuItem])] {
    items.reduce(into: [(name: String?, items: [Jot.MenuItem])]()) { all, item in
      if item.heading {
        all.append((item.label, []))
      } else if all.isEmpty {
        all.append((nil, [item]))
      } else {
        all[all.count - 1].items.append(item)
      }
    }
  }

  private func lines(_ items: [Jot.MenuItem]) -> some View {
    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
      if item.id.isEmpty, item.items.isEmpty {
        Divider()
      } else if !item.items.isEmpty {
        SwiftUI.Menu {
          MenuLines(items: item.items, choose: choose)
        } label: {
          label(item)
        }
        .disabled(item.off)
      } else if let on = item.on {
        Toggle(isOn: Binding(get: { on }, set: { _ in choose(item.id) })) { label(item) }.disabled(item.off).keyboardShortcut(keys(item))
      } else {
        Button(role: item.danger ? .destructive : nil) { choose(item.id) } label: { label(item) }.disabled(item.off).keyboardShortcut(keys(item))
      }
    }
  }

  @ViewBuilder private func label(_ item: Jot.MenuItem) -> some View {
    if let glyph = item.icon, let symbol = JotIcon.symbol(glyph.name, solid: false) { Label(item.label, systemImage: symbol) } else { Text(item.label) }
  }

  private func keys(_ item: Jot.MenuItem) -> KeyboardShortcut? { JotKeys.shortcut(item.keys) }
}

extension JotKeys {
  /// Keys in words ("⇧⌘K", "Ctrl+K", "⌫") as the system's shortcut.
  static func shortcut(_ words: String) -> KeyboardShortcut? {
    guard !words.isEmpty else { return nil }
    if words.count > 1, words.contains("+") {
      let (mods, key) = read(words)
      return equivalent(key).map { KeyboardShortcut($0, modifiers: mods) }
    }
    var mods: EventModifiers = []
    var rest = Substring(words)
    while rest.count > 1, let first = rest.first, let mod = ["⌘": EventModifiers.command, "⇧": .shift, "⌥": .option, "⌃": .control][first] {
      mods.insert(mod)
      rest = rest.dropFirst()
    }
    let named: [String: KeyEquivalent] = ["⌫": .delete, "⏎": .return, "↩": .return, "⎋": .escape, "↑": .upArrow, "↓": .downArrow, "←": .leftArrow, "→": .rightArrow]
    guard let key = named[String(rest)] ?? equivalent(String(rest)) else { return nil }
    return KeyboardShortcut(key, modifiers: mods)
  }
}

/// Over the app while it's open: a sheet, its title and words over what it holds, at `snap`'s heights
/// or as tall as it is. An alert stays until one of its keys answers.
struct JotModal: View {
  let node: JotNode
  let modal: Jot.Modal
  @Environment(\.jot) private var widget

  var body: some View {
    let shown = Binding(get: { modal.open }, set: { if !$0, modal.open { widget?.send(node.id, .dismiss) } })
    Color.clear.frame(width: 0, height: 0)
      .sheet(isPresented: shown) { ModalBody(node: node, modal: modal).modifier(Opened(widget: widget)) }
  }
}

/// A modal's sheet.
struct ModalBody: View {
  let node: JotNode
  let modal: Jot.Modal
  @State private var tall: CGFloat = 0

  var body: some View {
    ScrollView { inside.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { tall = $0 } }
      .scrollBounceBehavior(.basedOnSize)
      .background(SIS.paper)
      .presentationBackground(SIS.paper)
      .presentationDetents(detents)
      .presentationDragIndicator(modal.kind == .alert ? .hidden : .automatic)
      .presentationCornerRadius(SIS.radius)
      .interactiveDismissDisabled(modal.kind == .alert)
      .presentationBackgroundInteraction(modal.free ? .enabled : .automatic)
  }

  var inside: some View {
    VStack(alignment: .leading, spacing: 0) {
      if !modal.title.isEmpty || !modal.detail.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          if !modal.title.isEmpty {
            Text(modal.title).font(SIS.text(17, weight: .semibold)).foregroundStyle(SIS.ink).accessibilityAddTraits(.isHeader)
          }
          if !modal.detail.isEmpty { Text(modal.detail).font(SIS.text(SIS.Size.caption)).foregroundStyle(SIS.ink2) }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, SIS.inset)
        .padding(.top, 20)
        .padding(.bottom, SIS.gap)
      }
      JotStage { ForEach(node.kids) { JotView(node: $0) } }
    }
    .frame(maxWidth: .infinity, alignment: .topLeading)
    .padding(.top, modal.title.isEmpty && modal.detail.isEmpty ? 20 : 0)
    .padding(.bottom, SIS.gap)
  }

  /// Shares of the screen, or points; none, its own height.
  private var detents: Set<PresentationDetent> {
    if !modal.snap.isEmpty { return Set(modal.snap.map { $0 <= 1 ? .fraction(max(0.1, $0)) : .height($0 * SIS.scale) }) }
    return tall > 0 ? [.height(tall)] : [.medium]
  }
}

// MARK: A toast

/// Told along the screen's foot for its time while it's open, over whatever's on the screen.
struct JotToast: View {
  let node: JotNode
  let toast: Jot.Toast
  @Environment(\.jot) private var widget

  private var key: String { "\(widget?.me ?? "") \(node.id)" }

  var body: some View {
    Color.clear.frame(width: 0, height: 0)
      .onChange(of: toast, initial: true) { _, now in
        guard now.open else { return Toasts.shared.drop(key) }
        Toasts.shared.show(key, AnyView(ToastBody(node: node).modifier(Opened(widget: widget))), ms: now.ms) { [weak widget] in
          widget?.send(node.id, .dismiss)
        }
      }
      .onDisappear { Toasts.shared.drop(key) }
  }
}

/// A toast's face.
struct ToastBody: View {
  let node: JotNode

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: SIS.radius, style: .continuous)
    JotStage { ForEach(node.kids) { JotView(node: $0) } }
      .padding(.horizontal, SIS.inset)
      .padding(.vertical, 6)
      .frame(minHeight: SIS.row)
      .background(shape.fill(SIS.paper))
      .overlay(shape.strokeBorder(SIS.rule, lineWidth: SIS.line))
      .accessibilityElement(children: .contain)
  }
}

/// The toasts up now, in a window of their own just as big as they are, so the app under it takes
/// every other press.
@MainActor final class Toasts {
  static let shared = Toasts()

  @Observable final class Up {
    struct One: Identifiable {
      let id: String
      let view: AnyView
    }
    var all: [One] = []
  }

  private let up = Up()
  private var window: UIWindow?
  private var ends: [String: Task<Void, Never>] = [:]
  /// How much of the screen's foot the keyboard has.
  private var keys: CGFloat = 0
  private var size = CGSize.zero

  private init() {
    let center = NotificationCenter.default
    center.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] note in
      let frame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect) ?? .zero
      MainActor.assumeIsolated {
        guard let self else { return }
        self.keys = max(0, (self.scene?.screen.bounds.height ?? frame.minY) - frame.minY)
        self.placed()
      }
    }
  }

  func show(_ id: String, _ view: AnyView, ms: Double, ended: @escaping () -> Void) {
    if let i = up.all.firstIndex(where: { $0.id == id }) { up.all[i] = Up.One(id: id, view: view) } else { up.all.append(Up.One(id: id, view: view)) }
    ends[id]?.cancel()
    ends[id] = nil
    if ms > 0 {
      ends[id] = Task {
        try? await Task.sleep(for: .milliseconds(ms))
        if !Task.isCancelled { ended() }
      }
    }
    raise()
  }

  func drop(_ id: String) {
    ends.removeValue(forKey: id)?.cancel()
    up.all.removeAll { $0.id == id }
    if up.all.isEmpty {
      window?.isHidden = true
      window = nil
    }
  }

  private var scene: UIWindowScene? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    return scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
  }

  private func raise() {
    guard window == nil, let scene else { return }
    let host = UIHostingController(rootView: Stack(up: up) { [weak self] size in
      self?.size = size
      self?.placed()
    })
    host.view.backgroundColor = .clear
    host.safeAreaRegions = []
    let window = UIWindow(windowScene: scene)
    window.backgroundColor = .clear
    window.windowLevel = .normal + 1
    window.rootViewController = host
    size = host.sizeThatFits(in: CGSize(width: scene.screen.bounds.width - 24, height: 400))
    self.window = window
    placed()
    window.isHidden = false
  }

  private func placed() {
    guard let window, let screen = scene?.screen.bounds, size.width > 0 else { return }
    let under = max(keys, scene?.windows.first { $0 !== window }?.safeAreaInsets.bottom ?? 0)
    let wide = min(size.width, screen.width - 24)
    let frame = CGRect(x: (screen.width - wide) / 2, y: screen.height - under - 12 - size.height, width: wide, height: size.height)
    if window.frame != frame { window.frame = frame }
  }

  private struct Stack: View {
    let up: Up
    let sized: (CGSize) -> Void

    var body: some View {
      VStack(spacing: SIS.gap) { ForEach(up.all) { $0.view.fixedSize(horizontal: false, vertical: true) } }
        .fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: CGSize.self) { $0.size } action: { sized($0) }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        // A window of its own isn't told the app's in front, and a canvas or a feed waits for that.
        .environment(\.scenePhase, .active)
    }
  }
}

// MARK: A row that slides aside

/// Its row, slid by a sideways finger to show the keys at its end or its start; slid all the way,
/// the first of them is pressed.
struct JotSwipe: View {
  let node: JotNode
  let swipe: Jot.Swipe
  @Environment(\.jot) private var widget
  @State private var x: CGFloat = 0
  @State private var from: CGFloat = 0
  @State private var size = CGSize.zero

  /// Each key's width as it rests open.
  private static let key: CGFloat = 80

  var body: some View {
    JotKids(node.kids.prefix(1))
      .background { if x != 0 { SIS.paper } }
      .overlay { if x != 0 { Color.clear.contentShape(.rect).onTapGesture { rest(0) } } }
      .offset(x: x)
      .background { if x != 0 { keys } }
      .clipped()
      .contentShape(.rect)
      .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
      .gesture(JotPan(axis: .across, tall: size.height) { phase, _, by, speed in slid(phase, by.x, speed.x) })
      .accessibilityElement(children: .contain)
      .accessibilityActions { ForEach(swipe.end + swipe.start, id: \.id) { item in Button(item.label) { choose(item) } } }
  }

  private var showing: [Jot.MenuItem] { x < 0 ? swipe.end : swipe.start }
  /// Slid past where letting go presses the first.
  private var whole: Bool { abs(x) > max(size.width * 0.6, CGFloat(showing.count) * Self.key + 40) }

  private var keys: some View {
    // The first is at the edge they come from.
    let items = x < 0 ? showing.reversed() : showing
    let first = showing.first?.id
    let each = abs(x) / CGFloat(max(1, items.count))
    return HStack(spacing: 0) {
      if x < 0 { Spacer(minLength: 0) }
      ForEach(items, id: \.id) { item in
        Button { choose(item) } label: { KeyFill(item: item) }
          .buttonStyle(PictureKey())
          .frame(width: whole ? (item.id == first ? abs(x) : 0) : each)
          .clipped()
      }
      if x > 0 { Spacer(minLength: 0) }
    }
    .animation(SIS.change, value: whole)
  }

  private struct KeyFill: View {
    let item: Jot.MenuItem

    var body: some View {
      VStack(spacing: 3) {
        if let glyph = item.icon { JotIcon(glyph: glyph, size: 16) }
        Text(item.label).font(SIS.text(13, weight: .medium)).lineLimit(1).fixedSize()
      }
      .foregroundStyle(item.danger ? Color.white : SIS.ink)
      .environment(\.jotInk, item.danger ? .white : SIS.ink)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(item.danger ? SIS.stopped : SIS.selected)
      .overlay(alignment: .leading) { Rectangle().fill(SIS.rule).frame(width: SIS.line) }
    }
  }

  private func slid(_ phase: Jot.Phase, _ by: CGFloat, _ speed: CGFloat) {
    switch phase {
    case .start:
      from = x
    case .move:
      let was = whole
      var to = from + by
      // Nothing on that side: it only gives a little.
      if to < 0, swipe.end.isEmpty { to = to / 6 }
      if to > 0, swipe.start.isEmpty { to = to / 6 }
      x = to
      if whole != was { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
    case .end:
      if whole, let first = showing.first { return choose(first) }
      let open = CGFloat(showing.count) * Self.key
      let thrown = x + speed * 0.12
      rest(open > 0 && abs(thrown) > open / 2 && (thrown < 0) == (x < 0) ? (x < 0 ? -open : open) : 0)
    case .cancel:
      rest(from)
    }
  }

  private func rest(_ to: CGFloat) { withAnimation(SIS.change) { x = to } }

  private func choose(_ item: Jot.MenuItem) {
    rest(0)
    if !item.off { widget?.send(node.id, .choose(item.id)) }
  }
}

// MARK: Pages

/// Its kids side by side, `per` to a page, slid a page at a time.
struct JotPager: View {
  let node: JotNode
  let pager: Jot.Pager
  @Environment(\.jot) private var widget
  @State private var at: Int?
  @State private var tall: CGFloat = 0
  @State private var box: CGFloat = 0

  private var per: Int { max(1, pager.per) }

  var body: some View {
    Group { if pager.down { under } else { beside } }
    .scrollIndicators(.hidden)
    .scrollTargetBehavior(.paging)
    .scrollPosition(id: $at, anchor: pager.down ? .top : .leading)
    .onAppear { at = pager.index * per }
    .onChange(of: pager.index) { _, now in
      if (at ?? 0) / per != now { withAnimation(SIS.change) { at = now * per } }
    }
    .onScrollPhaseChange { _, phase in
      guard phase == .idle, let at, at / per != pager.index else { return }
      widget?.send(node.id, .change(.number(Double(at / per))))
    }
    .accessibilityScrollAction { edge in
      let pages = (node.kids.count + per - 1) / per
      let to = pager.index + (edge == .leading || edge == .top ? -1 : 1)
      if to != pager.index, to >= 0, to < pages { widget?.send(node.id, .change(.number(Double(to)))) }
    }
  }

  private var beside: some View {
    ScrollView(.horizontal) {
      HStack(alignment: .top, spacing: 0) {
        ForEach(Array(node.kids.enumerated()), id: \.element.id) { i, kid in
          JotKids([kid]).containerRelativeFrame(.horizontal, count: per, span: 1, spacing: 0, alignment: .topLeading).id(i)
        }
      }
      .scrollTargetLayout()
    }
  }

  /// One under another: each as tall as its share of the box, or as the tallest when it has no height.
  private var under: some View {
    let boxed = node.own.style.h != nil || node.own.style.aspect != nil
    let page = boxed ? box / CGFloat(per) : tall
    return ScrollView(.vertical) {
      VStack(spacing: 0) {
        ForEach(Array(node.kids.enumerated()), id: \.element.id) { i, kid in
          JotKids([kid]).fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { tall = max(tall, $0) }
            .frame(height: page > 0 ? page : nil, alignment: .topLeading).clipped().id(i)
        }
      }
      .scrollTargetLayout()
    }
    .frame(height: boxed || tall == 0 ? nil : tall * CGFloat(per))
    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { box = $0 }
  }
}
