import SwiftUI
import UIKit

// Lists put in order by hand, and items picked with a rectangle.

/// An item lifted out of its list: drawn over the widget, where the finger has it.
struct JotLifted: Equatable {
  let node: JotNode
  let size: CGSize
  var at: CGPoint
  static func == (a: Self, b: Self) -> Bool { a.node === b.node && a.at == b.at && a.size == b.size }
}

/// An item of a list: where it is, and standing aside for one held over its list.
struct JotItem: ViewModifier {
  let node: JotNode
  @Environment(\.jot) private var widget

  func body(content: Content) -> some View {
    content
      .background { if node.lit { SIS.selected } }
      .opacity(node.held ? 0 : 1)
      .offset(node.shift)
      .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(JotHands.space)) } action: { widget?.hands.items[node.id] = $0 }
      .onDisappear { widget?.hands.items[node.id] = nil }
      .when(node.parent?.own.on.sort != nil) { view in
        view
          .accessibilityAction(named: "Move up") { move(-1) }
          .accessibilityAction(named: "Move down") { move(1) }
          .when(node.parent?.own.on.sort?.nest == true) { $0.accessibilityAction(named: "Put in the one above") { nest() } }
      }
  }

  private func nest() {
    guard let list = node.parent, let at = list.kids.firstIndex(where: { $0 === node }),
      let above = list.kids[..<at].last(where: { !$0.own.on.item.isEmpty })
    else { return }
    widget?.send(list.id, .into(item: node.own.on.item, from: list.id, into: above.own.on.item))
  }

  private func move(_ by: Int) {
    guard let list = node.parent else { return }
    let items = list.kids.filter { !$0.own.on.item.isEmpty }
    guard let at = items.firstIndex(where: { $0 === node }), items.indices.contains(at + by) else { return }
    widget?.send(list.id, .moved(item: node.own.on.item, from: list.id, index: at + by))
  }
}

/// A list whose items a long press lifts and a finger moves, here or to another list of its group.
struct JotSorts: ViewModifier {
  let node: JotNode
  @Environment(\.jot) private var widget
  @State private var sorter = Sorter()
  @State private var probe = Probe()

  func body(content: Content) -> some View {
    content
      .background { ProbeView(probe: probe) }
      .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(JotHands.space)) } action: { frame in
        guard let sort = node.own.on.sort else { return }
        widget?.hands.lists[node.id] = JotHands.List(node: node, sort: sort, frame: frame, probe: probe.view)
      }
      .onDisappear { widget?.hands.lists[node.id] = nil }
      .gesture(
        JotLongPress { phase, at, recognizer in
          guard let widget else { return false }
          switch phase {
          case .start: return sorter.lift(at, in: node, widget, recognizer, probe.view)
          case .move: sorter.move(at)
          case .end: sorter.drop()
          case .cancel: sorter.away()
          }
          return true
        })
  }
}

@MainActor final class Probe { weak var view: UIView? }

/// A UIKit view as big as what it's behind, to find what scrolls it.
struct ProbeView: UIViewRepresentable {
  let probe: Probe
  func makeUIView(context: Context) -> UIView {
    let view = UIView()
    view.isUserInteractionEnabled = false
    probe.view = view
    return view
  }
  func updateUIView(_ view: UIView, context: Context) { probe.view = view }
}

/// A finger held a moment, then moved, told in the widget's own space. `act` says of its start
/// whether there's something under it to take.
struct JotLongPress: UIGestureRecognizerRepresentable {
  var after: TimeInterval = 0.35
  let act: (Jot.Phase, CGPoint, UIGestureRecognizer) -> Bool

  func makeUIGestureRecognizer(context: Context) -> UILongPressGestureRecognizer {
    let press = UILongPressGestureRecognizer()
    press.minimumPressDuration = after
    return press
  }

  func handleUIGestureRecognizerAction(_ press: UILongPressGestureRecognizer, context: Context) {
    let at = context.converter.location(in: .named(JotHands.space))
    switch press.state {
    case .began:
      if !act(.start, at, press) {
        // Nothing of its under the finger.
        press.isEnabled = false
        press.isEnabled = true
      }
    case .changed: _ = act(.move, at, press)
    case .ended: _ = act(.end, at, press)
    case .cancelled, .failed: _ = act(.cancel, at, press)
    default: break
    }
  }
}

/// Moves one lifted item: which list and place it's over, the rest standing aside, what scrolls it
/// scrolling as it nears an edge.
@MainActor final class Sorter {
  private weak var widget: DrawnWidget?
  private var item: JotNode?
  private var from: JotNode?
  private var over: JotNode?
  private var index = 0
  private var start = 0
  /// From the finger to the item's top left.
  private var grip = CGSize.zero
  private var finger = CGPoint.zero
  private var link: CADisplayLink?
  private weak var press: UIGestureRecognizer?
  private weak var probe: UIView?
  private var moved: Set<ObjectIdentifier> = []
  private var shifted: [JotNode] = []
  /// The item it's over the middle of, in a list whose items go in one another.
  private var into: JotNode?

