import AVFoundation
import SwiftUI
import UIKit
import WebKit

// What's live in a widget: a camera or a stream, a model, a video, a sound, a page.

/// A live picture with its plate near its top and its band along its foot, both on black whatever
/// the look, as a printer's camera is.
struct JotFeed: View {
  let node: JotNode
  let feed: Jot.Feed
  @Environment(\.jot) private var widget
  /// The last frame's size in pixels, and what it said of itself.
  @State private var frame: (size: CGSize, facts: JSON) = (.zero, .null)

  var body: some View {
    // One that takes hands is shown whole, in its frame's own shape once there's a frame.
    let ratio = Double(node.shape ?? node.own.style.aspect ?? feed.ratio)
    ZStack(alignment: .topLeading) {
      Group {
        if feed.tool.isEmpty {
          StreamScreen(src: feed.src, kind: feed.kind, every: feed.every, ratio: ratio, whole: feed.inputs) { came($0, .null) }
        } else {
          FeedScreen(
            call: PartCall(app: widget?.app ?? "", tool: feed.tool, args: feed.args), asked: feed.every, ratio: ratio,
            whole: feed.inputs, framed: feed.inputs ? { came($0, $1) } : nil)
        }
      }
      .frame(maxHeight: .infinity)
      .background(Color.black)
      .overlay { if feed.inputs { FeedInputs(picture: frame.size) { sent($0) } } }
      .overlay(alignment: .bottomLeading) {
        if !feed.error.isEmpty {
          Text(feed.error).font(SIS.text(SIS.Size.caption)).foregroundStyle(.white).padding(.horizontal, 8).padding(.vertical, 4)
            .background(Color.black.opacity(0.6), in: RoundedRectangle(cornerRadius: SIS.controlRadius)).padding(SIS.gap)
        }
      }
      .when(!feed.label.isEmpty) { $0.accessibilityElement(children: .ignore).accessibilityLabel(feed.label).accessibilityAddTraits(.isImage) }
      if let first = node.kids.first {
        plate(first).fixedSize(horizontal: false, vertical: true).environment(\.plate, .tab).environment(\.jotInk, .white).environment(\.colorScheme, .dark)
          .padding(.top, 8)
          .padding(.trailing, 8)
      }
      if node.kids.count > 1 {
        JotKids(node.kids.dropFirst())
          // As tall as it is: the picture and its plate show over it.
          .fixedSize(horizontal: false, vertical: true)
          .environment(\.plate, .under)
          .background(Color.black)
          .environment(\.colorScheme, .dark)
          .environment(\.jotInk, .white)
          .frame(maxHeight: .infinity, alignment: .bottom)
      }
    }
    .onChange(of: feed.inputs) { _, now in if !now { node.shape = nil } }
  }

  /// What's near its top: a Row's own plate from its edge, anything else on one like it.
  @ViewBuilder private func plate(_ first: JotNode) -> some View {
    switch first.own.part {
    case .row: JotView(node: first)
    case .flow where first.kids.isEmpty: EmptyView()
    default:
      JotKids([first])
        .padding(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 10))
        .background(Color.black, in: UnevenRoundedRectangle(bottomTrailingRadius: 6, topTrailingRadius: 6))
    }
  }

  private func came(_ size: CGSize, _ facts: JSON) {
    frame = (size, facts)
    let shape = feed.inputs && size.width > 0 && size.height > 0 ? size.width / size.height : nil
    if shape != node.shape { node.shape = shape }
  }

  /// What was done, with what the frame it was done on says of itself (a session), its bytes left out.
  private func sent(_ done: [String: JSON]) {
    var facts = frame.facts.object
    for key in ["data", "at", "mime", "type"] { facts[key] = nil }
    widget?.send(node.id, .input(.object(facts.merging(done) { _, new in new })))
  }
}

/// Presses, a finger's scroll and keys on a live picture, told in its pixels. Its keyboard comes up
/// by the key in its corner.
struct FeedInputs: View {
  let picture: CGSize
  let sent: ([String: JSON]) -> Void
  @State private var typing = false
  @State private var last = CGPoint.zero

