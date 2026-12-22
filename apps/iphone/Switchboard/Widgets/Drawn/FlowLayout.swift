import SwiftUI

/// A view's box as its parent's layout reads it: `JotView` puts its style here.
nonisolated struct JotBox: LayoutValueKey {
  static let defaultValue = Jot.Style()
}

/// How the engine's trees are laid: kids along a line as CSS's flexbox lays them (`Flow`), one over
/// another (`Over`), or one leaf inset in its box. One type for all, its padding its own, so what's
/// placed over a view is measured from the view's edges.
///
/// Between these layouts a proposal's side means one thing: a number is that side, taken whole; none
/// is as its content asks (CSS's max-content); and 0 across is as narrow as its content goes
/// (min-content).
nonisolated struct FlowLayout: Layout {
  enum Kind {
    case flow(Jot.Flow)
    case over
    case leaf(Leaf)
  }

  /// How a leaf (a drawing that isn't one of the engine's containers) takes its box.
  struct Leaf {
    /// How narrow it goes: its own width (none), or this.
    var least: CGFloat?
    /// It's drawn as tall as its box; otherwise at its own size in it, at `x` and `y` (0 to 1).
    var fillsDown = false
    var x: CGFloat = 0
    var y: CGFloat = 0
  }

  var kind: Kind
  /// Top, right, bottom, left, in points at the standard text size.
  var pad: [CGFloat] = [0, 0, 0, 0]
  /// The person's text size, which every length is scaled by.
  var scale: CGFloat = SIS.scale

  /// A pixel of the screen, in points: a drawing's height ends on one, or its last row is half the page's.
  nonisolated(unsafe) static var pixel: CGFloat = 1 / max(1, UITraitCollection.current.displayScale)

  static func whole(_ height: CGFloat) -> CGFloat {
    pixel > 0 && height.isFinite ? (height / pixel - 0.01).rounded(.up) * pixel : height
  }

  init(_ kind: Kind, pad: [CGFloat] = [0, 0, 0, 0]) {
    self.kind = kind
    self.pad = pad
  }

  // MARK: Sizes

  /// Sizes found before, by what was asked; SwiftUI makes it afresh when anything in it changes.
  struct Found {
    var own: [Asked: CGSize] = [:]
    var kids: [KidAsked: CGSize] = [:]
  }

  struct Asked: Hashable {
    let w: CGFloat?
    let h: CGFloat?
  }

  struct KidAsked: Hashable {
    let kid: Int
    let w: CGFloat?
    let h: CGFloat?
  }

  func makeCache(subviews: Subviews) -> Found { Found() }
  func updateCache(_ cache: inout Found, subviews: Subviews) { cache = Found() }

  private var top: CGFloat { pad[0] * scale }
  private var left: CGFloat { pad[3] * scale }
  private var across: CGFloat { (pad[1] + pad[3]) * scale }
  private var down: CGFloat { (pad[0] + pad[2]) * scale }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Found) -> CGSize {
    func side(_ v: CGFloat?) -> CGFloat? { v.flatMap { $0.isFinite ? $0 : nil } }
    let asked = Asked(w: side(proposal.width), h: side(proposal.height))
    if let found = cache.own[asked] { return found }
    var pass = Pass(self, subviews, cache)
    let size = pass.size(asked)
    cache = pass.found
    cache.own[asked] = size
    return size
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Found) {
    var pass = Pass(self, subviews, cache)
    let frames = pass.frames(bounds.size)
    cache = pass.found
    for (i, frame) in frames.enumerated() {
      subviews[i].place(
        at: CGPoint(x: bounds.minX + frame.rect.minX, y: bounds.minY + frame.rect.minY), anchor: .topLeading,
        // None left at all is still a width: 0 asks how narrow it goes.
        proposal: ProposedViewSize(width: frame.asked.w.map { max($0, 0.01) }, height: frame.asked.h))
    }
  }

  struct Frame {
    var rect: CGRect
    var asked: Asked
  }

  // MARK: One pass

  /// The work of one measure or one placing: the kids, their styles, and what's been measured.
  private struct Pass {
    let layout: FlowLayout
    let views: Subviews
    let styles: [Jot.Style]
    var found: Found
    let k: CGFloat

    init(_ layout: FlowLayout, _ views: Subviews, _ found: Found) {
      self.layout = layout
      self.views = views
      self.found = found
      styles = views.map { $0[JotBox.self] }
      k = layout.scale
    }

    // What kids measure

    mutating func ask(_ i: Int, _ w: CGFloat?, _ h: CGFloat?) -> CGSize {
      let asked = KidAsked(kid: i, w: w, h: h)
      if let size = found.kids[asked] { return size }
      let size = views[i].sizeThatFits(ProposedViewSize(width: w, height: h))
      found.kids[asked] = size
      return size
    }

    func len(_ l: Jot.Len?, _ parent: CGFloat?) -> CGFloat? {
      switch l {
      case .pt(let n): n * k
      case .of(let share): parent.map { $0 * share }
      case nil: nil
      }
    }

    func margin(_ i: Int, _ side: Int) -> CGFloat { styles[i].margin[side] * k }
    func marginAcross(_ i: Int) -> CGFloat { margin(i, 1) + margin(i, 3) }
    func marginDown(_ i: Int) -> CGFloat { margin(i, 0) + margin(i, 2) }

    func held(_ v: CGFloat, _ least: CGFloat?, _ most: CGFloat?) -> CGFloat { max(0, max(least ?? 0, min(most ?? .infinity, v))) }

    /// Never narrower or shorter than its padding.
    func heldWidth(_ i: Int, _ v: CGFloat, _ room: CGFloat?) -> CGFloat {
      max((styles[i].pad[1] + styles[i].pad[3]) * k, held(v, len(styles[i].minW, room), len(styles[i].maxW, room)))
    }

    func heldHeight(_ i: Int, _ v: CGFloat, _ room: CGFloat?) -> CGFloat {
      max((styles[i].pad[0] + styles[i].pad[2]) * k, held(v, len(styles[i].minH, room), len(styles[i].maxH, room)))
    }

    /// The width its style gives it: its own, or its height's by its shape.
    func givenWidth(_ i: Int, _ room: CGFloat?, height: CGFloat?) -> CGFloat? {
      if let w = len(styles[i].w, room) { return w }
      if let shape = styles[i].aspect, let height { return height * shape }
      return nil
    }

    /// A kid's width as its content asks: its style's when that says.
    mutating func natural(_ i: Int, _ room: CGFloat?, height: CGFloat?) -> CGFloat {
      heldWidth(i, givenWidth(i, room, height: height) ?? ask(i, nil, height).width, room)
    }

    /// How narrow a kid may be made: its style's least when it says one, else as its content goes,
    /// never wider than its style's own width.
    mutating func floor(_ i: Int, _ room: CGFloat?) -> CGFloat {
      if let least = len(styles[i].minW, room) { return least }
      if styles[i].clip { return 0 }
      let content = ask(i, 0, nil).width
      return min(content, len(styles[i].w, room) ?? .infinity, len(styles[i].maxW, room) ?? .infinity)
    }

    /// What a kid adds to how narrow its parent goes; one that never gives way along a row, all of it.
    mutating func least(_ i: Int, _ room: CGFloat?, along: Bool = false) -> CGFloat {
      if along, styles[i].keep { return natural(i, room, height: nil) }
      if case .pt? = styles[i].w { return natural(i, room, height: nil) }
      return heldWidth(i, styles[i].clip ? 0 : ask(i, 0, nil).width, room)
    }

    /// A kid's height at a width.
    mutating func height(_ i: Int, at w: CGFloat, _ room: CGFloat?) -> CGFloat {
      if let h = len(styles[i].h, room) { return heldHeight(i, h, room) }
      if let shape = styles[i].aspect, shape > 0 { return heldHeight(i, FlowLayout.whole(w / shape), room) }
      return heldHeight(i, ask(i, max(w, 0.01), nil).height, room)
    }

    // The whole

    mutating func size(_ asked: Asked) -> CGSize {
      let inner = Asked(w: asked.w.map { $0 == 0 ? 0 : max(0, $0 - layout.across) }, h: asked.h.map { max(0, $0 - layout.down) })
      let content: CGSize
      switch layout.kind {
      case .flow(let flow):
        content = flow.dir == .across ? alongSize(flow, inner) : downSize(flow, inner)
      case .over: content = overSize(inner)
      case .leaf(let leaf): content = leafSize(leaf, inner)
      }
      let w = asked.w.flatMap { $0 == 0 ? nil : $0 } ?? content.width + layout.across
      return CGSize(width: w, height: asked.h ?? content.height + layout.down)
    }

    mutating func frames(_ box: CGSize) -> [Frame] {
      let inner = CGSize(width: max(0, box.width - layout.across), height: max(0, box.height - layout.down))
      var frames: [Frame]
      switch layout.kind {
      case .flow(let flow): frames = flow.dir == .across ? along(flow, inner) : downward(flow, inner)
      case .over: frames = over(inner)
      case .leaf(let leaf): frames = leafFrames(leaf, inner)
      }
      for i in frames.indices {
        if styles[i].place != nil {
          frames[i] = placed(i, box)
        } else {
          frames[i].rect.origin.x += layout.left
          frames[i].rect.origin.y += layout.top
        }
      }
      return frames
    }

    /// The kids in the line: those not placed over it.
    var inLine: [Int] { styles.indices.filter { styles[$0].place == nil } }

    var nowhere: [Frame] { views.map { _ in Frame(rect: .zero, asked: Asked(w: 0, h: 0)) } }

    /// A kid out of the line, where its `place` says in the whole box.
    mutating func placed(_ i: Int, _ box: CGSize) -> Frame {
      let place = styles[i].place ?? Jot.Place()
      let l = len(place.left, box.width)
      let r = len(place.right, box.width)
      let t = len(place.top, box.height)
      let b = len(place.bottom, box.height)
      let room = max(0, box.width - (l ?? 0) - (r ?? 0) - marginAcross(i))
      let tall = max(0, box.height - (t ?? 0) - (b ?? 0) - marginDown(i))
      var h = len(styles[i].h, box.height).map { heldHeight(i, $0, box.height) }
      if h == nil, t != nil, b != nil, styles[i].aspect == nil || styles[i].w == nil { h = heldHeight(i, tall, box.height) }
      var w: CGFloat
      if let given = givenWidth(i, box.width, height: h) {
        w = heldWidth(i, given, box.width)
      } else if l != nil, r != nil {
        w = heldWidth(i, room, box.width)
      } else {
        w = heldWidth(i, max(ask(i, 0, nil).width, min(room, ask(i, nil, h).width)), box.width)
      }
      if w < 0 { w = 0 }
      let height = h ?? height(i, at: w, box.height)
      let still = unplaced(i, CGSize(width: box.width - layout.across - w - marginAcross(i), height: box.height - layout.down - height - marginDown(i)))
      let x = l.map { $0 + margin(i, 3) } ?? r.map { box.width - $0 - margin(i, 1) - w } ?? layout.left + margin(i, 3) + still.x
      let y = t.map { $0 + margin(i, 0) } ?? b.map { box.height - $0 - margin(i, 2) - height } ?? layout.top + margin(i, 0) + still.y
      return Frame(rect: CGRect(x: x, y: y, width: w, height: height), asked: Asked(w: w, h: height))
    }

    /// Where a kid out of the line sits along a side its `place` says nothing of: as if it were alone
    /// in the line, with `spare` left beside it.
    func unplaced(_ i: Int, _ spare: CGSize) -> CGPoint {
      guard case .flow(let flow) = layout.kind else { return .zero }
      func across(_ spare: CGFloat) -> CGFloat {
        switch styles[i].align ?? flow.align {
        case .center: spare / 2
        case .end: spare
        case .stretch, .start, .baseline: 0
        }
      }
      return flow.dir == .across
        ? CGPoint(x: Flex.justified(flow.justify, left: spare.width, count: 1).0, y: across(spare.height))
        : CGPoint(x: across(spare.width), y: Flex.justified(flow.justify, left: spare.height, count: 1).0)
    }

    // A leaf

    mutating func leafSize(_ leaf: Leaf, _ inner: Asked) -> CGSize {
      guard !views.isEmpty else { return .zero }
      // Never narrowest at more than it asks for: a word measured by its font is a hair wider than drawn.
      if inner.w == 0 { return CGSize(width: min(leaf.least ?? .infinity, ask(0, nil, nil).width), height: 0) }
      var own = ask(0, inner.w, leaf.fillsDown ? inner.h : nil)
      if leaf.fillsDown { own.height = FlowLayout.whole(own.height) }
      return own
    }

    mutating func leafFrames(_ leaf: Leaf, _ inner: CGSize) -> [Frame] {
      guard !views.isEmpty else { return [] }
      let asked = Asked(w: inner.width, h: leaf.fillsDown ? inner.height : nil)
      let own = ask(0, asked.w, asked.h)
      let x = (inner.width - own.width) * leaf.x
      let y = (inner.height - own.height) * leaf.y
      return [Frame(rect: CGRect(x: x, y: y, width: own.width, height: own.height), asked: asked)]
    }

    // One over another

    /// As big as the biggest of those that fill it.
    mutating func overSize(_ inner: Asked) -> CGSize {
      let kids = inLine
      guard !kids.isEmpty else { return .zero }
      if inner.w == 0 { return CGSize(width: kids.map { least($0, nil) + marginAcross($0) }.max() ?? 0, height: 0) }
      let w = inner.w ?? kids.map { natural($0, nil, height: nil) + marginAcross($0) }.max() ?? 0
      return CGSize(width: w, height: kids.map { height($0, at: max(0, w - marginAcross($0)), inner.h) + marginDown($0) }.max() ?? 0)
    }

    mutating func over(_ inner: CGSize) -> [Frame] {
      var frames = nowhere
      for i in inLine {
        let w = heldWidth(i, len(styles[i].w, inner.width) ?? max(0, inner.width - marginAcross(i)), inner.width)
        let shaped = styles[i].aspect.map { w / $0 }
        let h = heldHeight(i, len(styles[i].h, inner.height) ?? shaped ?? max(0, inner.height - marginDown(i)), inner.height)
        frames[i] = Frame(rect: CGRect(x: margin(i, 3), y: margin(i, 0), width: w, height: h), asked: Asked(w: w, h: h))
      }
      return frames
    }

    // Down a line

    /// Each kid's width in a column `w` wide.
    mutating func columnWidth(_ i: Int, _ flow: Jot.Flow, _ w: CGFloat, height: CGFloat?) -> CGFloat {
      if let given = givenWidth(i, w, height: len(styles[i].h, height)) { return heldWidth(i, given, w) }
      let room = max(0, w - marginAcross(i))
      if (styles[i].align ?? flow.align) == .stretch { return heldWidth(i, room, w) }
      return heldWidth(i, min(natural(i, w, height: nil), max(room, ask(i, 0, nil).width)), w)
    }

    mutating func downSize(_ flow: Jot.Flow, _ inner: Asked) -> CGSize {
      let kids = inLine
      guard !kids.isEmpty else { return .zero }
      if inner.w == 0 { return CGSize(width: kids.map { least($0, nil) + marginAcross($0) }.max() ?? 0, height: 0) }
      let w = inner.w ?? kids.map { natural($0, nil, height: len(styles[$0].h, inner.h)) + marginAcross($0) }.max() ?? 0
      var tall = flow.gap * k * CGFloat(kids.count - 1)
      for i in kids {
        let kid = columnWidth(i, flow, w, height: inner.h)
        tall += sideDown(i, at: kid, inner.h).hypothetical + marginDown(i)
      }
      return CGSize(width: w, height: tall)
    }

    /// A kid of a column as flexbox shares its length: one that grows starts from nothing, whatever
    /// height it says, and never goes under what it holds.
    mutating func sideDown(_ i: Int, at w: CGFloat, _ room: CGFloat?) -> Flex.Side {
      let own = height(i, at: w, room)
      let scrolls = styles[i].clip || views[i][Scrolls.self]
      let floor = len(styles[i].minH, room) ?? (scrolls && room != nil ? 0 : min(own, styles[i].h == nil ? own : ask(i, w, nil).height))
      let pad = (styles[i].pad[0] + styles[i].pad[2]) * k
      return Flex.Side(
        base: styles[i].grow > 0 ? pad : len(styles[i].h, room) ?? own, least: max(pad, floor), most: max(pad, len(styles[i].maxH, room) ?? .infinity), grow: styles[i].grow,
        keep: styles[i].keep, margin: marginDown(i))
    }

    mutating func downward(_ flow: Jot.Flow, _ inner: CGSize) -> [Frame] {
      var frames = nowhere
      let kids = inLine
      guard !kids.isEmpty else { return frames }
      let gap = flow.gap * k
      var widths: [CGFloat] = []
      var sides: [Flex.Side] = []
      for i in kids {
        let w = columnWidth(i, flow, inner.width, height: inner.height)
        widths.append(w)
        sides.append(sideDown(i, at: w, inner.height))
      }
      let heights = Flex.shared(sides, in: inner.height, gap: gap)
      let used = zip(heights, sides).reduce(0) { $0 + $1.0 + $1.1.margin } + gap * CGFloat(kids.count - 1)
      var (y, between) = Flex.justified(flow.justify, left: inner.height - used, count: kids.count)
      for (n, i) in kids.enumerated() {
        let align = styles[i].align ?? flow.align
        let spare = inner.width - widths[n] - marginAcross(i)
        let x = margin(i, 3) + (align == .center ? spare / 2 : align == .end ? spare : 0)
        y += margin(i, 0)
        frames[i] = Frame(rect: CGRect(x: x, y: y, width: widths[n], height: heights[n]), asked: Asked(w: widths[n], h: heights[n]))
        y += heights[n] + margin(i, 2) + gap + between
      }
      return frames
    }

    // Across a line

    struct Line {
      var kids: [Int]
      var widths: [CGFloat]
      var heights: [CGFloat] = []
      var tall: CGFloat = 0
      /// Where the line's baseline is, for the kids that sit on it.
      var base: CGFloat = 0
    }

    mutating func side(_ i: Int, _ w: CGFloat?, height: CGFloat?) -> Flex.Side {
      let most = len(styles[i].maxW, w) ?? .infinity
      let pad = (styles[i].pad[1] + styles[i].pad[3]) * k
      // One that grows starts from its padding alone.
      return Flex.Side(
        base: styles[i].grow > 0 ? pad : givenWidth(i, w, height: height) ?? min(most, ask(i, nil, nil).width),
        least: max(pad, floor(i, w)), most: max(pad, most), grow: styles[i].grow, keep: styles[i].keep, margin: marginAcross(i))
    }

    mutating func lines(_ flow: Jot.Flow, _ w: CGFloat, _ h: CGFloat?) -> [Line] {
      let kids = inLine
      let gap = flow.gap * k
      let sides = kids.map { side($0, w, height: len(styles[$0].h, h)) }
      var rows: [[Int]] = [[]]
      if flow.wrap {
        var x: CGFloat = 0
        for n in kids.indices {
          let wide = sides[n].hypothetical + sides[n].margin
          if !(rows.last?.isEmpty ?? true), x + gap + wide > w + 0.01 {
            rows.append([])
            x = 0
          }
          x += wide + (rows[rows.count - 1].isEmpty ? 0 : gap)
          rows[rows.count - 1].append(n)
        }
      } else {
        rows = [Array(kids.indices)]
      }
      var lines: [Line] = []
      for row in rows {
        var line = Line(kids: row.map { kids[$0] }, widths: Flex.shared(row.map { sides[$0] }, in: w, gap: gap))
        var above: CGFloat = 0
        var below: CGFloat = 0
        for (n, i) in line.kids.enumerated() {
          let tall = height(i, at: line.widths[n], h)
          line.heights.append(tall)
          if (styles[i].align ?? flow.align) == .baseline {
            let base = baseline(i, line.widths[n], tall)
            above = max(above, base + margin(i, 0))
            below = max(below, tall - base + margin(i, 2))
          } else {
            line.tall = max(line.tall, tall + marginDown(i))
          }
        }
        line.base = above
        line.tall = max(line.tall, above + below)
        lines.append(line)
      }
      return lines
    }

    func baseline(_ i: Int, _ w: CGFloat, _ h: CGFloat) -> CGFloat {
      let base = views[i].dimensions(in: ProposedViewSize(width: w, height: h))[VerticalAlignment.firstTextBaseline]
      return base.isFinite ? base : h
    }

    mutating func alongSize(_ flow: Jot.Flow, _ inner: Asked) -> CGSize {
      let kids = inLine
      guard !kids.isEmpty else { return .zero }
      let gaps = flow.gap * k * CGFloat(kids.count - 1)
      if inner.w == 0 {
        let widths = kids.map { least($0, nil, along: true) + marginAcross($0) }
        return CGSize(width: flow.wrap ? widths.max() ?? 0 : widths.reduce(gaps, +), height: 0)
      }
      let w = inner.w ?? kids.map { natural($0, nil, height: len(styles[$0].h, inner.h)) + marginAcross($0) }.reduce(gaps, +)
      let rows = lines(flow, w, inner.h)
      return CGSize(width: w, height: rows.map(\.tall).reduce(flow.lineGap * k * CGFloat(rows.count - 1), +))
    }

    mutating func along(_ flow: Jot.Flow, _ inner: CGSize) -> [Frame] {
      var frames = nowhere
      guard !inLine.isEmpty else { return frames }
      let gap = flow.gap * k
      let lineGap = flow.lineGap * k
      var rows = lines(flow, inner.width, inner.height)
      if flow.wrap {
        // A box taller than its lines shares the room among them.
        let spare = inner.height - rows.map(\.tall).reduce(lineGap * CGFloat(rows.count - 1), +)
        if spare > 0 { for r in rows.indices { rows[r].tall += spare / CGFloat(rows.count) } }
      } else {
        rows[0].tall = inner.height
      }
      var y: CGFloat = 0
      for line in rows {
        let used = zip(line.kids, line.widths).reduce(0) { $0 + $1.1 + marginAcross($1.0) } + gap * CGFloat(line.kids.count - 1)
        var (x, between) = Flex.justified(flow.justify, left: inner.width - used, count: line.kids.count)
        for (n, i) in line.kids.enumerated() {
          let align = styles[i].align ?? flow.align
          var tall = line.heights[n]
          if align == .stretch, styles[i].h == nil, styles[i].aspect == nil { tall = heldHeight(i, line.tall - marginDown(i), inner.height) }
          let spare = line.tall - tall - marginDown(i)
          var top = margin(i, 0)
          switch align {
          case .center: top += spare / 2
          case .end: top += spare
          case .baseline: top = line.base - baseline(i, line.widths[n], tall)
          case .stretch, .start: break
          }
          x += margin(i, 3)
          frames[i] = Frame(rect: CGRect(x: x, y: y + top, width: line.widths[n], height: tall), asked: Asked(w: line.widths[n], h: tall))
          x += line.widths[n] + margin(i, 1) + gap + between
        }
        y += line.tall + lineGap
      }
      return frames
    }
  }
}

