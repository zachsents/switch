import Observation
import SwiftUI

/// One of a widget's views, as SwiftUI watches it: it stays the same object while its id does, and
/// says it changed only when it did, so what a tick or a press changes is all that's drawn again.
@MainActor @Observable final class JotNode: Identifiable {
  nonisolated let id: String
  private(set) var own: Jot.Own
  private(set) var kids: [JotNode]
  /// Something in it takes a press of its own.
  private(set) var acts: Bool
  /// Where it stands aside for an item held over its list.
  var shift = CGSize.zero
  /// It's the item held: drawn at the finger, not here.
  var held = false
  /// The item held goes in it if it's dropped now.
  var lit = false
  /// Width over height it draws itself at, whatever its style says: a live tab's own.
  var shape: CGFloat?
  /// What the widget last asked of it (the keyboard, to come into sight, to go to its end).
  fileprivate(set) var asked: DrawnWidget.Asked?
  @ObservationIgnored private(set) weak var parent: JotNode?

  init(_ view: Jot.View) {
    id = view.id
    own = view.own
    kids = view.kids.map(JotNode.init)
    acts = false
    acts = kids.contains(where: \.pressable)
    for kid in kids { kid.parent = self }
  }

  /// The same view in the next tree.
  func take(_ view: Jot.View) {
    if own != view.own { own = view.own }
    defer {
      let now = kids.contains(where: \.pressable)
      if now != acts { acts = now }
    }
    guard !(kids.isEmpty && view.kids.isEmpty) else { return }
    var held = Dictionary(kids.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    let next = view.kids.map { kid -> JotNode in
      if let same = held.removeValue(forKey: kid.id) {
        same.take(kid)
        return same
      }
      let made = JotNode(kid)
      made.parent = self
      return made
    }
    if next.count != kids.count || !zip(next, kids).allSatisfy({ $0 === $1 }) { kids = next }
  }

  /// It takes a press, or something in it does.
  private var pressable: Bool {
    if acts || own.on.press || own.on.double || own.on.hold != nil || own.on.drag != nil || own.on.files != nil || own.on.sort != nil { return true }
    return switch own.part {
    case .key, .toggle, .check, .slider, .segmented, .select, .field, .when, .wheel, .popup, .menu, .swipe, .pager, .feed, .model, .video,
      .audio, .canvas, .shader, .html, .widget, .row, .pick, .tick, .entry, .diff, .gallery, .chart, .scroll:
      true
    case .text(let text): text.select || text.runs.contains { $0.href != nil }
    default: false
    }
  }

  /// It and everything in it, in the order they're drawn.
  func walk(_ see: (JotNode) -> Void) {
    see(self)
    for kid in kids { kid.walk(see) }
  }

  func find(_ id: String) -> JotNode? {
    if self.id == id { return self }
    for kid in kids { if let found = kid.find(id) { return found } }
    return nil
  }
}

/// A widget in Jot as the phone holds it: its engine, its tree as SwiftUI watches it, and the clock
/// it asks for. What happens to a view goes to `send`; what the engine asks back that only the host
/// can do (a call, an address) goes to `perform`, and what the view can (the keyboard, a scroll) is
/// left in `asked` for it.
@MainActor @Observable final class DrawnWidget: Identifiable {
  /// Something for one of its views to do, once: numbered, so the same thing asked again is done again.
  struct Asked: Equatable {
    enum What { case focus, reveal, end }
    let what: What
    let number: Int
  }

  /// Its place among the host's surfaces: `<app>/<name>`, a placement's id, a chat line's.
  nonisolated let key: String
  /// A name nothing else has: what its calls are named from, and how it knows its own state's event.
  @ObservationIgnored let me: String
  /// The extension it's of: whose tools it calls.
  nonisolated var app: String { key.split(separator: "/").first.map(String.init) ?? "" }
  private(set) var root: JotNode?
  /// Nothing in it to show: an empty state, in a column.
  private(set) var empty = false
  private(set) var meta = Jot.Meta()
  /// Where its lists, items and what a press outside puts away are, for the hands on them.
  @ObservationIgnored let hands = JotHands()
  /// What it asked of a view that isn't drawn yet.
  @ObservationIgnored private var waiting: [String: Asked.What] = [:]
  @ObservationIgnored var perform: (Jot.Effect) -> Void = { _ in }
  /// It's on screen again.
  @ObservationIgnored var sighted: () -> Void = {}
  /// Opens an address as the page it's drawn in does.
  @ObservationIgnored var opens: ((URL) -> Void)?
  /// Another widget it opened over itself.
  var window: Window?
  /// When it was last on screen.
  @ObservationIgnored private(set) var seen = Date()

