import SwiftUI
import UIKit
import WebKit

/// Pictures by address as a widget gives them: a link, one of the core's blobs, or bytes written in
/// it (`data:`); an SVG drawn once by WebKit, which has the system's only drawing of them.
@MainActor enum JotPictures {
  private static let kept: NSCache<NSString, UIImage> = {
    let cache = NSCache<NSString, UIImage>()
    cache.countLimit = 120
    return cache
  }()

  static func cached(_ src: String) -> UIImage? { kept.object(forKey: src as NSString) }

  /// Written in the widget, or an SVG: drawn here rather than fetched by what shows it.
  static func drawn(_ src: String) -> Bool { src.hasPrefix("data:") || src.split(separator: "?").first?.lowercased().hasSuffix(".svg") == true }

  static func load(_ src: String) async throws -> UIImage {
    if let image = cached(src) { return image }
    let (data, type) = try await bytes(src)
    let image: UIImage
    if type.contains("svg") || data.prefix(400).range(of: Data("<svg".utf8)) != nil {
      image = try await SvgDrawer.shared.draw(String(decoding: data, as: UTF8.self), size: nil)
    } else {
      guard let made = await decoded(data) else { throw Blobs.Failed(reason: "Not a picture") }
      image = made
    }
    kept.setObject(image, forKey: src as NSString)
    return image
  }

  /// Turned as a widget has it.
  static func turned(_ image: UIImage, _ turn: Jot.Turn) -> UIImage {
    guard turn != Jot.Turn() else { return image }
    let side = (turn.by / 90) % 2 != 0
    let size = side ? CGSize(width: image.size.height, height: image.size.width) : image.size
    let format = UIGraphicsImageRendererFormat()
    format.scale = image.scale
    return UIGraphicsImageRenderer(size: size, format: format).image { drawn in
      let cg = drawn.cgContext
      cg.translateBy(x: size.width / 2, y: size.height / 2)
      cg.scaleBy(x: turn.across ? -1 : 1, y: turn.down ? -1 : 1)
      cg.rotate(by: CGFloat(turn.by) * .pi / 180)
      image.draw(in: CGRect(x: -image.size.width / 2, y: -image.size.height / 2, width: image.size.width, height: image.size.height))
    }
  }

  @concurrent nonisolated private static func decoded(_ data: Data) async -> UIImage? { UIImage(data: data)?.preparingForDisplay() }

  private static func bytes(_ src: String) async throws -> (Data, String) {
    if src.hasPrefix("data:") {
      guard let read = data(src) else { throw Blobs.Failed(reason: "Bad picture") }
      return read
    }
    guard let url = HouseBasic.media(src) else { throw Blobs.Failed(reason: "Bad link") }
    let (data, response) = try await URLSession.shared.data(from: url)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 200
    guard status == 200 else { throw Blobs.Failed(reason: "Didn't load (\(status))") }
    return (data, response.mimeType ?? "")
  }

  /// A `data:` address's bytes and type.
  nonisolated static func data(_ src: String) -> (Data, String)? {
    guard src.hasPrefix("data:"), let comma = src.firstIndex(of: ",") else { return nil }
    let head = src[src.index(src.startIndex, offsetBy: 5)..<comma].lowercased()
    let body = String(src[src.index(after: comma)...])
    let type = head.split(separator: ";").first.map(String.init) ?? "text/plain"
    if head.hasSuffix(";base64") { return Data(base64Encoded: body.removingPercentEncoding ?? body, options: .ignoreUnknownCharacters).map { ($0, type) } }
    return (Data((body.removingPercentEncoding ?? body).utf8), type)
  }

  /// One as a file, for the system to open.
  static func file(_ src: String) async -> URL? {
    guard let image = try? await load(src), let data = image.pngData() else { return nil }
    let key = String(src.utf8.reduce(UInt64(5381)) { ($0 &* 33) &+ UInt64($1) }, radix: 16)
    let folder = URL.cachesDirectory.appending(path: "jot-pictures/\(key)", directoryHint: .isDirectory)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let to = folder.appending(path: "Image.png")
    return (try? data.write(to: to)) == nil ? nil : to
  }
}

/// A picture from a widget: in the box its style gives it by its `fit`, else as wide as its cell at
/// its own shape.
struct JotImage: View {
  let node: JotNode
  let image: Jot.Image
  /// Both its sides come from its style.
  let boxed: Bool
  @Environment(\.jot) private var widget
  @State private var loaded: (Asked, image: UIImage)?
  @State private var failed: String?

  private struct Asked: Equatable {
    let src: String
    let turn: Jot.Turn
  }

  private var asked: Asked { Asked(src: image.src, turn: image.turn) }

