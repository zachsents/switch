import SwiftUI

/// Where a `Reel` stands, and so which of its rows are made: at its end, at a row it was sent to, or where a
/// finger left it, the first row that begins in view staying where it is whatever comes and goes around it.
/// It's set in the pass that lays the rows out, so no frame shows it anywhere else.
@Observable final class Scroller<ID: Hashable & Sendable> {
  /// What it's kept by.
  enum Held: Equatable {
    case end
    case row(ID)
    case place
  }

  private(set) var held = Held.end
  /// Little's left above what's in view: a screen and a half while it's kept at its end, where most are read, else four.
  private(set) var nearTop = false
  /// Goes up as more rows are to be made.
  private var turn = 0

  @ObservationIgnored let book = Book<ID>()
  @ObservationIgnored private weak var view: UIScrollView?
  @ObservationIgnored private var watch: NSKeyValueObservation?
  /// Its rows as they were when it was last set by them.
  @ObservationIgnored private var laid = Laid<ID>()
  /// Where it stood then or a finger's taken it since: what SwiftUI makes of it as it lays it out is not asked.
  @ObservationIgnored private var y: CGFloat = 0
  /// Its end as it was when it was last there: a line landing under a finger at rest there doesn't take it from it.
  @ObservationIgnored private var mark: CGFloat = 0
  @ObservationIgnored private var placing = false
  /// How tall its view was then.
  @ObservationIgnored private var high: CGFloat = 0
  /// The keyboard on its way up or off: since when, how long it takes, and its pace.
  @ObservationIgnored private var keyboard: (since: CFTimeInterval, lasts: Double, pace: UInt)?
  @ObservationIgnored private var making: Task<Void, Never>?
  /// The page it's on has slid in.
  @ObservationIgnored private var settled = false

  /// Made at once as it opens, in the page's own first frame: on the phone, a launch's first open spent a 217 ms
  /// frame on 16, 120 ms in.
  private static var few: Int { 4 }
  /// A screenful, about: in rows, and in points.
  private static var page: Int { 8 }
  private static var tall: CGFloat { 700 }

  var atEnd: Bool { held == .end }

  /// How much of it's there: a line, laid out on a page that's up, so on screen a frame or two from then; each one in view.
  var shown: (some: Bool, all: Bool) {
    let some = !laid.made.isEmpty
    return (some, some && missing(laid, y, Set(laid.made)).seen.isEmpty)
  }

  // MARK: Where it stands

  /// A finger's on it, or it's coasting from one.
  private var touched: Bool { view.map { $0.isTracking || $0.isDragging || $0.isDecelerating } ?? false }
  /// On its way to its top, as a tap on the status bar sends it: UIKit sets each frame's place itself.
  private var flying: Bool { view?.isScrollAnimating ?? false }

  private func end(_ laid: Laid<ID>) -> CGFloat {
    guard let view else { return 0 }
    return max(-view.adjustedContentInset.top, laid.height + view.adjustedContentInset.bottom - view.bounds.height)
  }

  /// Where it goes once its rows are laid out so.
  private func place(_ new: Laid<ID>) -> CGFloat {
    guard let view else { return 0 }
    if flying { return view.contentOffset.y }
    let (top, high) = (view.adjustedContentInset.top, view.bounds.height)
    switch held {
    case .end where !touched:
      return end(new)
    case .row(let id) where !touched:
      guard let i = new.ids.firstIndex(of: id) else { break }
      // In the middle, or from its beginning when it's taller than that.
      let seen = high - top - view.adjustedContentInset.bottom
      let spare = max(0, seen - (new.tops[i + 1] - new.tops[i]))
      return max(-top, min(end(new), new.tops[i] - top - spare / 2))
    default: break
    }
    // The first row that begins in view, or the foot; failing that, the last before it.
    let first = laid.first { laid.tops[$0] >= y + top - 0.5 }
    for i in Array(first...laid.ids.count) + (0..<first).reversed() {
      guard let to = i == laid.ids.count ? new.ids.count : new.ids.firstIndex(of: laid.ids[i]) else { continue }
      let moved = y + new.tops[to] - laid.tops[i]
      return touched ? moved : max(-top, min(end(new), moved))
    }
    return y
  }