  private static func items(_ list: JotNode) -> [JotNode] { list.kids.filter { !$0.own.on.item.isEmpty } }

  func lift(_ at: CGPoint, in list: JotNode, _ widget: DrawnWidget, _ press: UIGestureRecognizer, _ probe: UIView?) -> Bool {
    guard widget.lifted == nil,
      let (n, node) = Self.items(list).enumerated().first(where: { widget.hands.items[$1.id]?.contains(at) == true }),
      !node.own.said.off, let frame = widget.hands.items[node.id]
    else { return false }
    self.widget = widget
    self.press = press
    self.probe = probe
    (item, from, over, index, start) = (node, list, list, n, n)
    finger = at
    grip = CGSize(width: frame.minX - at.x, height: frame.minY - at.y)
    node.held = true
    widget.lifted = JotLifted(node: node, size: frame.size, at: frame.origin)
    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    let link = CADisplayLink(target: self, selector: #selector(scroll))
    link.add(to: .main, forMode: .common)
    self.link = link
    return true
  }

  func move(_ at: CGPoint) {
    guard let widget, let item, let from, let sort = from.own.on.sort else { return }
    finger = at
    let hands = widget.hands
    var origin = CGPoint(x: at.x + grip.width, y: at.y + grip.height)
    let home = hands.items[item.id] ?? .zero
    // A list alone on one axis keeps its items on it.
    if sort.group.isEmpty {
      if sort.axis == .down { origin.x = home.minX }
      if sort.axis == .across { origin.y = home.minY }
    }
    widget.lifted?.at = origin
    let size = widget.lifted?.size ?? home.size
    let middle = CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)
    if !sort.group.isEmpty {
      let near = hands.lists.values.filter { $0.sort.group == sort.group && $0.frame.insetBy(dx: -8, dy: -24).contains(at) }
      if let list = near.min(by: { Self.away($0.frame, at) < Self.away($1.frame, at) })?.node { over = list }
    }
    guard let over else { return }
    let rest = Self.items(over).filter { $0 !== item }
    let axis = over.own.on.sort?.axis ?? .down
    if over.own.on.sort?.nest == true {
      let under = rest.first { other in
        guard let f = hands.items[other.id] else { return false }
        let down = f.insetBy(dx: 0, dy: f.height / 4)
        let across = f.insetBy(dx: f.width / 4, dy: 0)
        return switch axis {
        case .down: down.minY <= middle.y && middle.y <= down.maxY
        case .across: across.minX <= middle.x && middle.x <= across.maxX
        case .both: down.intersection(across).contains(middle)
        }
      }
      if under !== into {
        into?.lit = false
        under?.lit = true
        into = under
        if under != nil { UISelectionFeedbackGenerator().selectionChanged() }
      }
      if under != nil {
        withAnimation(UIAccessibility.isReduceMotionEnabled ? nil : SIS.change) { for node in shifted { node.shift = .zero } }
        shifted = []
        return
      }
    }
    let next = rest.count { other in
      guard let f = hands.items[other.id] else { return false }
      switch axis {
      case .down: return f.midY < middle.y
      case .across: return f.midX < middle.x
      case .both: return f.maxY < middle.y || (f.minY <= middle.y && f.midX < middle.x)
      }
    }
    guard next != index || shifted.isEmpty || !moved.contains(ObjectIdentifier(over)) else { return }
    if next != index { UISelectionFeedbackGenerator().selectionChanged() }
    index = next
    moved = [ObjectIdentifier(over)]
    aside(size)
  }

  private static func away(_ f: CGRect, _ p: CGPoint) -> CGFloat { hypot(f.midX - p.x, f.midY - p.y) }

  /// Everything where it would be with the item dropped here.
  private func aside(_ size: CGSize) {
    guard let widget, let item, let from, let over else { return }
    let hands = widget.hands
    var next: [(JotNode, CGSize)] = []
    func place(_ list: JotNode, with held: Int?) {
      let all = Self.items(list)
      let frames = all.map { hands.items[$0.id] ?? .zero }
      var order = all.filter { $0 !== item }
      if let held { order.insert(item, at: min(held, order.count)) }
      let axis = list.own.on.sort?.axis ?? .down
      if axis == .both {
        for (slot, node) in order.enumerated() where node !== item && slot < frames.count {
          let own = hands.items[node.id] ?? .zero
          next.append((node, CGSize(width: frames[slot].minX - own.minX, height: frames[slot].minY - own.minY)))
        }
        return
      }
      guard let first = frames.first else { return }
      let down = axis == .down
      var gap: CGFloat = 0
      if frames.count > 1 { gap = down ? frames[1].minY - frames[0].maxY : frames[1].minX - frames[0].maxX }
      var at = down ? first.minY : first.minX
      for node in order {
        let own = node === item ? CGRect(origin: .zero, size: size) : hands.items[node.id] ?? .zero
        if node !== item { next.append((node, down ? CGSize(width: 0, height: at - own.minY) : CGSize(width: at - own.minX, height: 0))) }
        at += (down ? own.height : own.width) + gap
      }
    }
    place(over, with: index)
    if from !== over { place(from, with: nil) }
    let staying = Set(next.map { ObjectIdentifier($0.0) })
    let back = shifted.filter { !staying.contains(ObjectIdentifier($0)) }
    withAnimation(UIAccessibility.isReduceMotionEnabled ? nil : SIS.change) {
      for node in back { node.shift = .zero }
      for (node, by) in next { node.shift = by }
    }
    shifted = next.map(\.0)
  }