  var body: some View {
    GeometryReader { g in
      Color.clear.contentShape(.rect)
        .gesture(
          SpatialTapGesture().onEnded { tap in
            if let at = at(tap.location, g.size) { sent(["kind": "click", "mods": []].merging(at) { a, _ in a }) }
          })
        .gesture(
          JotPan(axis: .both, tall: .infinity) { phase, now, by, _ in
            if phase == .start { last = .zero }
            guard phase != .cancel, let at = at(now, g.size) else { return }
            let k = scale(g.size)
            // A finger up the picture scrolls it down.
            sent(
              ["kind": "wheel", "mods": [], "dx": .number(Double((last.x - by.x) / k)), "dy": .number(Double((last.y - by.y) / k))].merging(at) { a, _ in a })
            last = by
          }
        )
    }
    .background { FeedKeys(on: $typing, sent: sent).frame(width: 1, height: 1).allowsHitTesting(false) }
    .overlay(alignment: .bottomTrailing) {
      Button { typing.toggle() } label: { Image(systemName: typing ? "keyboard.chevron.compact.down" : "keyboard").contentShape(Reach()) }
        .buttonStyle(KeyStyle())
        .accessibilityLabel(typing ? "Put the keyboard away" : "Type")
        .padding(SIS.gap)
    }
  }

  private func scale(_ box: CGSize) -> CGFloat {
    picture.width > 0 && picture.height > 0 ? max(min(box.width / picture.width, box.height / picture.height), 0.0001) : 1
  }

  private func at(_ p: CGPoint, _ box: CGSize) -> [String: JSON]? {
    Self.at(p, box, picture).map { ["x": .number(Double($0.x)), "y": .number(Double($0.y))] }
  }

  /// A place in the box, in the pixels of the whole picture in its middle; none off it, or before there's one.
  static func at(_ p: CGPoint, _ box: CGSize, _ picture: CGSize) -> CGPoint? {
    guard picture.width > 0, picture.height > 0, box.width > 0, box.height > 0 else { return nil }
    let k = min(box.width / picture.width, box.height / picture.height)
    let (x, y) = ((p.x - (box.width - picture.width * k) / 2) / k, (p.y - (box.height - picture.height * k) / 2) / k)
    // Half a pixel's grace at its edges.
    guard x > -0.5, y > -0.5, x < picture.width + 0.5, y < picture.height + 0.5 else { return nil }
    return CGPoint(x: min(max(0, x.rounded()), picture.width - 1), y: min(max(0, y.rounded()), picture.height - 1))
  }
}

/// Takes the keyboard for a live picture.
private struct FeedKeys: UIViewRepresentable {
  @Binding var on: Bool
  let sent: ([String: JSON]) -> Void

  func makeUIView(context: Context) -> Keys { Keys() }

  func updateUIView(_ view: Keys, context: Context) {
    view.sent = sent
    view.gone = { if on { on = false } }
    if on != view.isFirstResponder {
      let on = on
      DispatchQueue.main.async { if on { view.becomeFirstResponder() } else { view.resignFirstResponder() } }
    }
  }

  final class Keys: UIView, UIKeyInput {
    var sent: ([String: JSON]) -> Void = { _ in }
    var gone: () -> Void = {}
    let hasText = true
    var autocorrectionType: UITextAutocorrectionType = .no
    var autocapitalizationType: UITextAutocapitalizationType = .none
    var spellCheckingType: UITextSpellCheckingType = .no
    override var canBecomeFirstResponder: Bool { true }

    func insertText(_ text: String) {
      if text == "\n" { key("Enter") } else { sent(["kind": "text", "text": .string(text)]) }
    }

    func deleteBackward() { key("Backspace") }

    private func key(_ name: String) { sent(["kind": "key", "key": .string(name), "mods": []]) }

    override func resignFirstResponder() -> Bool {
      let did = super.resignFirstResponder()
      if did { DispatchQueue.main.async { self.gone() } }
      return did
    }

    /// An attached keyboard's keys that write nothing.
    override var keyCommands: [UIKeyCommand]? {
      [
        UIKeyCommand.inputUpArrow: "ArrowUp", UIKeyCommand.inputDownArrow: "ArrowDown", UIKeyCommand.inputLeftArrow: "ArrowLeft",
        UIKeyCommand.inputRightArrow: "ArrowRight", UIKeyCommand.inputEscape: "Escape", "\t": "Tab",
      ].map { input, name in
        let command = UIKeyCommand(title: name, action: #selector(took(_:)), input: input, propertyList: name)
        command.wantsPriorityOverSystemBehavior = true
        return command
      }
    }

    @objc private func took(_ command: UIKeyCommand) { if let name = command.propertyList as? String { key(name) } }
  }
}

// MARK: Streams

/// A stream at an address: stills again and again, motion JPEG, HLS, or WebRTC (WHEP), which on
/// iOS only WebKit speaks.
struct StreamScreen: View {
  let src: String
  let kind: String
  /// Between stills, in ms.
  let every: Double
  let ratio: Double
  /// All of it in sight, rather than filling its box.
  var whole = false
  var framed: (CGSize) -> Void = { _ in }
  @Environment(\.scenePhase) private var phase
  @State private var frame: UIImage?
  @State private var error: String?

