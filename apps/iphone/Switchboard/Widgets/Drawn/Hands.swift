import SwiftUI
import UIKit

// What a finger, a pointer or a keyboard does to a view of the engine's, told to it as events.

extension EnvironmentValues {
  /// The widget a view of the engine's is in.
  @Entry var jot: DrawnWidget?
}

/// Where things are on a widget, for hands on more than one of them: its lists' items, and what a
/// press outside puts away.
@MainActor final class JotHands {
  /// The space every frame here is in: the widget's own, from its top left.
  nonisolated static let space = "jot"

  struct List {
    let node: JotNode
    let sort: Jot.Sort
    var frame: CGRect
    /// What scrolls it, when a lifted item comes near its edge.
    weak var probe: UIView?
  }

  var lists: [String: List] = [:]
  /// Each item's box, by its view's id.
  var items: [String: CGRect] = [:]
  /// What closes on a press outside, in the order drawn, and its box.
  var closes: [(id: String, frame: CGRect)] = []

  func closing(_ id: String, _ frame: CGRect?) {
    let at = closes.firstIndex { $0.id == id }
    if let frame {
      if let at { closes[at].frame = frame } else { closes.append((id, frame)) }
    } else if let at {
      closes.remove(at: at)
    }
  }
}

/// What it's held for, kept out of the view so a press can ask as it ends.
@MainActor private final class Holding {
  /// The hold (or a repeat, or its tip) took this press: letting go isn't one more.
  var spent = false
  /// When it's been held for its time.
  var due: ContinuousClock.Instant?
  var task: Task<Void, Never>?
}

/// A view that takes a press: a system button, so scrolling, sliding off it, the keyboard and
/// VoiceOver do as they do anywhere, drawn by `label` with whether it's held down. Held, it does
/// what its `on` says: a hold after its time (a fill showing how far), a press again and again, or
/// its tip.
struct JotButton<Label: View>: View {
  let node: JotNode
  /// It takes a press (a Key always does).
  let press: Bool
  /// The corners its hold's fill is cut at.
  var radius: CGFloat = 0
  @ViewBuilder let label: (Bool) -> Label
  @Environment(\.jot) private var widget
  @State private var holding = Holding()
  @State private var tipped = false

  var body: some View {
    let on = node.own.on
    Button {
      // The app may be too busy to say its time's up till the finger is.
      if !holding.spent, let due = holding.due, due <= .now { hold() }
      if holding.spent { return holding.spent = false }
      if press { widget?.send(node.id, .press()) }
    } label: {
      Color.clear.frame(width: 0, height: 0)
    }
    .buttonStyle(Held(hold: on.hold, radius: radius, label: label, pressed: held))
    .modifier(Doubled(on: on.double) { widget?.send(node.id, .double) })
    .modifier(JotTip(words: node.own.tip, shown: $tipped))
    .onDisappear { holding.task?.cancel() }
  }

  private func held(_ down: Bool) {
    holding.task?.cancel()
    (holding.task, holding.due) = (nil, nil)
    guard down else { return }
    holding.spent = false
    let on = node.own.on
    holding.due = on.hold.map { .now + .milliseconds($0) }
    let tip = node.own.tip != nil
    guard on.hold != nil || on.again || tip else { return }
    holding.task = Task { [holding, weak widget] in
      if let due = holding.due {
        try? await Task.sleep(until: due)
        if !Task.isCancelled { hold() }
      } else if on.again {
        try? await Task.sleep(for: .milliseconds(400))
        while !Task.isCancelled {
          holding.spent = true
          widget?.send(node.id, .press())
          try? await Task.sleep(for: .milliseconds(80))
        }
      } else {
        try? await Task.sleep(for: .milliseconds(500))
        guard !Task.isCancelled else { return }
        holding.spent = true
        tipped = true
      }
    }
  }

  private func hold() {
    // Said as the finger's lifted, its own time may be next in line to say it again.
    holding.task?.cancel()
    holding.spent = true
    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    widget?.send(node.id, .hold)
  }

  private struct Held: ButtonStyle {
    let hold: Double?
    let radius: CGFloat
    let label: (Bool) -> Label
    let pressed: (Bool) -> Void

    func makeBody(configuration: Configuration) -> some View {
      label(configuration.isPressed)
        .overlay {
          if let hold { HoldFill(ms: hold, on: configuration.isPressed).clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous)) }
        }
        .contentShape(Reach())
        .onChange(of: configuration.isPressed) { _, down in pressed(down) }
    }
  }
}