  struct Window: Identifiable, Equatable {
    let app: String
    let name: String
    let input: JSON
    var id: String { "\(app)/\(name) \(input.text)" }
  }

  /// Drawn somewhere now.
  var isDrawn: Bool { drawn > 0 }
  @ObservationIgnored private var engine: JotEngine
  @ObservationIgnored private var env: Jot.Env
  @ObservationIgnored private var rev: UInt64?
  @ObservationIgnored private var number = 0
  @ObservationIgnored private var taken: Set<Int> = []
  /// The item a finger has lifted out of its list, drawn over the widget where the finger is.
  var lifted: JotLifted?
  /// Its views with the keyboard's focus, and the one of them that's a field.
  @ObservationIgnored var focused: Set<String> = []
  @ObservationIgnored var typing: String?
  /// When it last said it wants a tick.
  @ObservationIgnored private var woken: Double?
  @ObservationIgnored private var clock: Task<Void, Never>?
  /// How many places draw it: it ticks only while one does.
  @ObservationIgnored private var drawn = 0
  /// When the last of them went.
  @ObservationIgnored private var left = 0.0

  init(key: String, env: Jot.Env) {
    self.key = key
    self.env = env
    me = env.me
    engine = JotEngine(env)
  }

  #if DEBUG
    /// A tree on its own, no engine's: a sample, or a test's.
    init(sample: Jot.View) {
      key = "sample"
      env = Jot.Env(me: "sample")
      me = "sample"
      engine = JotEngine(env)
      root = JotNode(sample)
      kept = true
    }

    /// Its tree is the one it was given, whatever its engine, which has none, says.
    @ObservationIgnored private var kept = false
  #endif

  // MARK: In

  func load(_ messages: Data) { after(engine.load(messages)) }
  func state(_ values: JSON) { after(engine.state(values)) }
  func settled(_ call: String, _ got: Result<JSON, JotEngine.Failure>) { after(engine.settled(call, got)) }
  func answered(_ call: String, yes: Bool, why: String) { after(engine.answered(call, yes: yes, why: why)) }

  func fixing(_ node: String, _ on: Bool) {
    engine.fixing(node, on)
    after([])
  }

  /// Something happened to a view.
  func send(_ view: String, _ event: Jot.Event) {
    #if DEBUG
      heard?(view, event)
    #endif
    after(engine.event(view, event))
  }

  #if DEBUG
    /// A test's ear on every event.
    @ObservationIgnored var heard: ((String, Jot.Event) -> Void)?
  #endif

  /// The room it has, the look it's drawn in, whether motion is reduced.
  func room(_ change: (inout Jot.Env) -> Void) {
    var next = env
    change(&next)
    guard next != env else { return }
    env = next
    engine.env = next
    after([])
  }

  func canvas(_ view: String, _ frame: Jot.Frame) -> Jot.Drawing? {
    defer { ran() }
    return engine.canvas(view, frame)
  }

  func shader(_ view: String, _ frame: Jot.Frame) -> [Float] {
    defer { ran() }
    return engine.shader(view, frame)
  }

  /// A script drew: it may have changed the tree, or asked to be woken.
  private func ran() { if engine.rev != rev || engine.wake != woken { after([]) } }

  // MARK: Out

  private func after(_ effects: [Jot.Effect]) {
    #if DEBUG
      if kept { return }
    #endif
    let now = engine.rev
    if now != rev {
      do {
        let view = try engine.view()
        if let root, root.id == view.id { root.take(view) } else { root = JotNode(view) }
        rev = now
      } catch {
        Crashes.shared.failed("widget", "A widget's drawing didn't read", "\(key): \(Self.place(error))")
      }
      let nothing = engine.empty
      if nothing != empty { empty = nothing }
      let said = engine.meta
      if said != meta { meta = said }
    }
    for effect in effects { done(effect) }
    for (view, what) in waiting { if ask(view, what) { waiting[view] = nil } }
    wind()
  }