  /// Its kind, or what its address says it is; an MJPEG at a plain address is known by its answer.
  static func kind(_ kind: String, _ src: String) -> String {
    if !kind.isEmpty { return kind }
    let path = src.split(separator: "?").first?.lowercased() ?? ""
    if path.hasSuffix(".m3u8") { return "hls" }
    if path.hasSuffix("/whep") || path.contains("/whep/") { return "whep" }
    return "still"
  }

  private struct Asking: Equatable {
    let src: String
    let every: Double
    let on: Bool
  }

  var body: some View {
    let kind = Self.kind(kind, src)
    Color.black.aspectRatio(ratio, contentMode: .fit).frame(maxWidth: .infinity)
      .overlay {
        if let url = HouseBasic.media(src) {
          switch kind {
          case "hls": LivePlayer(url: url, on: phase != .background, framed: framed) { error = $0 }
          case "whep": WhepPage(url: url)
          default: if let frame { Image(uiImage: frame).resizable().aspectRatio(contentMode: whole ? .fit : .fill) }
          }
        }
      }
      .clipped()
      .overlay {
        if let error {
          Text(error).font(SIS.text(SIS.Size.caption)).foregroundStyle(.white).multilineTextAlignment(.center).padding(.horizontal, SIS.inset)
        }
      }
      .task(id: Asking(src: src, every: every, on: phase == .active)) {
        guard phase == .active, kind != "hls", kind != "whep", let url = HouseBasic.media(src) else { return }
        await pictures(url)
      }
  }

  private func pictures(_ url: URL) async {
    while !Task.isCancelled {
      do {
        for try await image in MotionJpeg.frames(url) {
          frame = image
          error = nil
          framed(CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale))
        }
      } catch {
        if Task.isCancelled { return }
        frame = nil
        self.error = error.localizedDescription
      }
      try? await Task.sleep(for: .milliseconds(max(250, every)))
    }
  }
}

/// Pictures from an address as they come: a still is one, motion JPEG one after another.
nonisolated enum MotionJpeg {
  static func frames(_ url: URL) -> AsyncThrowingStream<UIImage, Error> {
    // A slow screen takes the newest, never a queue of old ones.
    AsyncThrowingStream(bufferingPolicy: .bufferingNewest(1)) { out in
      let reading = Reading(out)
      let session = URLSession(configuration: .ephemeral, delegate: reading, delegateQueue: nil)
      var request = URLRequest(url: url)
      request.cachePolicy = .reloadIgnoringLocalCacheData
      let task = session.dataTask(with: request)
      out.onTermination = { _ in
        task.cancel()
        session.invalidateAndCancel()
      }
      task.resume()
    }
  }

  /// JPEGs cut out of bytes as they arrive, each from its start mark to its end one.
  struct Cutter {
    private var held = Data()
    private var from = 0
    private static let start = Data([0xFF, 0xD8, 0xFF])
    private static let end = Data([0xFF, 0xD9])

    mutating func add(_ data: Data) -> [Data] {
      held.append(data)
      var cut: [Data] = []
      while let first = held.range(of: Self.start), let last = held.range(of: Self.end, in: max(first.upperBound, from)..<held.endIndex) {
        cut.append(held.subdata(in: first.lowerBound..<last.upperBound))
        held = held.subdata(in: last.upperBound..<held.endIndex)
        from = 0
      }
      from = max(0, held.count - 1)
      // Not a JPEG at all: nothing to hold on to.
      if held.count > 20_000_000 { held = Data() }
      return cut
    }
  }

  private final class Reading: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    // Only touched on the session's own queue, one call at a time.
    private let out: AsyncThrowingStream<UIImage, Error>.Continuation
    private var cutter = Cutter()
    private var whole = Data()
    private var many = false

    init(_ out: AsyncThrowingStream<UIImage, Error>.Continuation) { self.out = out }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
      if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
        out.finish(throwing: Blobs.Failed(reason: "Camera said \(http.statusCode)"))
        return completionHandler(.cancel)
      }
      let type = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Type") ?? response.mimeType ?? ""
      many = many || type.lowercased().hasPrefix("multipart/")
      completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
      guard many else { return whole.append(data) }
      // Only the newest of those that came together.
      if let last = cutter.add(data).last, let image = UIImage(data: last)?.preparingForDisplay() { out.yield(image) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
      if let error { return out.finish(throwing: error) }
      if !many {
        guard let image = UIImage(data: whole)?.preparingForDisplay() else { return out.finish(throwing: Blobs.Failed(reason: "Not a picture")) }
        out.yield(image)
      }
      out.finish()
    }
  }
}