/// How far a hold has got: a wash filling from the leading edge over its time.
struct HoldFill: View {
  let ms: Double
  let on: Bool

  var body: some View {
    Rectangle().fill(SIS.ink.opacity(0.18))
      .scaleEffect(x: on ? 1 : 0, anchor: .leading)
      .animation(on ? .linear(duration: ms / 1000) : .easeOut(duration: 0.12), value: on)
      .allowsHitTesting(false)
      .accessibilityHidden(true)
  }
}

/// Where a finger still lands on something small: 44 points each way round its middle.
nonisolated struct Reach: Shape {
  func path(in rect: CGRect) -> Path {
    Path(rect.insetBy(dx: min(0, (rect.width - SIS.row) / 2), dy: min(0, (rect.height - SIS.row) / 2)))
  }
}

private struct Doubled: ViewModifier {
  let on: Bool
  let act: () -> Void
  func body(content: Content) -> some View {
    if on { content.simultaneousGesture(TapGesture(count: 2).onEnded(act)) } else { content }
  }
}

/// Its tip, by it, till a press anywhere: the words a pointer's rest would show.
struct JotTip: ViewModifier {
  let words: String?
  @Binding var shown: Bool

  func body(content: Content) -> some View {
    if let words {
      content.accessibilityHint(words).popover(isPresented: $shown) { TipWords(words: words) }
    } else {
      content
    }
  }
}

/// A few words floating by what they're about.
struct TipWords: View {
  let words: String

  var body: some View {
    Text(words).font(SIS.text(SIS.Size.caption)).foregroundStyle(SIS.ink)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: 280, alignment: .leading)
      .padding(10)
      .float()
  }
}

/// Everything in a view's `on` but its press (`JotButton`) and what's a part's own (a Scroll's
/// `scroll`): each only there when it's asked for.
struct JotActs: ViewModifier {
  let node: JotNode
  /// It's painted afresh while the keyboard's on it, or a pointer is.
  @Binding var focused: Bool
  @Binding var hovered: Bool
  @Environment(\.jot) private var widget

  func body(content: Content) -> some View {
    let on = node.own.on
    let style = node.own.style
    content
      .when(on.drag != nil || on.zoom) { $0.modifier(JotDrags(node: node)) }
      .when(on.hover || style.hover != nil) { view in
        view.onHover { over in
          hovered = over
          if on.hover { widget?.send(node.id, .hover(over)) }
        }
      }
      // A field always has it: the keys it hears come and go as it's typed in, and one drawn anew loses the keyboard.
      .when(node.own.isField || on.focus != nil || !on.keys.isEmpty || on.letters) { $0.modifier(JotKeyboard(node: node, focused: $focused)) }
      .when(on.size) { view in
        view.onGeometryChange(for: CGRect.self) { $0.frame(in: .named(JotHands.space)) } action: { box in
          let k = SIS.scale
          widget?.send(node.id, .size(CGRect(x: box.minX / k, y: box.minY / k, width: box.width / k, height: box.height / k)))
        }
      }
      .when(on.dismiss) { $0.modifier(JotCloses(node: node)) }
      .when(on.files != nil) { $0.modifier(JotFiles(node: node)) }
      .when(on.sort != nil) { $0.modifier(JotSorts(node: node)) }
      .when(!on.item.isEmpty) { $0.modifier(JotItem(node: node)) }
      .when(on.lasso) { $0.modifier(JotLasso(node: node)) }
  }
}

extension View {
  /// Changed only when it's called for.
  @ViewBuilder func when(_ on: Bool, @ViewBuilder _ change: (Self) -> some View) -> some View { if on { change(self) } else { self } }
}

// MARK: Drags and pinches

/// `Drag` along its axis and `Zoom`. A drag along the way the page scrolls takes the finger only
/// from something small enough to be a handle, or once it has rested; anything else is the page's.
private struct JotDrags: ViewModifier {
  let node: JotNode
  @Environment(\.jot) private var widget
  @State private var size = CGSize.zero
  @State private var pinched: CGFloat = 1