  var body: some View {
    let shown = loaded?.0 == asked ? loaded?.image : image.turn == Jot.Turn() ? JotPictures.cached(image.src) : nil
    let missing = failed == image.src
    Group {
      if boxed {
        ground(shown, missing).overlay { if let shown { fitted(shown) } }.clipped()
      } else if let shown {
        Image(uiImage: shown).resizable().aspectRatio(contentMode: .fit).frame(maxWidth: .infinity)
      } else if missing, image.alt.isEmpty {
        // One that can't come, with no words for it and no shape to keep, takes no room.
        Color.clear.frame(height: 0)
      } else {
        ground(nil, missing).aspectRatio(16 / 9, contentMode: .fit).frame(maxWidth: .infinity)
      }
    }
    .accessibilityElement()
    .accessibilityAddTraits(.isImage)
    .accessibilityLabel(image.alt)
    .accessibilityHidden(image.alt.isEmpty)
    .task(id: asked) {
      let asked = asked
      guard !asked.src.isEmpty else { return failed = "" }
      for go in 0... {
        do {
          let got = try await JotPictures.load(asked.src)
          if node.own.on.size { widget?.send(node.id, .loaded(got.size)) }
          loaded = (asked, JotPictures.turned(got, asked.turn))
          return
        } catch {
          if Task.isCancelled { return }
          failed = asked.src
          guard await SvgDrawer.again(go, after: error) else { return }
        }
      }
    }
  }

  /// What's there before it comes, and its words once it can't.
  private func ground(_ shown: UIImage?, _ failed: Bool) -> some View {
    (shown == nil ? SIS.selected : .clear)
      .overlay {
        if shown == nil, failed, !image.alt.isEmpty {
          Text(image.alt).font(SIS.text(SIS.Size.label)).foregroundStyle(SIS.ink3).lineLimit(1).padding(.horizontal, SIS.gap)
        }
      }
  }

  @ViewBuilder private func fitted(_ shown: UIImage) -> some View {
    switch image.fit {
    case .cover: Image(uiImage: shown).resizable().scaledToFill()
    case .contain: Image(uiImage: shown).resizable().scaledToFit()
    case .fill: Image(uiImage: shown).resizable()
    }
  }
}

/// An SVG at its own size, shrunk to the width there is.
struct SvgPicture: View {
  let svg: String
  let size: CGSize
  @State private var drawn: (svg: String, image: UIImage)?

  var body: some View {
    if svg.isEmpty || size.width <= 0 || size.height <= 0 {
      // Asked for: its box says how wide it can be.
      Color.clear.frame(height: 1).frame(maxWidth: .infinity)
    } else {
      Color.clear
        .aspectRatio(size.width / size.height, contentMode: .fit)
        .frame(maxWidth: size.width * SIS.scale)
        .overlay { if let drawn { Image(uiImage: drawn.image).resizable().scaledToFit() } }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: svg) {
          for go in 0... {
            do {
              drawn = (svg, try await SvgDrawer.shared.draw(svg, size: size))
              return
            } catch { guard await SvgDrawer.again(go, after: error) else { return } }
          }
        }
    }
  }
}

/// Draws SVGs one at a time in a web view of no network and no scripts, as pictures.
@MainActor final class SvgDrawer: NSObject, WKNavigationDelegate {
  static let shared = SvgDrawer()
  private var view: WKWebView?
  private var last: Task<UIImage, Error>?
  private var made: CheckedContinuation<Data, Error>?
  private var paper = WKPDFConfiguration()
  private var late: Task<Void, Never>?
  /// How long each try may take: the second, in a web view of its own, longer.
  private let patience: [Duration]

  /// WebKit didn't draw one, and may the next time: whatever is in an SVG, a page with it is drawn.
  struct Undrawn: LocalizedError {
    let why: String
    var errorDescription: String? { "Didn't draw" }
  }

  init(patience: [Duration] = [.seconds(15), .seconds(30)]) { self.patience = patience }

  func draw(_ svg: String, size: CGSize?) async throws -> UIImage {
    let before = last
    let mine = Task { [weak self] () throws -> UIImage in
      _ = try? await before?.value
      var why = "never tried"
      for wait in self?.patience ?? [] {
        do {
          guard let self else { break }
          return try await self.drawn(svg, size: size ?? Self.size(svg), within: wait)
        } catch {
          why = "\(error)"
          self?.drop()
        }
      }
      throw Undrawn(why: why)
    }
    last = mine
    return try await mine.value
  }

  /// Drawn again after one that failed: soon, then each minute, for as long as it's shown. Whether to.
  static func again(_ go: Int, after error: Error) async -> Bool {
    guard error is Undrawn, !Task.isCancelled else { return false }
    return (try? await Task.sleep(for: .seconds(go == 0 ? 2 : go == 1 ? 15 : 60))) != nil
  }

