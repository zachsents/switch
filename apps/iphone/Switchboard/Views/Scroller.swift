import SwiftUI

/// The scroll view a page is scrolled by, for what SwiftUI doesn't say of it.
final class Scroller {
  fileprivate weak var view: UIScrollView?

  /// Moving by UIKit's own hand (a tap on the status bar), which sets each frame's place whatever comes in.
  var flying: Bool { view?.isScrollAnimating == true }
  /// Pulled down past where its page rests at its top: at its end, for one shorter than the view.
  var pulled: Bool {
    guard let view else { return false }
    let inset = view.adjustedContentInset
    return view.contentOffset.y < min(-inset.top, view.contentSize.height + inset.bottom - view.bounds.height) - 1
  }
}

extension View {
  /// For what a scroll view scrolls.
  func scrolled(by scroller: Scroller) -> some View { background { Finder(scroller: scroller) } }
}

private struct Finder: UIViewRepresentable {
  let scroller: Scroller

  func makeUIView(context: Context) -> Probe { Probe(scroller) }
  func updateUIView(_ view: Probe, context: Context) {}

  final class Probe: UIView {
    private let scroller: Scroller

    init(_ scroller: Scroller) {
      self.scroller = scroller
      super.init(frame: .zero)
      isUserInteractionEnabled = false
    }

    @available(*, unavailable) required init?(coder: NSCoder) { nil }

    override func didMoveToWindow() {
      super.didMoveToWindow()
      var view = superview
      while let v = view, !(v is UIScrollView) { view = v.superview }
      if window != nil { scroller.view = view as? UIScrollView }
    }
  }
}