  /// Its rows are laid out, or the view they're seen in is.
  func placed(in found: UIScrollView? = nil) {
    if let found, found !== view {
      view = found
      watch = found.observe(\.contentOffset) { [weak self] _, _ in MainActor.assumeIsolated { self?.moved() } }
    }
    guard let view else { return }
    let new = book.laid
    // In flight it's UIKit's till it's there: set meanwhile, it stopped short of its top.
    let to = place(new)
    laid = new
    placing = true
    if abs(to - view.contentOffset.y) > 0.01 {
      if let k = keyboard, view.bounds.height != high, CACurrentMediaTime() - k.since < k.lasts {
        // With the keyboard, not ahead of it.
        UIView.animate(withDuration: k.lasts, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction, .init(rawValue: k.pace << 16)]) {
          view.contentOffset.y = to
        }
      } else {
        view.contentOffset.y = to
      }
    }
    placing = false
    high = view.bounds.height
    y = view.contentOffset.y
    if held == .end, !touched, !flying { mark = y }
    look()
    more()
    // What the user waited to see may be there now.
    Net.shared.look()
  }

  /// Moved, by a finger, or UIKit's own hand.
  private func moved() {
    guard let view, !placing, book.turn == laid.turn else { return }
    y = view.contentOffset.y
    guard touched || flying else { return }
    let end = end(laid)
    if y >= (held == .end ? min(mark, end) : end) - 24 {
      if held != .end { (held, mark) = (.end, end) }
    } else if held != .place {
      held = .place
    }
    look()
    if !flying, !missing(laid, y, Set(laid.made)).seen.isEmpty { turn += 1 }
    more()
  }

  /// The keyboard's going up or off.
  func keyboard(_ note: Notification) {
    guard let lasts = note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double,
      let pace = note.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt
    else { return }
    keyboard = (CACurrentMediaTime(), lasts, pace)
  }

  /// The rows to lay out: in flight, those it took off with and any after them. Older ones that come in over
  /// them wait till it's there: UIKit's sending it to the top of these.
  func aboard<Row: Identifiable>(_ rows: [Row]) -> [Row] where Row.ID == ID {
    guard flying, let first = laid.ids.first, let i = rows.firstIndex(where: { $0.id == first }) else { return rows }
    return Array(rows[i...])
  }

  /// Let go of, and come to a stop.
  func rest() {
    guard !touched, !flying else { return }
    if held == .place, y >= end(laid) - 24 { held = .end }
    placed()
  }

  /// To its end, and kept there.
  func toEnd() { go(.end) }

  /// To a row, and kept at it till a finger moves it.
  func to(_ id: ID) { go(.row(id)) }

  private func go(_ to: Held) {
    // Coasting, it'd go on from there.
    if let view, view.isDecelerating { view.setContentOffset(view.contentOffset, animated: false) }
    held = to
    turn += 1
    placed()
  }

  private func look() {
    guard let view else { return }
    // Not before it has a row: it asked for fifty more as every chat opened. And not on its way there: each page of older
    // ones made it another top, and it asked for the next, to the oldest there is.
    let near = !laid.ids.isEmpty && !flying && y + view.adjustedContentInset.top < view.bounds.height * (held == .end ? 1.5 : 4)
    if near != nearTop { nearTop = near }
  }

  // MARK: Which rows are made

  /// Each row's height, as it was or about, and the ones to make now.
  func plan(_ ids: [ID], _ margins: EdgeInsets, about: (Int) -> CGFloat) -> (heights: [CGFloat], made: [Int]) {
    let (turn, _) = (turn, held)
    let known = book.heights
    let heights = ids.indices.map { known[ids[$0]] ?? about($0).rounded(.up) }
    guard turn > 0, let view, view.bounds.height > 0 else { return (heights, first(ids, heights)) }
    let new = Laid(ids, heights, foot: book.foot, margins)
    let (y, high) = (place(new), view.bounds.height)
    // Those there are stay, unless they're far off.
    let was = Set(laid.made.map { laid.ids[$0] })
    let kept = flying ? 0..<ids.count : new.rows(y - 6 * high, y + 7 * high)
    var made = Set(kept.filter { was.contains(ids[$0]) })
    let (seen, near) = missing(new, y, made)
    made.formUnion(seen.isEmpty ? near.prefix(touched ? 1 : 2) : seen.prefix(made.count < Self.page || flying ? Self.few : .max))
    return (heights, made.sorted())
  }

  /// The rows its page comes up on, with no view yet to say what's in view: the few it's kept by, no more than a
  /// screenful. With none till a frame of their own, the page slid in blank.
  private func first(_ ids: [ID], _ heights: [CGFloat]) -> [Int] {
    if case .row(let id) = held, let i = ids.firstIndex(of: id) { return Array(max(0, i - 1)..<min(ids.count, i + Self.few - 1)) }
    var (from, high) = (ids.count, CGFloat(0))
    while from > 0, ids.count - from < Self.few, high < Self.tall {
      from -= 1
      high += heights[from]
    }
    return Array(from..<ids.count)
  }

  /// The rows there's no view for: those in view, the nearest to what it's kept by first; if none, those a
  /// screen or two to either side.
  private func missing(_ laid: Laid<ID>, _ y: CGFloat, _ made: Set<Int>) -> (seen: [Int], near: [Int]) {
    guard let view else { return ([], []) }
    let high = view.bounds.height
    // On its way to its top, the ones there.
    let y = flying ? -view.adjustedContentInset.top : y
    let by = flying ? y : held == .end ? y + high : y + high / 2
    func nearest(_ rows: Range<Int>) -> [Int] {
      rows.filter { !made.contains($0) }.sorted { abs(laid.tops[$0] + laid.tops[$0 + 1] - 2 * by) < abs(laid.tops[$1] + laid.tops[$1 + 1] - 2 * by) }
    }
    let seen = nearest(laid.rows(y, y + high))
    guard seen.isEmpty, settled, !flying else { return (seen, []) }
    let reach = touched ? high : 2 * high
    return ([], nearest(laid.rows(y - reach, y + high + reach)))
  }

  /// The rest of those wanted: the ones in view in the next frames, the others a couple at a time.
  private func more() {
    guard making == nil else { return }
    making = Task { [weak self] in
      await Frames.pass()
      while await self?.step() == true {}
    }
  }

  private func step() async -> Bool {
    guard let view, view.window != nil else {
      making = nil
      return false
    }
    look()
    let flew = flying
    let (seen, near) = missing(laid, y, Set(laid.made))
    if turn == 0 || !seen.isEmpty {
      turn += 1
    } else if !settled {
      try? await Task.sleep(for: .milliseconds(420))
      settled = true
      return true
    } else if !near.isEmpty {
      if !touched { try? await Task.sleep(for: .milliseconds(30)) }
      turn += 1
    } else if !flew {
      making = nil
      return false
    }
    await Frames.pass()
    if flew, !flying {
      turn += 1
      rest()
    }
    return true
  }
}