/// An HLS stream, silent, playing while it's shown.
private struct LivePlayer: UIViewRepresentable {
  let url: URL
  let on: Bool
  let framed: (CGSize) -> Void
  let failed: (String?) -> Void

  func makeUIView(context: Context) -> Screen { Screen() }

  func updateUIView(_ view: Screen, context: Context) {
    view.framed = framed
    view.failed = failed
    view.play(url)
    if on { view.player?.play() } else { view.player?.pause() }
  }

  static func dismantleUIView(_ view: Screen, coordinator: ()) { view.player?.pause() }

  final class Screen: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var framed: (CGSize) -> Void = { _ in }
    var failed: (String?) -> Void = { _ in }
    private(set) var player: AVPlayer?
    private var url: URL?
    private var watching: [NSKeyValueObservation] = []

    func play(_ url: URL) {
      guard url != self.url else { return }
      self.url = url
      let player = AVPlayer(url: url)
      player.isMuted = true
      self.player = player
      (layer as? AVPlayerLayer)?.player = player
      (layer as? AVPlayerLayer)?.videoGravity = .resizeAspectFill
      guard let item = player.currentItem else { return }
      watching = [
        item.observe(\.presentationSize) { [weak self] item, _ in
          let size = item.presentationSize
          Task { @MainActor in if size.width > 0 { self?.framed(size) } }
        },
        item.observe(\.status) { [weak self] item, _ in
          let words = item.status == .failed ? item.error?.localizedDescription ?? "The stream didn't load" : nil
          Task { @MainActor in self?.failed(words) }
        },
      ]
    }
  }
}

/// A WHEP stream in a page of its own: WebRTC on iOS is WebKit's alone.
private struct WhepPage: UIViewRepresentable {
  let url: URL

  func makeUIView(context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []
    let view = WKWebView(frame: .zero, configuration: config)
    view.isOpaque = false
    view.backgroundColor = .black
    view.scrollView.isScrollEnabled = false
    view.isUserInteractionEnabled = false
    return view
  }

  func updateUIView(_ view: WKWebView, context: Context) {
    guard context.coordinator.url != url else { return }
    context.coordinator.url = url
    let quoted = String(decoding: JSON.string(url.absoluteString).data, as: UTF8.self).replacing("<", with: "\\u003c")
    // Its own address is the page's, so asking it isn't another site's asking.
    view.loadHTMLString(
      """
      <!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>html,body{margin:0;height:100%;background:#000}video{width:100%;height:100%;object-fit:cover}</style>
      <video autoplay muted playsinline></video>
      <script>
      const src = \(quoted), video = document.querySelector("video");
      let pc;
      const again = () => { pc && pc.close(); setTimeout(start, 2000); };
      async function start() {
        try {
          pc = new RTCPeerConnection();
          pc.addTransceiver("video", { direction: "recvonly" });
          pc.ontrack = (e) => { video.srcObject = e.streams[0] || new MediaStream([e.track]); video.play(); };
          pc.onconnectionstatechange = () => { if (["failed", "disconnected"].includes(pc.connectionState)) again(); };
          await pc.setLocalDescription(await pc.createOffer());
          await new Promise((done) => {
            if (pc.iceGatheringState === "complete") return done();
            pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && done();
            setTimeout(done, 1500);
          });
          const answer = await fetch(src, { method: "POST", headers: { "Content-Type": "application/sdp" }, body: pc.localDescription.sdp });
          if (!answer.ok) throw new Error(answer.status);
          await pc.setRemoteDescription({ type: "answer", sdp: await answer.text() });
        } catch { again(); }
      }
      start();
      </script>
      """, baseURL: url)
  }

  static func dismantleUIView(_ view: WKWebView, coordinator: Shown) { view.loadHTMLString("", baseURL: nil) }
  func makeCoordinator() -> Shown { Shown() }
  final class Shown { var url: URL? }
}

// MARK: Models, videos, sounds, pages

/// A 3D model in the house's studio.
struct JotModel: View {
  let model: Jot.Model

  var body: some View {
    ModelStudio(
      src: model.src, name: model.name,
      look: ModelLook(
        material: model.material.isEmpty ? nil : model.material, color: model.color, layer: model.layer, up: model.up.isEmpty ? nil : model.up),
      busy: model.busy, wrong: model.error, spin: model.spin
    )
    // To the foot of its box, a hair taller than its shape.
    .frame(maxHeight: .infinity)
    .background(SIS.wash)
  }
}

