import SwiftUI
import Synchronization

/// A column of rows of any height, scrolled: a chat's lines, a task's steps. The rows in view are made, and
/// those a screen or two to either side; for the others there's room, as tall as they were, or about as tall
/// as they'll be. Where it stands is its `Scroller`'s to say, by where each row is.
///
/// Not a lazy stack: that guesses at the rows it hasn't made and thinks again as it goes, so what was in view
/// jumped by hundreds of points under a finger, or was nothing at all.
struct Reel<Row: Identifiable & Equatable, Content: View, Foot: View>: View where Row.ID: Sendable {
  let rows: [Row]
  let scroller: Scroller<Row.ID>
  var margins = EdgeInsets()
  /// About how tall a row will be.
  let about: (Row) -> CGFloat
  /// Drawn again only as the row's another: all it goes by is in the row, or observed.
  @ViewBuilder let content: (Row) -> Content
  /// After the last of them.
  @ViewBuilder let foot: Foot

  /// A row, and which it is of them all.
  private struct Seat: Identifiable {
    let at: Int
    let row: Row
    var id: Row.ID { row.id }
  }

  private struct Drawn: View, Equatable {
    let row: Row
    let content: (Row) -> Content

    var body: some View { VStack(alignment: .leading, spacing: 0) { content(row) } }

    static func == (a: Self, b: Self) -> Bool { a.row == b.row }
  }

  var body: some View {
    let rows = scroller.aboard(rows)
    let ids = rows.map(\.id)
    let plan = scroller.plan(ids, margins) { about(rows[$0]) }
    ScrollView {
      Column(ids: ids, heights: plan.heights, margins: margins, book: scroller.book) {
        ForEach(plan.made.map { Seat(at: $0, row: rows[$0]) }) { s in
          Drawn(row: s.row, content: content).equatable().transition(.identity).layoutValue(key: Which.self, value: s.at)
        }
        if plan.begun {
          VStack(alignment: .leading, spacing: 0) { foot }.transition(.identity).layoutValue(key: Which.self, value: ids.count)
        }
        OnLayout { [scroller] in scroller.placed(in: $0) }
      }
    }
    // One shorter than its view stands at the bottom of it. The rest is the scroller's.
    .defaultScrollAnchor(.bottomLeading, for: .alignment)
    .defaultScrollAnchor(.bottomLeading, for: .initialOffset)
    .defaultScrollAnchor(.topLeading, for: .sizeChanges)
    .onScrollPhaseChange { _, now in if now == .idle { scroller.rest() } }
    // Its view another height, as the keyboard comes and goes.
    .background { OnLayout { [scroller] _ in scroller.placed() } }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { scroller.keyboard($0) }
  }
}

extension View {
  /// Asks for the rows before `first`, nil while none are wanted; refused, again, less and less often. The ones that
  /// came in last are laid out before it asks: until then little's left above what's in view, and it asked for fifty
  /// more than it had to.
  func older(before first: (some Equatable)?, _ ask: @escaping () -> Void) -> some View { modifier(Older(first: first, ask: ask)) }
}

/// A modifier of its own: the tests' module can't link with what SwiftUI's `task` gives, in Release.
private struct Older<ID: Equatable>: ViewModifier {
  let first: ID?
  let ask: () -> Void

  func body(content: Content) -> some View {
    content.task(id: first) {
      guard first != nil else { return }
      var wait = 1
      await Frames.pass()
      while !Task.isCancelled {
        ask()
        try? await Task.sleep(for: .seconds(wait))
        wait = min(wait * 2, 30)
      }
    }
  }
}

/// Which row a view of the column's is; the foot's is after the last.
private nonisolated struct Which: LayoutValueKey {
  static let defaultValue: Int? = nil
}

/// A column as it was last laid out.
nonisolated struct Laid<ID: Hashable & Sendable>: Sendable {
  var ids: [ID] = []
  /// Where each row begins, then the foot, then where it all ends.
  var tops: [CGFloat] = [0, 0]
  /// The rows there are views for.
  var made: [Int] = []
  /// Another each time any of that is.
  var turn = 0

  var height: CGFloat { tops[ids.count + 1] }

  init() {}

  init(_ ids: [ID], _ heights: [CGFloat], foot: CGFloat, _ margins: EdgeInsets) {
    self.ids = ids
    tops = [margins.top]
    tops.reserveCapacity(ids.count + 2)
    for h in heights { tops.append(tops[tops.count - 1] + h) }
    tops.append(tops[tops.count - 1] + foot + margins.bottom)
  }

  /// The rows with some of them between two places.
  func rows(_ from: CGFloat, _ to: CGFloat) -> Range<Int> {
    let first = first { tops[$0 + 1] > from }
    return first..<max(first, self.first { tops[$0] >= to })
  }

  /// The first row that's so, as all after it are.
  func first(_ so: (Int) -> Bool) -> Int {
    var (low, high) = (0, ids.count)
    while low < high {
      let mid = (low + high) / 2
      if so(mid) { high = mid } else { low = mid + 1 }
    }
    return low
  }
}

