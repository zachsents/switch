import SwiftUI

/// The ask sheet, in a window of its own over the pages. Presented from the pages themselves, its coming
/// and going had UIKit dim them and SwiftUI lay out every bubble in view again in the same frame: on the
/// phone, 115 to 187 ms frozen. From here the pages are left as they are.
@MainActor final class AskWindow {
  static let shared = AskWindow()

  /// What the app is told of being in front, which a window of its own isn't: a card sends what it
  /// holds as the app is left.
  @Observable final class Front { var phase = ScenePhase.active }
  let front = Front()
  private var window: Over?

  /// The pages' touches go through it but while an ask is up.
  private final class Over: UIWindow {
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
      Phone.shared.asking == nil ? nil : super.hitTest(point, with: event)
    }
  }

  func show(_ phone: Phone) {
    if window == nil {
      let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
      guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first else { return }
      let host = UIHostingController(rootView: Sheet(phone: phone, front: front))
      host.view.backgroundColor = .clear
      let made = Over(windowScene: scene)
      made.backgroundColor = .clear
      made.overrideUserInterfaceStyle = .dark
      // Under the toasts.
      made.windowLevel = .init(UIWindow.Level.normal.rawValue + 0.5)
      made.rootViewController = host
      window = made
    }
    guard let window, window.isHidden else { return }
    pages?.accessibilityElementsHidden = true
    // Key, so what an ask opens (a picture, the keyboard) is over it.
    window.makeKeyAndVisible()
  }

  /// Gone, unless another was opened as it went. A turn later: SwiftUI says so partway through putting the
  /// sheet away, and the keyboard going with the key window has it lay out again right then, which it
  /// ends the app over.
  fileprivate func gone() {
    Task {
      guard Phone.shared.asking == nil, let window, !window.isHidden else { return }
      pages?.accessibilityElementsHidden = false
      if window.isKeyWindow { pages?.makeKey() }
      window.isHidden = true
    }
  }

  private var pages: UIWindow? { window?.windowScene?.windows.first { $0.windowLevel == .normal } }

  private struct Sheet: View {
    let phone: Phone
    let front: Front

    var body: some View {
      Color.clear
        .sheet(
          item: Binding(get: { phone.asking.map(AskSheet.Asking.init) }, set: { phone.asking = $0?.id }),
          onDismiss: { AskWindow.shared.gone() }
        ) { asking in
          AskSheet(phone: phone, id: asking.id)
            .sheetNamed("ask")
            .environment(\.scenePhase, front.phase)
            .presentationDetents([.medium, .large])
            .presentationCornerRadius(SIS.radius)
        }
        .environment(\.openURL, phone.links)
        .preferredColorScheme(.dark)
    }
  }
}

/// Puts the ask's window up as one is asked for. A view of its own: read by the root, each ask would
/// have it made again, pages and all.
struct AskOpener: View {
  let phone: Phone

  var body: some View {
    Color.clear
      .onChange(of: phone.asking, initial: true) { _, asking in if asking != nil { AskWindow.shared.show(phone) } }
  }
}
