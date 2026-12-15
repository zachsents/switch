import AVFoundation
import UIKit
import UniformTypeIdentifiers

/// What the first open of a space, and the first file shown, would otherwise load on the main
/// thread while the page draws (on the phone, a first open's stall stacks are full of them): the
/// symbols and pictures a chat draws, AVFoundation's classes, and the type database Quick Look reads
/// a file's kind from. Loaded once at launch on a thread of its own; the caches they fill are the
/// process's, so the main thread finds them ready.
nonisolated enum Warm {
  private static let symbols = [
    "archivebox", "arrow.right.to.line", "arrow.up.right.square", "arrow.uturn.backward", "arrowshape.turn.up.left",
    "arrowshape.turn.up.left.fill", "bolt", "bookmark", "brain", "bubble.left.and.bubble.right", "camera", "checkmark",
    "chevron.down", "chevron.right", "chevron.up", "doc", "doc.on.doc", "ellipsis", "exclamationmark.circle.fill", "eye",
    "face.smiling", "folder", "gauge", "hand.thumbsdown.fill", "hand.thumbsup.fill", "heart.fill", "link", "magnifyingglass",
    "minus.circle", "pencil", "photo", "photo.on.rectangle", "play.fill", "plus", "plus.circle", "quote.opening",
    "sidebar.left", "square.and.arrow.up", "square.grid.2x2", "stop.circle", "text.bubble", "text.magnifyingglass",
    "tray.and.arrow.up", "wallet.pass", "xmark",
  ]
  private static let pictures = ["TapbackYes", "TapbackNo", "GalleryDial", "SliderThumb"]
  /// The kinds of file a chat holds most.
  private static let kinds = ["pdf", "png", "jpg", "heic", "mov", "mp4", "txt", "md", "csv", "zip", "stl", "usdz", "m4a"]

  static func atLaunch() {
    DispatchQueue.global(qos: .utility).async {
      for name in symbols { _ = UIImage(systemName: name) }
      for name in pictures { _ = UIImage(named: name)?.cgImage }
      _ = AVURLAsset.audiovisualTypes()
      _ = AVPlayer.instancesRespond(to: #selector(AVPlayer.play))
      _ = AVPlayerItem.instancesRespond(to: #selector(getter: AVPlayerItem.status))
      for ext in kinds { _ = UTType(filenameExtension: ext)?.preferredMIMEType }
      kindOf(URL.temporaryDirectory.appending(path: "warm.txt"), make: true)
    }
  }

  /// The keyboard's first bring-up loads its settings for the language on the main thread as the
  /// field takes focus (on the phone, a 152 ms stall, all UIKit's). What the public API reaches of
  /// that is asked once here, at an idle moment after launch, so the first tap finds more of it
  /// loaded. Nothing takes focus.
  @MainActor static func keyboard() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
      MainActor.assumeIsolated {
        guard UIApplication.shared.applicationState == .active else { return }
        _ = UITextInputMode.activeInputModes.map(\.primaryLanguage)
        let field = UITextField()
        field.autocorrectionType = .yes
        _ = field.textInputMode
        _ = field.inputAssistantItem.leadingBarButtonGroups
        _ = UITextChecker.availableLanguages
      }
    }
  }

  /// A file's kind as Quick Look reads it, read here first, off the main thread: a preview asks the
  /// type database for it on the main thread, and the first ask of a launch waits on the system's
  /// service (on the phone, a 174 ms stall opening a file).
  static func kindOf(_ url: URL, make: Bool = false) {
    if make, !FileManager.default.fileExists(atPath: url.path) { try? Data("warm".utf8).write(to: url) }
    if let type = try? url.resourceValues(forKeys: [.contentTypeKey, .localizedTypeDescriptionKey]).contentType {
      _ = type.conforms(to: .audiovisualContent)
      _ = AVURLAsset.isPlayableExtendedMIMEType(type.preferredMIMEType ?? "")
    }
    _ = UTType(filenameExtension: url.pathExtension)
  }

  /// A file made ready for Quick Look off the main thread, then handed back: what opens it sets its
  /// preview once this returns.
  static func forPreview(_ url: URL) async -> URL {
    await Task.detached(priority: .userInitiated) {
      kindOf(url)
      return url
    }.value
  }
}