  /// Where a tree didn't read, by its fields' names: never what's in them, which a person may have typed.
  static func place(_ error: any Error) -> String {
    let at: DecodingError.Context? =
      switch error as? DecodingError {
      case .typeMismatch(_, let c), .valueNotFound(_, let c), .keyNotFound(_, let c), .dataCorrupted(let c): c
      default: nil
      }
    return at.map { $0.codingPath.map(\.stringValue).joined(separator: ".") } ?? "\(type(of: error))"
  }

  /// Every shortcut in it, as it's written.
  var shortcuts: [String] {
    var all: [String] = []
    root?.walk { all += $0.own.on.shortcut.split(separator: " ").map(String.init) }
    return all
  }

  /// Presses what a key on an attached keyboard is a `shortcut` of; false when it's none's.
  func shortcut(_ name: String, _ mods: EventModifiers) -> Bool {
    // While a field has the keyboard, what writes is the field's.
    if typing != nil, mods.isDisjoint(with: [.command, .control, .option]), name != "Escape" { return false }
    func find(_ node: JotNode) -> JotNode? {
      let own = node.own
      if own.said.off || own.busy { return nil }
      if !own.on.shortcut.isEmpty, JotKeys.match(name, mods, in: own.on.shortcut.split(separator: " ").map(String.init)) != nil { return node }
      let kids: [JotNode] =
        switch own.part {
        case .popup(let popup) where !popup.open: Array(node.kids.prefix(1))
        case .modal(let modal) where !modal.open: []
        default: node.kids
        }
      for kid in kids { if let found = find(kid) { return found } }
      return nil
    }
    guard let node = root.flatMap(find) else { return false }
    send(node.id, .press())
    return true
  }

  /// Asks it of the view; false when it isn't drawn.
  private func ask(_ view: String, _ what: Asked.What) -> Bool {
    guard let node = root?.find(view) else { return false }
    number += 1
    node.asked = Asked(what: what, number: number)
    return true
  }

  /// Whether what's asked is still to do; the view that asks does it.
  func take(_ asked: Asked?) -> Bool {
    guard let asked else { return false }
    return taken.insert(asked.number).inserted
  }

  private func done(_ effect: Jot.Effect) {
    switch effect {
    case .focus(let view): if !ask(view, .focus) { waiting[view] = .focus }
    case .reveal(let view): if !ask(view, .reveal) { waiting[view] = .reveal }
    case .end(let view): if !ask(view, .end) { waiting[view] = .end }
    case .open(let href):
      guard let url = Blobs.resolve(href) else { return }
      if let opens { opens(url) } else { UIApplication.shared.open(url) }
    case .widget(let widget, let input):
      let parts = widget.split(separator: "/", maxSplits: 1).map(String.init)
      // One name alone is a view beside it.
      window = parts.count == 2 ? Window(app: parts[0], name: parts[1], input: input) : Window(app: app, name: widget, input: input)
    case .copy(let text): UIPasteboard.general.string = text
    case .say(let text, let now):
      var words = AttributedString(text)
      words.accessibilitySpeechAnnouncementPriority = now ? .high : .default
      AccessibilityNotification.Announcement(words).post()
    default: perform(effect)
    }
  }

  // MARK: Its clock

  func appeared() {
    drawn += 1
    guard drawn == 1 else { return }
    after(engine.tick(Self.now))
    sighted()
  }

  func gone() {
    drawn = max(0, drawn - 1)
    if drawn == 0 {
      seen = Date()
      left = Self.now
      wind()
    }
  }

  private static var now: Double { Date().timeIntervalSince1970 * 1000 }

  /// Asleep until it next wants a tick.
  private func wind() {
    clock?.cancel()
    clock = nil
    woken = engine.wake
    // Out of sight, only what it held a moment to send together (words typed in a live tab) still goes.
    guard let at = woken, drawn > 0 || at < left + 500 else { return }
    clock = Task { [weak self] in
      try? await Task.sleep(for: .milliseconds(max(8, at - Self.now)))
      guard !Task.isCancelled, let self else { return }
      self.after(self.engine.tick(Self.now))
    }
  }
}