/// A Scroll, which goes as short as its line needs.
nonisolated struct Scrolls: LayoutValueKey {
  static let defaultValue = false
}

/// How flexbox shares a line's length among what's on it (CSS Flexible Box Layout 9.7).
nonisolated enum Flex {
  struct Side {
    var base: CGFloat
    var least: CGFloat
    var most: CGFloat
    var grow: CGFloat
    var keep: Bool
    var margin: CGFloat

    var hypothetical: CGFloat { max(least, min(most, base)) }
  }

  static func shared(_ sides: [Side], in length: CGFloat, gap: CGFloat) -> [CGFloat] {
    let room = length - gap * CGFloat(max(0, sides.count - 1)) - sides.reduce(0) { $0 + $1.margin }
    var now = sides.map(\.hypothetical)
    let growing = now.reduce(0, +) < room
    // Those that can't move are set at what they'd take.
    var set = sides.indices.map { i in
      growing ? sides[i].grow <= 0 || sides[i].base > now[i] : sides[i].keep || sides[i].base < now[i]
    }
    func free() -> CGFloat { room - sides.indices.reduce(0) { $0 + (set[$1] ? now[$1] : sides[$1].base) } }
    let first = free()
    while set.contains(false) {
      let loose = sides.indices.filter { !set[$0] }
      var left = free()
      if growing {
        let shares = loose.reduce(0) { $0 + sides[$1].grow }
        if shares < 1 { left = min(left, first * shares) }
        for i in loose { now[i] = sides[i].base + max(0, left) * sides[i].grow / shares }
      } else {
        let weight = loose.reduce(0) { $0 + sides[$1].base }
        for i in loose { now[i] = weight > 0 ? sides[i].base + min(0, left) * sides[i].base / weight : sides[i].base }
      }
      // What went past its least or its most is held there, and the rest share again.
      var over: CGFloat = 0
      var held = now
      for i in loose {
        held[i] = max(sides[i].least, min(sides[i].most, now[i]))
        over += held[i] - now[i]
      }
      for i in loose {
        if over == 0 || (over > 0 && held[i] > now[i]) || (over < 0 && held[i] < now[i]) { set[i] = true }
        if set[i] { now[i] = held[i] }
      }
    }
    return now.map { max(0, $0) }
  }

  /// Where a line starts, and what goes between its kids beside its gap.
  static func justified(_ justify: Jot.Justify, left: CGFloat, count: Int) -> (CGFloat, CGFloat) {
    let n = CGFloat(count)
    switch justify {
    case .start: return (0, 0)
    case .center: return (left / 2, 0)
    case .end: return (left, 0)
    case .between: return (0, left > 0 && count > 1 ? left / (n - 1) : 0)
    case .around: return left > 0 ? (left / n / 2, left / n) : (0, 0)
    case .evenly: return left > 0 ? (left / (n + 1), left / (n + 1)) : (0, 0)
    }
  }
}