  func body(content: Content) -> some View {
    let on = node.own.on
    content
      .contentShape(Reach())
      .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
      .when(on.drag != nil) { view in
        view.gesture(
          JotPan(axis: on.drag ?? .both, tall: size.height) { phase, at, by, speed in
            let k = SIS.scale
            if let moves = node.own.pointed(phase) { widget?.send(node.id, .pointer(moves, CGPoint(x: at.x / k, y: at.y / k))) }
            widget?.send(
              node.id,
              .drag(
                phase, at: CGPoint(x: at.x / k, y: at.y / k), by: CGSize(width: by.x / k, height: by.y / k),
                speed: CGPoint(x: speed.x / k, y: speed.y / k), box: CGSize(width: size.width / k, height: size.height / k)))
          })
      }
      .when(on.zoom) { view in
        view.simultaneousGesture(
          MagnifyGesture()
            .onChanged { g in
              let by = g.magnification / max(pinched, 0.001)
              pinched = g.magnification
              guard abs(by - 1) > 0.0005 else { return }
              widget?.send(node.id, .zoom(by: by, at: CGPoint(x: g.startLocation.x / SIS.scale, y: g.startLocation.y / SIS.scale)))
            }
            .onEnded { _ in pinched = 1 })
      }
  }
}

/// A pan that begins along its axis alone, and that the page's scrolling waits on.
struct JotPan: UIGestureRecognizerRepresentable {
  let axis: Jot.Axis
  /// How tall what's dragged is.
  let tall: CGFloat
  /// How many times further across than down it goes to be sideways.
  var across: CGFloat = 1
  /// What scrolls sideways under the finger goes before it: a formula wider than its message.
  var yields = false
  /// Taller than this, it's a surface the page scrolls under, not a handle.
  nonisolated private static let handle: CGFloat = 176
  /// A finger rested this long on a surface means it, not the page.
  nonisolated private static let rest = 0.15
  var on = true
  let moved: (Jot.Phase, CGPoint, CGPoint, CGPoint) -> Void

  func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

  func makeUIGestureRecognizer(context: Context) -> Pan {
    let pan = Pan()
    pan.maximumNumberOfTouches = 1
    pan.delegate = context.coordinator
    return pan
  }

  func updateUIGestureRecognizer(_ pan: Pan, context: Context) {
    context.coordinator.axis = axis
    context.coordinator.across = across
    context.coordinator.yields = yields
    context.coordinator.surface = tall > Self.handle
    pan.isEnabled = on
  }

  func handleUIGestureRecognizerAction(_ pan: Pan, context: Context) {
    let at = context.converter.localLocation
    let by = context.converter.localTranslation ?? .zero
    let speed = context.converter.localVelocity ?? .zero
    switch pan.state {
    case .began: moved(.start, at, by, speed)
    case .changed: moved(.move, at, by, speed)
    case .ended: moved(.end, at, by, speed)
    case .cancelled, .failed: moved(.cancel, at, by, speed)
    default: break
    }
  }

  final class Pan: UIPanGestureRecognizer {
    /// When the finger came down.
    private(set) var down: TimeInterval = 0
    /// What it came down on.
    private weak var on: UIView?

    /// That's in something that scrolls sideways, and no other way.
    var overScroller: Bool {
      var up = on
      while let v = up, !(v is UIScrollView) { up = v.superview }
      guard let scroll = up as? UIScrollView else { return false }
      return scroll.contentSize.width > scroll.bounds.width + 1 && scroll.contentSize.height <= scroll.bounds.height + 1
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
      if numberOfTouches == 0 { (down, on) = (touches.first?.timestamp ?? 0, touches.first?.view) }
      super.touchesBegan(touches, with: event)
    }
  }

  final class Coordinator: NSObject, UIGestureRecognizerDelegate {
    var axis = Jot.Axis.both
    var across: CGFloat = 1
    var yields = false
    var surface = false

    func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
      guard let pan = recognizer as? Pan, let view = pan.view, !yields || !pan.overScroller else { return false }
      let by = pan.translation(in: view)
      let v = pan.velocity(in: view)
      let sideways = abs(by.x) + abs(v.x) / 50 > (abs(by.y) + abs(v.y) / 50) * across
      let meant = sideways || !surface || ProcessInfo.processInfo.systemUptime - pan.down > JotPan.rest
      switch axis {
      case .across: return sideways
      case .down: return !sideways && meant
      case .both: return meant
      }
    }

    /// The page scrolls only once this has said no.
    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
      other is UIPanGestureRecognizer && other.view is UIScrollView
    }
  }
}

// MARK: The keyboard

/// Keys as the web names them.
enum JotKeys {
  private static let named: [KeyEquivalent: String] = [
    .upArrow: "ArrowUp", .downArrow: "ArrowDown", .leftArrow: "ArrowLeft", .rightArrow: "ArrowRight", .home: "Home", .end: "End",
    .pageUp: "PageUp", .pageDown: "PageDown", .return: "Enter", .tab: "Tab", .escape: "Escape", .delete: "Backspace", .deleteForward: "Delete",
    .space: " ",
  ]

