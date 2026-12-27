import QuickLook
import SwiftUI
import Synchronization

/// Pictures whole in Quick Look, opened without waiting for them: each as it's drawn here till its file
/// is, the one on screen brought down first and then those beside it (on one bar of LTE each is some
/// ten seconds). SwiftUI's own waits for its files, and goes to another picture when they change.
final class Album: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
  /// The one that's open: Quick Look holds on to neither its source nor its delegate.
  private static var open: Album?

  private let pictures: [Picture]
  private let pages: [Page]
  private let quick = QLPreviewController()
  /// The one on screen, or to be: Quick Look's own is NSNotFound till it has drawn one.
  private var at: Int
  /// When it came there.
  private var since = Date.distantPast
  /// When Quick Look was asked in. It waits till it has something drawn, on nothing till then.
  private var asked: Date?
  /// On screen, or on its way: UIKit drops one asked for as something else comes in, and never says so.
  private var showing: Bool { quick.presentingViewController != nil || (asked?.timeIntervalSinceNow ?? -.infinity) > -3 }
  /// All the way in.
  private var up = false
  private var turned: NSKeyValueObservation?
  private var coming: [Int: Task<Void, Never>] = [:]
  /// Those done with: here whole, or never to be.
  private var done: Set<Int> = []
  private let folder = URL.temporaryDirectory.appending(path: "album-\(UUID().uuidString)")
  /// Those still being sent, by links of its own: the app's go once their message is in.
  private var sending: [Int: URL] = [:]

  /// A picture's page: its file, and what's said over it in place of the file's name.
  nonisolated private final class Page: NSObject, QLPreviewItem {
    private struct Shown: Equatable {
      var file: URL?
      var title: String? = "Loading"
    }
    private let shown = Mutex((now: Shown(), drawn: Shown?.none))
    /// Read by Quick Look as it draws the page.
    var previewItemURL: URL? {
      shown.withLock {
        $0.drawn = $0.now
        return $0.now.file
      }
    }
    var previewItemTitle: String? { shown.withLock { $0.now.title } }
    var file: URL? { shown.withLock { $0.now.file } }
    /// Drawn from less than what's here now.
    var stale: Bool { shown.withLock { $0.drawn.map { [now = $0.now] in $0 != now } ?? false } }

    func shows(_ file: URL?, _ title: String?) { shown.withLock { $0.now = Shown(file: file, title: title) } }
    /// From what's here now, though Quick Look reads it only in a moment.
    func drawing() { shown.withLock { $0.drawn = $0.now } }
  }

  private init(_ pictures: [Picture], at: Int) {
    self.pictures = pictures
    self.at = at
    pages = pictures.map { _ in Page() }
    super.init()
    quick.dataSource = self
    quick.delegate = self
    quick.currentPreviewItemIndex = at
    for (i, picture) in pictures.enumerated() {
      guard let local = picture.attachment?.local else { continue }
      let own = folder.appending(path: "\(i)/\(local.lastPathComponent)")
      try? FileManager.default.createDirectory(at: own.deletingLastPathComponent(), withIntermediateDirectories: true)
      if (try? FileManager.default.linkItem(at: local, to: own)) != nil { sending[i] = own }
    }
  }

  /// Opened on picture `at`, over whatever's on screen: whole from the start when it's here, or comes in
  /// a moment.
  static func show(_ pictures: [Picture], at: Int = 0) {
    guard pictures.indices.contains(at), open?.showing != true else { return }
    open?.ended()
    let album = Album(pictures, at: at)
    open = album
    album.next()
    Task {
      try? await Task.sleep(for: .milliseconds(300))
      album.present()
    }
  }

  private func present() {
    guard Self.open === self, asked == nil, let top = Self.top else { return }
    asked = Date()
    quick.overrideUserInterfaceStyle = top.traitCollection.userInterfaceStyle
    turned = quick.observe(\.currentPreviewItemIndex) { [weak self] _, _ in MainActor.assumeIsolated { self?.settle() } }
    top.present(quick, animated: true) { [weak self, quick] in
      // Something else was opened under it before it was in.
      guard let self, Self.open === self else { return quick.dismiss(animated: true) }
      up = true
      settle()
    }
  }

  /// Put away, when something else is opened under it: at once, as what's opened may be a sheet, which
  /// isn't let in while another is on its way out.
  static func close() {
    guard let album = open else { return }
    album.quick.presentingViewController?.dismiss(animated: false)
    album.ended()
  }

  private static var top: UIViewController? {
    var top = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first?.rootViewController
    while let over = top?.presentedViewController, !over.isBeingDismissed { top = over }
    return top
  }

  /// Another came on screen, or its file did.
  private func settle() {
    let on = quick.currentPreviewItemIndex
    if up, on != at, pages.indices.contains(on) { (at, since) = (on, Date()) }
    if !up {
      if done.contains(at) { present() }
    } else if pages[at].stale {
      // Just turned to: once it's in, so there's something of it to stand over it.
      let (i, wait) = (at, 0.4 + since.timeIntervalSinceNow)
      Task {
        if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
        if Self.open === self, at == i, pages[i].stale { again() }
      }
    }
    next()
  }

  /// The page on screen drawn again. Quick Look starts it from nothing: as it was stays over it meanwhile.
  private func again() {
    pages[at].drawing()
    let was = quick.view.snapshotView(afterScreenUpdates: false)
    if let was { quick.view.addSubview(was) }
    quick.refreshCurrentPreviewItem()
    UIView.animate(withDuration: 0.2, delay: 0.5) { was?.alpha = 0 } completion: { _ in was?.removeFromSuperview() }
  }

  /// The one on screen before any other, then those a swipe or two away, one at a time.
  private func next() {
    guard let i = [at, at + 1, at - 1, at + 2, at - 2].first(where: { pages.indices.contains($0) && !done.contains($0) }), coming[i] == nil else {
      return
    }
    coming[i] = Task {
      var tries = 0
      while !Task.isCancelled {
        do {
          let file = if let own = sending[i] { own } else { try await pictures[i].file() }
          let warm = await Warm.forPreview(file)
          return finished(i, warm, nil)
        } catch let never as Blobs.Failed {
          return finished(i, pages[i].file, never.reason)
        } catch {
          // The core's comes once it's back in reach; elsewhere there may be no such place.
          tries += 1
          if tries == 3, !pictures[i].ours { return finished(i, pages[i].file, "Didn't download") }
          try? await Blobs.backInReach()
        }
      }
    }
  }

  /// Nothing more comes of picture `i`: it's here whole, or why it never will be is said.
  private func finished(_ i: Int, _ file: URL?, _ said: String?) {
    guard !Task.isCancelled else { return }
    pages[i].shows(file, said)
    done.insert(i)
    settle()
  }

  private func ended() {
    for task in coming.values { task.cancel() }
    turned = nil
    try? FileManager.default.removeItem(at: folder)
    if Self.open === self { Self.open = nil }
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { pages.count }

  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
    let page = pages[index]
    if page.file == nil, let drawn = pictures[index].drawn, let file = kept(drawn, index) { page.shows(file, page.previewItemTitle) }
    return page
  }

  /// What's drawn of picture `i`, as a file.
  private func kept(_ drawn: UIImage, _ i: Int) -> URL? {
    let clear = ![.none, .noneSkipFirst, .noneSkipLast].contains(drawn.cgImage?.alphaInfo ?? .none)
    let file = folder.appending(path: clear ? "\(i).png" : "\(i).jpg")
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    guard let bytes = clear ? drawn.pngData() : drawn.jpegData(compressionQuality: 0.9), (try? bytes.write(to: file)) != nil else { return nil }
    return file
  }

  func previewControllerDidDismiss(_ controller: QLPreviewController) { ended() }
}