/// A video in its box, or at a video's height.
struct JotVideo: View {
  let node: JotNode
  let video: Jot.Video
  /// Neither its height nor its shape is given.
  let own: Bool
  @Environment(\.jot) private var widget

  var body: some View {
    if let url = HouseBasic.media(video.src) {
      VideoBox(
        url: url, poster: HouseBasic.media(video.poster), autoplay: video.autoplay, muted: video.muted, again: video.again,
        captions: HouseBasic.media(video.captions), played: { widget?.send(node.id, .played($0)) },
        failed: { widget?.send(node.id, .fault($0, line: nil)) }
      )
      .frame(height: own ? SIS.video : nil)
      .clipped()
      .accessibilityElement(children: .contain)
      .accessibilityLabel(video.title.isEmpty ? "Video" : video.title)
    }
  }
}

/// A sound: what it is and who by, over its key, its track and its time.
struct JotAudio: View {
  let node: JotNode
  let audio: Jot.Audio
  @Environment(\.jot) private var widget

  var body: some View {
    VStack(alignment: .leading, spacing: SIS.gap) {
      if !audio.title.isEmpty || !audio.by.isEmpty {
        VStack(alignment: .leading, spacing: 2) {
          if !audio.title.isEmpty { Text(audio.title).font(SIS.text(SIS.Size.body)).foregroundStyle(SIS.ink).lineLimit(1) }
          if !audio.by.isEmpty { Text(audio.by).font(SIS.text(SIS.Size.caption)).foregroundStyle(SIS.ink2).lineLimit(1) }
        }
      }
      AudioLine(url: HouseBasic.media(audio.src)) { widget?.send(node.id, .played($0)) }
    }
    .accessibilityElement(children: .contain)
  }
}

/// HTML an agent wrote, in a page of its own as tall as what's in it: none of its scripts run, and a
/// link in it is opened by the app.
struct JotHtml: View {
  let html: String
  let title: String
  @Environment(\.colorScheme) private var scheme
  @Environment(\.openURL) private var openURL
  @State private var tall: CGFloat = 1

  var body: some View {
    StillPage(html: PageTheme.page(html, dark: scheme == .dark), open: { openURL($0) }) { if abs($0 - tall) > 0.5 { tall = $0 } }
      .frame(height: tall)
      .frame(maxWidth: .infinity)
      .when(!title.isEmpty) { $0.accessibilityLabel(title) }
  }
}

private struct StillPage: UIViewRepresentable {
  let html: String
  let open: (URL) -> Void
  let sized: (CGFloat) -> Void

  func makeCoordinator() -> Reader { Reader() }

  func makeUIView(context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.defaultWebpagePreferences.allowsContentJavaScript = false
    let view = WKWebView(frame: .zero, configuration: config)
    view.isOpaque = false
    view.backgroundColor = .clear
    view.scrollView.backgroundColor = .clear
    view.scrollView.isScrollEnabled = false
    view.navigationDelegate = context.coordinator
    context.coordinator.watch(view)
    return view
  }

  func updateUIView(_ view: WKWebView, context: Context) {
    let reader = context.coordinator
    (reader.open, reader.sized) = (open, sized)
    guard reader.html != html else { return }
    reader.html = html
    let wide = html.replacing("<head>", with: "<head><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">", maxReplacements: 1)
    view.loadHTMLString(wide, baseURL: nil)
  }

  final class Reader: NSObject, WKNavigationDelegate {
    var html: String?
    var open: (URL) -> Void = { _ in }
    var sized: (CGFloat) -> Void = { _ in }
    private var watching: [NSKeyValueObservation] = []

    /// Its height again whenever what's in it, or its width, changes.
    func watch(_ view: WKWebView) {
      watching = [
        view.scrollView.observe(\.contentSize) { [weak self, weak view] _, _ in
          MainActor.assumeIsolated { if let view { self?.measure(view) } }
        }
      ]
    }

    private func measure(_ view: WKWebView) {
      view.evaluateJavaScript("document.body ? document.body.getBoundingClientRect().height : 0") { [weak self] got, _ in
        if let tall = got as? Double, tall > 0 { self?.sized(CGFloat(tall.rounded(.up))) }
      }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { measure(webView) }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
      guard action.navigationType == .linkActivated, let url = action.request.url else {
        return action.request.url?.scheme == "about" ? .allow : .cancel
      }
      open(url)
      return .cancel
    }
  }
}