  static func name(_ key: KeyEquivalent) -> String { named[key] ?? String(key.character) }

  /// A key as UIKit tells it.
  static func name(_ key: UIKey) -> String {
    switch key.keyCode {
    case .keyboardUpArrow: "ArrowUp"
    case .keyboardDownArrow: "ArrowDown"
    case .keyboardLeftArrow: "ArrowLeft"
    case .keyboardRightArrow: "ArrowRight"
    case .keyboardHome: "Home"
    case .keyboardEnd: "End"
    case .keyboardPageUp: "PageUp"
    case .keyboardPageDown: "PageDown"
    case .keyboardReturnOrEnter, .keypadEnter: "Enter"
    case .keyboardTab: "Tab"
    case .keyboardEscape: "Escape"
    case .keyboardDeleteOrBackspace: "Backspace"
    case .keyboardDeleteForward: "Delete"
    default: key.charactersIgnoringModifiers
    }
  }

  static func mods(_ flags: UIKeyModifierFlags) -> EventModifiers {
    var mods: EventModifiers = []
    if flags.contains(.command) { mods.insert(.command) }
    if flags.contains(.control) { mods.insert(.control) }
    if flags.contains(.alternate) { mods.insert(.option) }
    if flags.contains(.shift) { mods.insert(.shift) }
    return mods
  }

  static func flags(_ mods: EventModifiers) -> UIKeyModifierFlags {
    var flags: UIKeyModifierFlags = []
    if mods.contains(.command) { flags.insert(.command) }
    if mods.contains(.control) { flags.insert(.control) }
    if mods.contains(.option) { flags.insert(.alternate) }
    if mods.contains(.shift) { flags.insert(.shift) }
    return flags
  }

  /// Whether a press is one `keys` names ("mod+a", "shift+Tab"), as it's written there.
  static func match(_ press: KeyPress, in keys: [String]) -> String? { match(name(press.key), press.modifiers, in: keys) }

  static func match(_ name: String, _ pressed: EventModifiers, in keys: [String]) -> String? {
    keys.first { written in
      let (mods, key) = read(written)
      guard key.lowercased() == name.lowercased() || (key == "Space" && name == " ") else { return false }
      var held = pressed.intersection([.command, .control, .option, .shift])
      // A letter typed with Shift is that letter.
      if key.count == 1, key != key.lowercased() || !key.first!.isLetter { held.remove(.shift) }
      return held == mods
    }
  }

  static func read(_ written: String) -> (EventModifiers, String) {
    // "mod++" is the plus key.
    var parts = written.components(separatedBy: "+")
    if written.hasSuffix("++") || written == "+" { parts = parts.dropLast(2) + ["+"] }
    var mods: EventModifiers = []
    for mod in parts.dropLast() {
      switch mod.lowercased() {
      case "mod", "meta", "cmd": mods.insert(.command)
      case "ctrl", "control": mods.insert(.control)
      case "alt", "option": mods.insert(.option)
      case "shift": mods.insert(.shift)
      default: break
      }
    }
    return (mods, parts.last ?? "")
  }

  static func equivalent(_ key: String) -> KeyEquivalent? {
    if let known = named.first(where: { $0.value.lowercased() == key.lowercased() }) { return known.key }
    if key.lowercased() == "space" { return .space }
    return key.count == 1 ? KeyEquivalent(Character(key.lowercased())) : nil
  }
}

/// A stop for an attached keyboard, and the keys it (or what's in it) hears.
private struct JotKeyboard: ViewModifier {
  let node: JotNode
  @Binding var focused: Bool
  @Environment(\.jot) private var widget
  @FocusState private var here: Bool

  func body(content: Content) -> some View {
    let on = node.own.on
    content
      .when(on.focus != nil && !node.own.isField) { view in
        view.focusable().focused($here)
          .onChange(of: here) { _, now in
            focused = now
            if now { widget?.focused.insert(node.id) } else { widget?.focused.remove(node.id) }
            widget?.send(node.id, .focus(now))
          }
          .onChange(of: node.asked, initial: true) { _, asked in
            if asked?.what == .focus, widget?.take(asked) == true { here = true }
          }
      }
      .onKeyPress(phases: [.down, .repeat]) { press in
        if let key = JotKeys.match(press, in: on.keys) {
          widget?.send(node.id, .key(key))
          return .handled
        }
        if on.press, here, press.phase == .down, press.modifiers.isEmpty, press.key == .return || press.key == .space {
          widget?.send(node.id, .press())
          return .handled
        }
        if on.letters, press.modifiers.isSubset(of: .shift), let c = press.characters.first, press.characters.count == 1, c.isLetter || c.isNumber {
          widget?.send(node.id, .key(String(c)))
          return .handled
        }
        return .ignored
      }
  }
}