/// What the layout has said of its rows. SwiftUI may lay out off the main thread.
nonisolated final class Book<ID: Hashable & Sendable>: Sendable {
  private struct Kept {
    var laid = Laid<ID>()
    var width: CGFloat = 0
    /// How tall each row was when there was last a view for it.
    var heights: [ID: CGFloat] = [:]
    var foot: CGFloat = 0
  }

  private let kept = Mutex(Kept())

  var laid: Laid<ID> { kept.withLock { $0.laid } }
  var turn: Int { kept.withLock { $0.laid.turn } }
  var heights: [ID: CGFloat] { kept.withLock { $0.heights } }
  var foot: CGFloat { kept.withLock { $0.foot } }

  /// Laid out so: which time that is, the same as before if nothing's moved.
  func lay(_ laid: Laid<ID>, _ width: CGFloat, foot: CGFloat) -> Int {
    kept.withLock { k in
      if k.width != width { (k.width, k.heights) = (width, [:]) }
      for i in laid.made { k.heights[laid.ids[i]] = laid.tops[i + 1] - laid.tops[i] }
      k.foot = foot
      if laid.tops != k.laid.tops || laid.made != k.laid.made || laid.ids != k.laid.ids {
        let turn = k.laid.turn + 1
        k.laid = laid
        k.laid.turn = turn
      }
      return k.laid.turn
    }
  }
}

/// The rows one under another, each as tall as it is, with room for those there's no view for.
private nonisolated struct Column<ID: Hashable & Sendable>: Layout {
  let ids: [ID]
  /// Of the ones there's no view for.
  let heights: [CGFloat]
  let margins: EdgeInsets
  let book: Book<ID>

  // The chat behind a sheet gets measured again during its transition. Share the row
  // measurements between sizing and placement, but always rebuild positions: offscreen
  // estimates and indices can change without a change to the views themselves.
  struct Cache {
    var width: CGFloat?
    var measured: [CGFloat] = []
  }

  func makeCache(subviews: Subviews) -> Cache { Cache() }

  func updateCache(_ cache: inout Cache, subviews: Subviews) { cache = Cache() }

  private func laid(_ width: CGFloat, _ subviews: Subviews, _ cache: inout Cache) -> (Laid<ID>, foot: CGFloat) {
    var heights = heights
    var foot: CGFloat = 0
    var made: [Int] = []
    let size = ProposedViewSize(width: width - margins.leading - margins.trailing, height: nil)
    if cache.width != size.width || cache.measured.count != subviews.count {
      cache.width = size.width
      cache.measured = subviews.map { s in
        s[Which.self] == nil ? 0 : s.sizeThatFits(size).height.rounded(.up)
      }
    }
    for (s, h) in zip(subviews, cache.measured) {
      guard let i = s[Which.self], i <= ids.count else { continue }
      // Whole points, as the page's own place is: added up, they're never off.
      if i == ids.count {
        foot = h
      } else {
        heights[i] = h
        made.append(i)
      }
    }
    var laid = Laid(ids, heights, foot: foot, margins)
    laid.made = made
    return (laid, foot)
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
    let width = proposal.replacingUnspecifiedDimensions().width
    return CGSize(width: width, height: laid(width, subviews, &cache).0.height)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
    let (laid, foot) = laid(bounds.width, subviews, &cache)
    let turn = book.lay(laid, bounds.width, foot: foot)
    let size = ProposedViewSize(width: bounds.width - margins.leading - margins.trailing, height: nil)
    for s in subviews {
      if let i = s[Which.self], i <= ids.count {
        s.place(at: CGPoint(x: bounds.minX + margins.leading, y: bounds.minY + laid.tops[i]), proposal: size)
      } else {
        // The probe: another height each time, so UIKit lays it out again, once the rows are where they're going.
        s.place(at: bounds.origin, proposal: ProposedViewSize(width: 1, height: CGFloat(1 + turn % 999)))
      }
    }
  }
}

/// Says when it's laid out: in the pass its page is, before the frame's shown.
private struct OnLayout: UIViewRepresentable {
  let laid: (UIScrollView?) -> Void

  final class Told: UIView {
    var laid: (UIScrollView?) -> Void = { _ in }

    override func didMoveToWindow() {
      super.didMoveToWindow()
      setNeedsLayout()
    }

    override func layoutSubviews() {
      super.layoutSubviews()
      guard window != nil else { return }
      var up = superview
      while let v = up, !(v is UIScrollView) { up = v.superview }
      laid(up as? UIScrollView)
    }
  }

  func makeUIView(context: Context) -> Told {
    let v = Told()
    v.isUserInteractionEnabled = false
    v.laid = laid
    return v
  }

  func updateUIView(_ v: Told, context: Context) { v.laid = laid }
}