  func drop() {
    guard let widget, let item, let from, let over else { return away() }
    if let into {
      widget.send(over.id, .into(item: item.own.on.item, from: from.id, into: into.own.on.item))
    } else if from !== over || index != start {
      widget.send(over.id, .moved(item: item.own.on.item, from: from.id, index: index))
    }
    clear()
  }

  func away() { clear() }

  private func clear() {
    link?.invalidate()
    link = nil
    for node in shifted { node.shift = .zero }
    shifted = []
    moved = []
    into?.lit = false
    into = nil
    item?.held = false
    widget?.lifted = nil
    (item, from, over) = (nil, nil, nil)
  }

  /// Near the edge of what scrolls it, it scrolls, faster the nearer.
  @objc private func scroll() {
    guard let press, let probe, let window = probe.window, widget?.lifted != nil else { return }
    let at = press.location(in: window)
    var up: UIView? = over.flatMap { widget?.hands.lists[$0.id]?.probe } ?? probe
    while let v = up {
      if let view = v as? UIScrollView, view.isScrollEnabled, view.contentSize.height > view.bounds.height + 1 || view.contentSize.width > view.bounds.width + 1 {
        let box = view.convert(view.bounds, to: window).inset(by: view.adjustedContentInset)
        func pace(_ v: CGFloat, _ low: CGFloat, _ high: CGFloat) -> CGFloat {
          let edge: CGFloat = 48
          if v < low + edge { return -min(1, (low + edge - v) / edge) * 10 }
          if v > high - edge { return min(1, (v - high + edge) / edge) * 10 }
          return 0
        }
        let down = view.contentSize.height > view.bounds.height + 1 ? pace(at.y, box.minY, box.maxY) : 0
        let across = view.contentSize.width > view.bounds.width + 1 ? pace(at.x, box.minX, box.maxX) : 0
        var to = view.contentOffset
        let inset = view.adjustedContentInset
        to.y = max(-inset.top, min(max(-inset.top, view.contentSize.height - view.bounds.height + inset.bottom), to.y + down))
        to.x = max(-inset.left, min(max(-inset.left, view.contentSize.width - view.bounds.width + inset.right), to.x + across))
        if to != view.contentOffset {
          view.contentOffset = to
          // The finger is over somewhere else on the widget now.
          if let list = from.flatMap({ widget?.hands.lists[$0.id] }) {
            let on = press.location(in: probe)
            move(CGPoint(x: list.frame.minX + on.x, y: list.frame.minY + on.y))
          }
          return
        }
      }
      up = v.superview
    }
  }
}

/// A rectangle drawn from empty room, after a moment's hold so the page still scrolls, picks the
/// items it touches.
struct JotLasso: ViewModifier {
  let node: JotNode
  @Environment(\.jot) private var widget
  @State private var from: CGPoint?
  @State private var rect: CGRect?
  @State private var origin = CGPoint.zero
  @State private var last: [String]?

  func body(content: Content) -> some View {
    content
      .contentShape(.rect)
      .onGeometryChange(for: CGPoint.self) { $0.frame(in: .named(JotHands.space)).origin } action: { origin = $0 }
      .overlay(alignment: .topLeading) {
        if let rect {
          Rectangle().fill(SIS.ink.opacity(0.08)).overlay(Rectangle().strokeBorder(SIS.ink2, lineWidth: SIS.line))
            .frame(width: rect.width, height: rect.height)
            .offset(x: rect.minX - origin.x, y: rect.minY - origin.y)
            .allowsHitTesting(false)
        }
      }
      .gesture(
        JotLongPress(after: 0.25) { phase, at, _ in
          guard let widget else { return false }
          switch phase {
          case .start:
            guard !items.contains(where: { widget.hands.items[$0.id]?.contains(at) == true }) else { return false }
            from = at
            last = nil
            UISelectionFeedbackGenerator().selectionChanged()
          case .move:
            guard let from else { return true }
            let box = CGRect(x: min(from.x, at.x), y: min(from.y, at.y), width: abs(at.x - from.x), height: abs(at.y - from.y))
            rect = box
            let touched = items.filter { widget.hands.items[$0.id]?.intersects(box) == true }.map(\.own.on.item)
            if touched != last {
              last = touched
              widget.send(node.id, .lasso(touched, add: false))
            }
          case .end, .cancel:
            from = nil
            rect = nil
          }
          return true
        })
  }

  /// Every item in it, however deep.
  private var items: [JotNode] {
    var found: [JotNode] = []
    for kid in node.kids { kid.walk { if !$0.own.on.item.isEmpty { found.append($0) } } }
    return found
  }
}