/// A widget's shortcuts on an attached keyboard: heard while the focus is in it, or it has the whole
/// screen, and once a press, however long it's held.
struct JotShortcuts: ViewModifier {
  let widget: DrawnWidget?
  let whole: Bool

  func body(content: Content) -> some View {
    content
      .onKeyPress(phases: .down) { press in widget?.shortcut(JotKeys.name(press.key), press.modifiers) == true ? .handled : .ignored }
      .when(whole) { $0.background { Ears(widget: widget).accessibilityHidden(true) } }
  }
}

/// Hears an attached keyboard for a widget that has the whole screen, with the focus nowhere in it:
/// the first responder whenever nothing else is. SwiftUI's own focus waits for a keyboard to move it.
struct Ears: UIViewRepresentable {
  weak var widget: DrawnWidget?

  func makeUIView(context: Context) -> Ear { Ear() }
  func updateUIView(_ view: Ear, context: Context) { view.widget = widget }

  final class Ear: UIView {
    weak var widget: DrawnWidget?

    override var canBecomeFirstResponder: Bool { true }

    override func didMoveToWindow() {
      super.didMoveToWindow()
      if window != nil { listen(after: 0) }
    }

    override func resignFirstResponder() -> Bool {
      let gone = super.resignFirstResponder()
      if gone { listen(after: 150) }
      return gone
    }

    /// Takes the keys once nothing has them, asked again while something does (a field being typed in).
    private func listen(after ms: Int) {
      Task { [weak self] in
        var wait = ms
        while true {
          try? await Task.sleep(for: .milliseconds(wait))
          guard let self, let window = self.window, !self.isFirstResponder else { return }
          // What holds it all, the hosting view, has them for nobody.
          let theirs = Self.first(in: window).map { !self.isDescendant(of: $0) } ?? false
          if self.widget?.focused.isEmpty != false, !theirs { _ = self.becomeFirstResponder() }
          wait = 300
        }
      }
    }

    /// What has the keys in a view.
    static func first(in view: UIView) -> UIView? {
      if view.isFirstResponder { return view }
      for kid in view.subviews { if let found = first(in: kid) { return found } }
      return nil
    }

    #if DEBUG
      /// A test's ear on every press that gets here.
      static var pressed: ((String) -> Void)?
    #endif

    /// The last shortcut that came as a command: the same press isn't heard again as a key.
    private var commanded = (name: "", at: Date.distantPast)

    /// Those with ⌘, ⌃ or ⌥, which the system hands out as commands.
    override var keyCommands: [UIKeyCommand]? {
      (widget?.shortcuts ?? []).compactMap { written in
        let (mods, key) = JotKeys.read(written)
        guard key.count == 1, !mods.isDisjoint(with: [.command, .control, .option]) else { return nil }
        let command = UIKeyCommand(input: key.lowercased(), modifierFlags: JotKeys.flags(mods), action: #selector(command(_:)))
        command.wantsPriorityOverSystemBehavior = true
        return command
      }
    }

    @objc private func command(_ command: UIKeyCommand) {
      let name = command.input ?? ""
      #if DEBUG
        Self.pressed?("command \(name) \(command.modifierFlags.rawValue)")
      #endif
      commanded = (name, Date())
      _ = widget?.shortcut(name, JotKeys.mods(command.modifierFlags))
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
      #if DEBUG
        Self.pressed?(
          presses.map { $0.key.map { "\(JotKeys.name($0)) \($0.modifierFlags.rawValue)" } ?? "no key" }.joined(separator: ", ")
            + " of \(event?.modifierFlags.rawValue ?? 0)")
      #endif
      let left = presses.filter { press in
        guard let key = press.key else { return true }
        let name = JotKeys.name(key)
        if commanded.name == name.lowercased(), Date().timeIntervalSince(commanded.at) < 0.1 { return false }
        return widget?.shortcut(name, JotKeys.mods(key.modifierFlags.union(event?.modifierFlags ?? []))) != true
      }
      if !left.isEmpty { super.pressesBegan(left, with: event) }
    }
  }
}

// MARK: A press outside

/// Told `Dismiss` on a press anywhere outside it, or Escape.
struct JotCloses: ViewModifier {
  let node: JotNode
  @Environment(\.jot) private var widget