  private func drawn(_ svg: String, size: CGSize, within: Duration) async throws -> UIImage {
    // Big enough to be sharp at the phone's width.
    let k = max(1, min(4, 430 / max(size.width, 1)))
    let box = CGSize(width: ceil(size.width * k), height: ceil(size.height * k))
    let page = await Self.page(svg, box)
    let view = self.view ?? fresh()
    self.view = view
    view.frame = CGRect(origin: .zero, size: box)
    // WebKit draws nothing for a view in no window: it's behind everything in the app's own meanwhile.
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    guard let window = scenes.flatMap(\.windows).first(where: { !$0.isHidden && $0.windowLevel == .normal }) ?? scenes.first?.windows.first else {
      throw Undrawn(why: "no window")
    }
    window.insertSubview(view, at: 0)
    defer { view.removeFromSuperview() }
    paper = WKPDFConfiguration()
    paper.rect = CGRect(origin: .zero, size: box)
    paper.allowTransparentBackground = true
    let pdf = try await withCheckedThrowingContinuation { (done: CheckedContinuation<Data, Error>) in
      made = done
      view.loadHTMLString(page, baseURL: nil)
      // One that never ends would hold up every one after it.
      late = Task { [weak self] in
        guard (try? await Task.sleep(for: within)) != nil else { return }
        self?.settle(.failure(Undrawn(why: "not in \(within)")))
      }
    }
    return try await Self.printed(pdf, size: size, sharp: k * 2)
  }

  /// The page it's drawn on, as an image, so nothing in it runs or fetches.
  @concurrent nonisolated private static func page(_ svg: String, _ box: CGSize) async -> String {
    """
    <!doctype html><meta name="viewport" content="width=\(Int(box.width)), initial-scale=1"><style>html,body{margin:0;background:transparent}\
    img{display:block;width:\(Int(box.width))px;height:\(Int(box.height))px}</style>\
    <img src="data:image/svg+xml;base64,\(Data(svg.utf8).base64EncodedString())">
    """
  }

  /// A PDF's first page as a picture of `size`, `sharp` pixels a point, made away from the main thread.
  @concurrent nonisolated static func printed(_ pdf: Data, size: CGSize, sharp: CGFloat) async throws -> UIImage {
    guard let from = CGDataProvider(data: pdf as CFData), let page = CGPDFDocument(from)?.page(at: 1) else { throw Undrawn(why: "no page") }
    let whole = page.getBoxRect(.mediaBox)
    let format = UIGraphicsImageRendererFormat()
    format.scale = sharp
    format.opaque = false
    return UIGraphicsImageRenderer(size: size, format: format).image { drawn in
      let cg = drawn.cgContext
      cg.translateBy(x: 0, y: size.height)
      cg.scaleBy(x: size.width / max(whole.width, 1), y: -size.height / max(whole.height, 1))
      cg.translateBy(x: -whole.minX, y: -whole.minY)
      cg.drawPDFPage(page)
    }
  }

  private func fresh() -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.defaultWebpagePreferences.allowsContentJavaScript = false
    let view = WKWebView(frame: .zero, configuration: config)
    view.isOpaque = false
    view.backgroundColor = .clear
    view.scrollView.backgroundColor = .clear
    view.isUserInteractionEnabled = false
    view.accessibilityElementsHidden = true
    view.navigationDelegate = self
    return view
  }

  /// The next is drawn in a web view of its own, and this one is heard no more.
  private func drop() {
    view?.navigationDelegate = nil
    view = nil
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard webView === view else { return }
    // As a page to print, not a picture of the screen, which is blank until WebKit next draws there.
    webView.createPDF(configuration: paper) { [weak self] pdf in
      if webView === self?.view { self?.settle(pdf) }
    }
  }
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { settle(.failure(error)) }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { settle(.failure(error)) }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { settle(.failure(Undrawn(why: "WebKit's process ended"))) }

  private func settle(_ how: Result<Data, Error>) {
    late?.cancel()
    made?.resume(with: how)
    made = nil
  }

  /// The size an SVG says it is, by its `width` and `height`, else its `viewBox`.
  nonisolated static func size(_ svg: String) -> CGSize {
    let head = svg.range(of: "<svg").map { String(svg[$0.lowerBound...].prefix { $0 != ">" }) } ?? ""
    func side(_ name: String) -> CGFloat? {
      guard let regex = try? Regex("\\s\(name)=[\"']([0-9.]+)(?:px)?[\"']"), let found = head.firstMatch(of: regex), let n = found.output[1].substring
      else { return nil }
      return Double(n).map { CGFloat($0) }
    }
    if let w = side("width"), let h = side("height"), w > 0, h > 0 { return CGSize(width: w, height: h) }
    if let box = head.firstMatch(of: /viewBox=["']([^"']+)["']/) {
      let n = box.output.1.split { $0 == " " || $0 == "," }.compactMap { Double($0) }
      if n.count == 4, n[2] > 0, n[3] > 0 { return CGSize(width: n[2], height: n[3]) }
    }
    return CGSize(width: 300, height: 150)
  }
}

/// A picture drawn here (an SVG, one written in its address), filling the room it has.
struct DrawnPicture: View {
  let src: String
  @State private var shown: UIImage?

  var body: some View {
    Color.clear
      .overlay { if let shown = shown ?? JotPictures.cached(src) { Image(uiImage: shown).resizable().scaledToFill() } }
      .clipped()
      .task(id: src) {
        shown = nil
        for go in 0... {
          do {
            shown = try await JotPictures.load(src)
            return
          } catch { guard await SvgDrawer.again(go, after: error) else { return } }
        }
      }
  }
}