  func body(content: Content) -> some View {
    content
      .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { widget?.hands.closing(node.id, $0) }
      .onDisappear { widget?.hands.closing(node.id, nil) }
      .background { OutsideTap(id: node.id, widget: widget).frame(width: 0, height: 0) }
      .background {
        Button("") { if widget?.hands.closes.last?.id == node.id { widget?.send(node.id, .dismiss) } }
          .keyboardShortcut(.escape, modifiers: []).opacity(0).frame(width: 0, height: 0).accessibilityHidden(true)
      }
      .accessibilityAction(.escape) { widget?.send(node.id, .dismiss) }
  }
}

/// Watches the window's taps, taking none from what they land on.
private struct OutsideTap: UIViewRepresentable {
  let id: String
  weak var widget: DrawnWidget?

  func makeUIView(context: Context) -> Watcher { Watcher() }

  func updateUIView(_ view: Watcher, context: Context) {
    view.tapped = { [weak widget] at in
      guard let widget, let last = widget.hands.closes.last, last.id == id, !last.frame.contains(at) else { return }
      widget.send(id, .dismiss)
    }
  }

  final class Watcher: UIView, UIGestureRecognizerDelegate {
    var tapped: (CGPoint) -> Void = { _ in }
    private var tap: UITapGestureRecognizer?

    override func didMoveToWindow() {
      super.didMoveToWindow()
      if let tap { tap.view?.removeGestureRecognizer(tap) }
      tap = nil
      guard let window else { return }
      let tap = UITapGestureRecognizer(target: self, action: #selector(took(_:)))
      tap.cancelsTouchesInView = false
      tap.delegate = self
      window.addGestureRecognizer(tap)
      self.tap = tap
    }

    override func willMove(toWindow new: UIWindow?) {
      if new == nil, let tap { tap.view?.removeGestureRecognizer(tap) }
      super.willMove(toWindow: new)
    }

    @objc private func took(_ tap: UITapGestureRecognizer) { tapped(tap.location(in: nil)) }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
  }
}

// MARK: Coming into sight

/// Brings its view into sight in whatever scrolls it when the widget asks: every scroll view round
/// it, the chat's among them.
struct JotReveal: UIViewRepresentable {
  let number: Int

  func makeUIView(context: Context) -> UIView {
    let view = UIView()
    view.isUserInteractionEnabled = false
    return view
  }

  func updateUIView(_ view: UIView, context: Context) {
    guard context.coordinator.shown != number else { return }
    context.coordinator.shown = number
    Task { @MainActor in
      var up = view.superview
      while let v = up {
        if let scroll = v as? UIScrollView { scroll.scrollRectToVisible(view.convert(view.bounds, to: scroll).insetBy(dx: 0, dy: -8), animated: true) }
        up = v.superview
      }
    }
  }

  func makeCoordinator() -> Shown { Shown() }
  final class Shown { var shown = 0 }
}

// MARK: Files

/// Files picked for it (a press opens the picker, unless its press is its own), or dropped on it.
/// Only what they are is told: their name, size and type.
private struct JotFiles: ViewModifier {
  let node: JotNode
  @Environment(\.jot) private var widget
  @State private var picking = false

  func body(content: Content) -> some View {
    let files = node.own.on.files
    content
      .when(!node.own.on.press) { view in
        view.contentShape(.rect).onTapGesture { picking = true }.accessibilityAddTraits(.isButton)
      }
      .fileImporter(isPresented: $picking, allowedContentTypes: Accepts.types(files?.accept ?? ""), allowsMultipleSelection: files?.many == true) { got in
        if case .success(let urls) = got { told(urls) }
      }
      .dropDestination(for: URL.self) { urls, _ in
        told(files?.many == true ? urls : Array(urls.prefix(1)))
        return !urls.isEmpty
      }
  }

  private func told(_ urls: [URL]) {
    let files = urls.map { url -> Jot.Dropped in
      let open = url.startAccessingSecurityScopedResource()
      defer { if open { url.stopAccessingSecurityScopedResource() } }
      let known = try? url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey])
      return Jot.Dropped(name: url.lastPathComponent, size: Double(known?.fileSize ?? 0), type: known?.contentType?.preferredMIMEType ?? "")
    }
    if !files.isEmpty { widget?.send(node.id, .files(files)) }
  }
}
