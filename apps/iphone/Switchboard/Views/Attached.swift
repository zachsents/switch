import AVFoundation
import AVKit
import QuickLook
import SwiftUI

/// What's attached to something said: pictures, videos and models as a gallery (a lone picture as itself), videos and sound
/// playing in place, 3D models to turn, other files by name and size. A tap opens one in Quick Look; a long press offers Quick Look
/// and Share (the share sheet: Save Image, Save to Files, AirDrop).
struct Attached: View {
  let attachments: [Attachment]
  /// The user's, on the right.
  let right: Bool
  /// Kept off the far side, as in a conversation.
  var inset = true
  /// A message's files, once it's in the log: each takes tapbacks.
  var tapbacks: FileTapbacks?
  /// Its gallery one at a time with a track to scrub, not a strip.
  var slider = false

  var body: some View {
    let all = Array(attachments.enumerated())
    let media = all.filter { [.image, .video, .model].contains($0.element.kind) }
    let row = media.count > 1 || media.contains { $0.element.kind == .video }
    let rest = row ? all.filter { ![.image, .video, .model].contains($0.element.kind) } : all
    VStack(alignment: right ? .trailing : .leading, spacing: 8) {
      if row {
        Gallery(
          items: media.map { GalleryItem(picture: Picture(attachment: $0.element)) }, slider: slider, right: right, tapbacks: tapbacks,
          at: media.map(\.offset))
      }
      ForEach(rest, id: \.offset) { i, a in
        let t = tapbacks?.at(i)
        let room = t?.reactions.isEmpty == false
        switch a.kind {
        case .image: BlobImage(attachment: a).modifier(Opens(attachment: a, tapback: t)).modifier(FileBadges(tapback: t, right: right, room: room))
        case .video: VideoTile(attachment: a, height: Gallery.tall).modifier(FileBadges(tapback: t, right: right, room: room, menu: true))
        case .audio: BlobAudio(attachment: a).modifier(Opens(attachment: a, taps: false, tapback: t)).modifier(FileBadges(tapback: t, right: right, room: room))
        case .model: ModelView(attachment: a).modifier(FileBadges(tapback: t, right: right, room: room, menu: true))
        case .file: BlobFile(attachment: a).modifier(Opens(attachment: a, tapback: t)).modifier(FileBadges(tapback: t, right: right, room: room))
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: right ? .trailing : .leading)
    .padding(right ? .leading : .trailing, inset ? (right ? 52 : 36) : 0)
  }
}

/// Tapbacks on a message's files: each one's (by its place among them), the user's ink, and what
/// choosing one does.
struct FileTapbacks {
  var reactions: [Int: Reactions] = [:]
  let ink: Color
  let react: (Int, Reaction) -> Void
  let emoji: (Int) -> Void

  /// File `file`'s, for its menu and badges.
  func at(_ file: Int) -> FileTapback {
    FileTapback(reactions: reactions[file] ?? Reactions(), ink: ink, react: { react(file, $0) }, emoji: { emoji(file) })
  }

  /// Whether any of these files has some.
  func any(_ files: [Int]) -> Bool { files.contains { reactions[$0]?.isEmpty == false } }
}

/// One file's tapbacks.
struct FileTapback {
  let reactions: Reactions
  let ink: Color
  let react: (Reaction) -> Void
  let emoji: () -> Void
}

/// A file's tapbacks on its top corner, on the side away from its message's, over its top edge,
/// with `room` above it for them (it or a file beside it has some); in a long-press menu of its own
/// when it has none (`menu`).
struct FileBadges: ViewModifier {
  let tapback: FileTapback?
  let right: Bool
  var room = false
  var menu = false

  func body(content: Content) -> some View {
    Group {
      if menu, let t = tapback {
        content.contextMenu { TapbackMenu(mine: t.reactions.user, ink: t.ink, onReact: t.react, onEmoji: t.emoji) }
      } else {
        content
      }
    }
    .overlay(alignment: right ? .topLeading : .topTrailing) {
      if let t = tapback, !t.reactions.isEmpty {
        Badges(reactions: t.reactions, agent: !right, ink: t.ink).offset(x: right ? 6 : -6, y: -16)
      }
    }
    .padding(.top, room ? 16 : 0)
  }
}

/// Drawn in chat at most this wide or tall.
let mediaSide: CGFloat = 260

/// The rule round a picture on its own in a conversation's line.
extension View {
  @ViewBuilder func framed(_ on: Bool = true) -> some View {
    if on {
      clipShape(RoundedRectangle(cornerRadius: SIS.radius))
        .overlay(RoundedRectangle(cornerRadius: SIS.radius).strokeBorder(SIS.rule, lineWidth: SIS.line))
    } else {
      self
    }
  }
}

/// A size fitted into `room`: a square of `mediaSide`, unless it's said.
func fitted(_ size: CGSize, _ room: CGSize = CGSize(width: mediaSide, height: mediaSide)) -> CGSize {
  let (w, h) = (max(size.width, 1), max(size.height, 1))
  let k = min(room.width / w, room.height / h)
  return CGSize(width: w * k, height: h * k)
}

/// Pictures drawn once per blob and screen scale, and videos' first frames and shapes, so one drawn
/// again (a message once it's in, in place of its bubble while it was sent) shows at once.
enum Drawn {
  nonisolated(unsafe) fileprivate static let pictures = NSCache<NSString, UIImage>()
  nonisolated(unsafe) fileprivate static let frames = NSCache<NSString, Frame>()
  /// Each picture as it was drawn last, at whatever size, while it's still held.
  fileprivate static let latest = NSMapTable<NSString, UIImage>.strongToWeakObjects()

  final class Frame {
    let still: UIImage
    let size: CGSize
    init(still: UIImage, size: CGSize) {
      self.still = still
      self.size = size
    }
  }

  /// What an attachment is drawn under: its blob, or its bytes here while it's being sent.
  static func key(_ a: Attachment) -> String { a.local?.path ?? a.blob }

  static func picture(_ key: String, _ scale: CGFloat) -> UIImage? { pictures.object(forKey: "\(key) \(scale)" as NSString) }

  static func frame(_ key: String) -> Frame? { frames.object(forKey: key as NSString) }

  static func latest(_ key: String) -> UIImage? { latest.object(forKey: key as NSString) }

  /// What was drawn under `from` (a file being sent) is what `blob` draws, now that it's up.
  static func same(_ from: String, as blob: String) {
    for scale in [1.0, 2.0, 3.0] {
      if let p = picture(from, scale) { pictures.setObject(p, forKey: "\(blob) \(scale)" as NSString) }
    }
    if let f = frame(from) { frames.setObject(f, forKey: blob as NSString) }
  }

  /// A picture file drawn now under `key`, at this screen's scale, for a message to show at once.
  static func warm(_ file: URL, as key: String) async {
    let scale = UITraitCollection.current.displayScale
    guard picture(key, scale) == nil, let made = await shrunk(file, to: mediaSide * scale) else { return }
    pictures.setObject(made, forKey: "\(key) \(scale)" as NSString)
  }

  @concurrent nonisolated fileprivate static func shrunk(_ file: URL, to side: CGFloat) async -> UIImage? {
    Files.shrunk(file, to: side)
  }
}

/// A picture by URL (a blob, or a reply's image), drawn small enough for chat.
struct RemoteImage: View {
  let url: URL?
  /// What it's kept under once drawn, when not its URL: an attachment's blob.
  var key: String? = nil
  /// Drawn at this height and its own width (a gallery's), not fitted in a square.
  var height: CGFloat? = nil
  /// Without the rule round it: edge to edge in a widget's cell.
  var bare = false
  /// Fitted whole in what it's given (a slider's frame).
  var fits = false
  /// Fitted whole in this, not in `mediaSide`'s square.
  var within = CGSize(width: mediaSide, height: mediaSide)
  /// Told its size once it's in.
  var shaped: ((CGSize) -> Void)? = nil
  /// Decoded at most this wide or tall, in points.
  var most: CGFloat = mediaSide
  /// Its empty border cut off (a task's feed).
  var trims = false
  @State private var image: UIImage?
  @State private var failed = false
  @Environment(\.displayScale) private var scale

  var body: some View {
    // Drawn before under its key (its bubble while it was sent): at once, not after a load.
    let kept = (key ?? url?.absoluteString ?? "") + (trims ? " trim" : "") + (most == mediaSide ? "" : " \(most)")
    let shown = image ?? Drawn.picture(kept, scale)
    Group {
      if let image = shown, fits {
        Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if let image = shown, let height {
        let wide = min(height * image.size.width / max(image.size.height, 1), mediaSide * 1.6)
        Image(uiImage: image).resizable().scaledToFill().frame(width: wide, height: height).clipped().framed(!bare)
      } else if let image = shown {
        let size = fitted(image.size, within)
        Image(uiImage: image).resizable().scaledToFit().frame(width: size.width, height: size.height).framed()
      } else {
        Group {
          if failed { Image(systemName: "photo").foregroundStyle(SIS.ink3) } else { ProgressView() }
        }
        .frame(width: fits ? nil : height ?? 72, height: fits ? nil : height ?? 72)
        .frame(maxWidth: fits ? .infinity : nil, maxHeight: fits ? .infinity : nil)
        .background(SIS.wash)
        .framed(!bare)
      }
    }
    .onChange(of: image) { _, made in
      guard let made else { return }
      Drawn.latest.setObject(made, forKey: (key ?? url?.absoluteString ?? "") as NSString)
      shaped?(made.size)
    }
    .task(id: url) {
      guard let url else {
        failed = true
        return
      }
      let key = "\(key ?? url.absoluteString)\(trims ? " trim" : "")\(most == mediaSide ? "" : " \(most)") \(scale)" as NSString
      let trims = trims
      if let made = Drawn.pictures.object(forKey: key) {
        image = made
        return
      }
      // One sent from here is read from its bytes on this phone.
      if url.isFileURL {
        guard let shrunk = await Drawn.shrunk(url, to: most * scale) else {
          failed = true
          return
        }
        let made = trims ? await Self.trim(shrunk) : shrunk
        Drawn.pictures.setObject(made, forKey: key)
        image = made
        return
      }
      let asked = Date()
      failed = false
      guard let data = await Blobs.picture(Blobs.small(url, side: most * scale), waiting: { failed = true }),
        let shrunk = await Self.shrink(data, to: most * scale)
      else {
        // Gone from the screen before it came, it's asked for again when it's back.
        if !Task.isCancelled { failed = true }
        return
      }
      let made = trims ? await Self.trim(shrunk) : shrunk
      Drawn.pictures.setObject(made, forKey: key)
      image = made
      Net.shared.picture(Date().timeIntervalSince(asked) * 1000, bytes: data.count)
    }
  }

  @concurrent nonisolated private static func trim(_ image: UIImage) async -> UIImage { Files.trimmed(image) }

  @concurrent nonisolated private static func shrink(_ data: Data, to side: CGFloat) async -> UIImage? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    return Files.shrunk(source, to: side)
  }
}

/// A gallery's picture: an attachment (a picture, a video or a model), or a link and what it shows.
struct Picture {
  var attachment: Attachment? = nil
  var link = ""
  var alt = ""

  var video: Bool { attachment?.kind == .video }
  var model: Bool { attachment?.kind == .model }

  /// The picture as a file, fetched once.
  func file() async throws -> URL {
    if let attachment { return try await Blobs.file(attachment) }
    return try await ReplyImage.file(alt: alt, link: link)
  }

  /// The core's to give, not some other place's.
  var ours: Bool { attachment != nil || Blobs.resolve(link).map(Blobs.ours) == true }

  /// As it's drawn on a page, while it is.
  var drawn: UIImage? { Drawn.latest(attachment.map(Drawn.key) ?? Blobs.resolve(link)?.absoluteString ?? "") }
}

/// A gallery's item: a file or a picture by link, or any other part of a widget, drawn as it is.
struct GalleryItem {
  var picture: Picture? = nil
  var part: AnyView? = nil
}

/// Several things together (desktop's gallery.rs): a message's pictures, videos and models, or a
/// widget's Gallery's children. A strip: one row at one height, each its own width, taller with a
/// video in it so a 9:16 clip is big enough to see; when they're more than the width shows, it
/// scrolls sideways and their count shows under it. A slider: one at a time in one frame, the first
/// picture's shape, so scrubbing a Z-stack never jumps; a track under it with its place ("12/40"),
/// and a drag across the frame scrubs too; the two each side are drawn ahead, unseen, so scrubbing
/// finds them in. A picture's tap opens Quick Look on the gallery's pictures at full size, at that
/// one; a video plays in place (VideoTile); a model turns.
struct Gallery: View {
  let items: [GalleryItem]
  var slider = false
  var right = false
  /// A message's: each item's tapbacks, and its place among the message's files (`at`).
  var tapbacks: FileTapbacks?
  var at: [Int] = []
  /// Edge to edge in a widget's cell, a hairline between items, rather than each framed.
  var cell = false
  /// A slider's frame, width over height; none, its first picture's.
  var shape: CGFloat? = nil
  /// Dimmed a step, as a task feed's pictures are on the dark page.
  var dims = false
  /// A slider's place when what holds it keeps it, and where it's told of a new one.
  var start: Int? = nil
  var moved: ((Int) -> Void)? = nil
  @State private var index = 0
  @State private var ratio: CGFloat?
  @State private var dragFrom: Int?
  @State private var adjusting = false

  static let height: CGFloat = 160
  static let tall: CGFloat = 320
  /// A slider's frame in a conversation, at most.
  static let widest: CGFloat = 300

  private var high: CGFloat { items.contains { $0.picture?.video == true } ? Self.tall : Self.height }

  /// "3 pictures · 2 videos", each only when there are any; none when it holds other parts, which
  /// show what they are.
  private var count: String {
    if items.contains(where: { $0.picture == nil }) { return "" }
    let videos = items.count { $0.picture?.video == true }
    let models = items.count { $0.picture?.model == true }
    let stills = items.count - videos - models
    return [(stills, "picture"), (videos, "video"), (models, "model")]
      .filter { $0.0 > 0 }
      .map { "\($0.0) \($0.1)\($0.0 == 1 ? "" : "s")" }
      .joined(separator: " · ")
  }

  var body: some View {
    Group {
      if slider { scrubbed } else { strip }
    }
    .onChange(of: start, initial: true) { _, now in if let now, now != index { index = now } }
    .onChange(of: index) { _, now in moved?(now) }
  }

  private var strip: some View {
    ViewThatFits(in: .horizontal) {
      row
      VStack(alignment: right ? .trailing : .leading, spacing: 4) {
        ScrollView(.horizontal, showsIndicators: false) { row }
          .defaultScrollAnchor(right ? .trailing : .leading)
        if !count.isEmpty { Figure(count).padding(.horizontal, cell ? SIS.inset : 0) }
      }
    }
  }

  private var row: some View {
    let room = tapbacks?.any(at) == true
    return HStack(alignment: .top, spacing: cell ? 0 : 6) {
      ForEach(Array(items.enumerated()), id: \.offset) { i, item in
        if cell && i > 0 { Rectangle().fill(SIS.rule).frame(width: SIS.line, height: high) }
        tile(i, item, height: high).modifier(FileBadges(tapback: tapback(i), right: right, room: room, menu: menu(item)))
      }
    }
    .fixedSize()
  }

  private var scrubbed: some View {
    let n = items.count
    let i = min(index, n - 1)
    let pictured = items.contains { $0.picture != nil }
    let near = Array(max(0, i - 2)...min(n - 1, i + 2))
    let frame = ZStack {
      ForEach(near, id: \.self) { j in
        tile(j, items[j], height: nil)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .opacity(dims ? 0.8 : 1)
          .opacity(j == i ? 1 : 0)
          .allowsHitTesting(j == i)
          .accessibilityHidden(j != i)
      }
    }
    return VStack(alignment: right ? .trailing : .leading, spacing: 4) {
      Group {
        if pictured || shape != nil { frame.aspectRatio(shape ?? ratio ?? 4 / 3, contentMode: .fit) } else { frame }
      }
      .frame(maxWidth: cell ? .infinity : Self.widest)
      .clipped()
      .framed(!cell)
      .contentShape(.rect)
      .simultaneousGesture(scrub(n))
      .modifier(FileBadges(tapback: tapback(i), right: right, room: tapbacks?.any(at) == true, menu: menu(items[i])))
      HStack(spacing: 10) {
        if cell {
          Scrub(index: $index, at: i, count: n)
        } else {
          // Keep the system slider's sizing, touch handling and VoiceOver actions. Only replace its paint.
          Slider(
            value: Binding(get: { Double(i) }, set: { index = Int($0.rounded()) }),
            in: 0...Double(max(n - 1, 1)), step: 1, onEditingChanged: { adjusting = $0 }
          )
            .unpainted()
            .overlay {
              GalleryTrack(at: i, count: n, inset: 15, pressed: adjusting)
                .opacity(n < 2 ? 0.4 : 1)
            }
            .disabled(n < 2)
            .accessibilityValue("\(i + 1) of \(n)")
        }
        Figure("\(i + 1)/\(n)")
      }
      .frame(maxWidth: cell ? .infinity : Self.widest)
      .padding(.horizontal, cell ? SIS.inset : 0)
      .padding(.vertical, cell ? 6 : 0)
    }
  }

  /// A drag across the frame, mostly sideways, moves one for every 16 points.
  private func scrub(_ n: Int) -> some Gesture {
    DragGesture(minimumDistance: 12)
      .onChanged { g in
        guard abs(g.translation.width) > abs(g.translation.height) || dragFrom != nil else { return }
        let from = dragFrom ?? index
        dragFrom = from
        index = min(n - 1, max(0, from + Int(g.translation.width / 16)))
      }
      .onEnded { _ in dragFrom = nil }
  }

  private func tapback(_ i: Int) -> FileTapback? { tapbacks?.at(at.indices.contains(i) ? at[i] : i) }

  /// A video's and a model's tapbacks are in a long-press menu of their own; a picture's are in its Opens.
  private func menu(_ item: GalleryItem) -> Bool { item.picture.map { $0.video || $0.model } ?? false }

  /// The first picture in sets the slider's frame.
  private func shaped(_ size: CGSize) {
    if ratio == nil, size.width > 0, size.height > 0 { ratio = size.width / size.height }
  }

  /// Item `i` at `height` and its own width (a strip's), or filling the slider's frame (none).
  @ViewBuilder private func tile(_ i: Int, _ item: GalleryItem, height: CGFloat?) -> some View {
    if let part = item.part {
      part.frame(width: height == nil ? nil : 280, alignment: .topLeading).frame(maxWidth: height == nil ? .infinity : nil, alignment: .topLeading)
    } else if let p = item.picture {
      if let a = p.attachment, p.video {
        VideoTile(attachment: a, height: height ?? Self.height * 1.5, bare: cell || height == nil)
      } else if let a = p.attachment, p.model {
        ModelView(attachment: a).frame(width: height.map { $0 * 4 / 3 }, height: height)
      } else {
        Group {
          if let a = p.attachment {
            RemoteImage(url: Blobs.source(a), key: Drawn.key(a), height: height, bare: cell || height == nil, fits: height == nil, shaped: shaped)
              .modifier(Opens(attachment: a, taps: false, tapback: tapback(i)))
          } else {
            ReplyImage(alt: p.alt, link: p.link, height: height, bare: cell || height == nil, taps: false, fits: height == nil, shaped: shaped)
          }
        }
        .onTapGesture { open(i) }
      }
    }
  }

  /// Quick Look on the one tapped, the others a swipe away. Videos, models and other parts aren't
  /// among them.
  private func open(_ at: Int) {
    let stills = items.indices.filter { items[$0].picture.map { !$0.video && !$0.model } == true }
    Album.show(stills.compactMap { items[$0].picture }, at: stills.firstIndex(of: at) ?? 0)
  }
}

struct BlobImage: View {
  let attachment: Attachment
  var body: some View { RemoteImage(url: Blobs.source(attachment), key: Drawn.key(attachment)) }
}

/// A video in a gallery, at its height and its own shape: its first frame under a play mark until a tap, then
/// playing in place, streamed by range, with iOS's own controls (full screen among them). One plays at a
/// time: one starting pauses the rest. A long press offers Quick Look and Share.
struct VideoTile: View {
  let attachment: Attachment
  let height: CGFloat
  /// Without the rule round it: edge to edge in a widget's cell.
  var bare = false
  @State private var player: AVPlayer?
  @State private var still: UIImage?
  @State private var size = CGSize(width: 9, height: 16)

  var body: some View {
    // Drawn before (its bubble while it was sent): its shape and first frame at once.
    let kept = still == nil ? Drawn.frame(Drawn.key(attachment)) : nil
    let shape = kept?.size ?? size
    let first = still ?? kept?.still
    let wide = min(height * shape.width / max(shape.height, 1), mediaSide * 1.6)
    Group {
      if let player {
        VideoPlayer(player: player)
      } else {
        Button(action: play) {
          ZStack {
            Color.black
            if let first { Image(uiImage: first).resizable().scaledToFit() }
            Image(systemName: "play.fill").font(.system(size: 22)).foregroundStyle(.white)
              .frame(width: 52, height: 52).background(.black.opacity(0.5), in: Circle())
          }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Play")
        .modifier(Opens(attachment: attachment, taps: false))
      }
    }
    .frame(width: wide, height: height)
    .framed(!bare)
    .task(id: attachment) {
      guard Drawn.frame(Drawn.key(attachment)) == nil, let url = Blobs.source(attachment) else { return }
      let asset = AVURLAsset(url: Blobs.by(url))
      if let track = try? await asset.loadTracks(withMediaType: .video).first,
        let (natural, transform) = try? await track.load(.naturalSize, .preferredTransform)
      {
        let turned = natural.applying(transform)
        size = CGSize(width: abs(turned.width), height: abs(turned.height))
      }
      let frames = AVAssetImageGenerator(asset: asset)
      frames.appliesPreferredTrackTransform = true
      frames.maximumSize = CGSize(width: height * 3, height: height * 3)
      if let first = try? await frames.image(at: .zero).image {
        let made = UIImage(cgImage: first)
        still = made
        Drawn.frames.setObject(Drawn.Frame(still: made, size: size), forKey: Drawn.key(attachment) as NSString)
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: AVPlayer.rateDidChangeNotification)) { note in
      guard let other = note.object as? AVPlayer, other !== player, other.rate > 0 else { return }
      player?.pause()
    }
    .onDisappear { player?.pause() }
  }

  private func play() {
    guard let url = Blobs.source(attachment) else { return }
    try? AVAudioSession.sharedInstance().setCategory(.playback)
    let made = AVPlayer(url: Blobs.by(url))
    player = made
    made.play()
  }
}

/// A sound: play or pause, how far it's got along a track to drag, and the time, as wide as a picture may be.
struct BlobAudio: View {
  let attachment: Attachment
  @State private var model = AudioModel()
  @State private var seeking = false

  var body: some View {
    HStack(spacing: 10) {
      Button {
        try? AVAudioSession.sharedInstance().setCategory(.playback)
        model.toggle(Blobs.source(attachment))
      } label: {
        Image(systemName: model.playing ? "pause.fill" : "play.fill").frame(width: 20)
      }
      .buttonStyle(KeyStyle())
      .accessibilityLabel(model.playing ? "Pause" : "Play")
      Slider(value: Binding(get: { model.at }, set: { model.seek($0) }), in: 0...max(model.length, 0.1), onEditingChanged: { seeking = $0 })
        .unpainted()
        .overlay { MachinedTrack(fraction: CGFloat(model.at / max(model.length, 0.1)), pressed: seeking) }
        .accessibilityLabel("Position")
      Figure("\(AudioModel.clock(model.at)) / \(AudioModel.clock(model.length))")
    }
    .padding(.horizontal, 10)
    .frame(minHeight: SIS.row)
    .frame(maxWidth: 420)
    .background(SIS.paper)
    .framed()
    .task(id: attachment) {
      guard let url = Blobs.source(attachment) else { return }
      let asset = AVURLAsset(url: Blobs.by(url))
      if let d = try? await asset.load(.duration) { model.know(d.seconds) }
    }
    .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.didPlayToEndTimeNotification)) { note in
      guard let item = note.object as? AVPlayerItem, model.plays(item) else { return }
      model.ended()
    }
    .onDisappear { model.stop() }
  }
}

/// A file: its name, then what it is and how big.
struct BlobFile: View {
  let attachment: Attachment

  var body: some View {
    let ext = attachment.ext.uppercased()
    HStack(spacing: 8) {
      Image(systemName: "doc").foregroundStyle(SIS.ink3)
      Text(attachment.name).font(SIS.text(14)).foregroundStyle(SIS.ink).lineLimit(1).truncationMode(.middle)
      Figure(ext.isEmpty ? attachment.bytes : "\(ext) · \(attachment.bytes)")
    }
    .padding(.horizontal, 10)
    .frame(minHeight: SIS.row)
    .background(SIS.paper)
    .framed()
  }
}

/// An attachment opened: a tap (unless what it's on takes taps) and a long press's Quick Look bring
/// it down under its own name and show it; Share hands that file to the share sheet.
struct Opens: ViewModifier {
  let attachment: Attachment
  var taps = true
  /// Its message's tapbacks on it, first in its menu.
  var tapback: FileTapback?
  @State private var preview: URL?
  @State private var shared: Shared?
  @State private var opening = false
  @State private var failure: String?

  func body(content: Content) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      content
        .overlay {
          if opening { ProgressView().tint(SIS.ink) }
        }
        .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: SIS.radius))
        .gesture(TapGesture().onEnded(look), including: taps ? .all : .subviews)
        .contextMenu {
          if let t = tapback { TapbackMenu(mine: t.reactions.user, ink: t.ink, onReact: t.react, onEmoji: t.emoji) }
          Button("Copy", systemImage: "doc.on.doc") { fetch { Blobs.copy($0) } }
          Button("Share", systemImage: "square.and.arrow.up") { fetch { shared = Shared(url: $0) } }
          Button("Quick Look", systemImage: "eye", action: look)
        }
      if let failure {
        HStack(spacing: 6) {
          Stop(size: 10)
          Text(failure)
        }
        .font(SIS.text(12))
        .foregroundStyle(SIS.ink)
      }
    }
    .quickLookPreview($preview)
    .sheet(item: $shared) { ShareSheet(url: $0.url).presentationDetents([.medium, .large]) }
  }

  private func look() {
    if attachment.kind == .image { Album.show([Picture(attachment: attachment)]) } else { fetch { preview = $0 } }
  }

  private func fetch(_ then: @escaping (URL) -> Void) {
    guard !opening else { return }
    opening = true
    failure = nil
    Task {
      do {
        // Its kind read off the main thread first: Quick Look and the share sheet read it on it.
        let file = try await Blobs.file(attachment)
        then(await Warm.forPreview(file))
      } catch {
        failure = (error as? Blobs.Failed)?.reason ?? "Didn't download"
      }
      opening = false
    }
  }
}

struct Shared: Identifiable {
  let url: URL
  var id: URL { url }
}

/// iOS's share sheet for one file.
struct ShareSheet: UIViewControllerRepresentable {
  let url: URL

  func makeUIViewController(context: Context) -> UIActivityViewController {
    UIActivityViewController(activityItems: [url], applicationActivities: nil)
  }

  func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

/// Paint only. The channel and cell keep their original controls and end stops.
private struct GalleryTrack: View {
  let at: Int
  let count: Int
  let inset: CGFloat
  let pressed: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    GeometryReader { g in
      let width = g.size.width
      let f = count > 1 ? CGFloat(at) / CGFloat(count - 1) : 0
      let edge = min(inset, width / 2)
      let x = edge + (width - 2 * edge) * f
      ZStack(alignment: .leading) {
        ForEach(0...8, id: \.self) { i in
          Rectangle()
            .fill(SIS.color(day: 0x85888C, night: 0x888888).opacity(0.72))
            .frame(width: 1, height: 4)
            .offset(x: max(0, width - 1) * CGFloat(i) / 8, y: -10)
        }
        Capsule().fill(SIS.color(day: 0xFFFFFF, night: 0xFFFFFF, alpha: (1, 0.21)))
          .frame(height: 2.5).offset(y: 1)
        ZStack(alignment: .leading) {
          SIS.color(day: 0xC5C7C7, night: 0x434343)
          SIS.color(day: 0x52585A, night: 0xBBBBBB).frame(width: x)
          VStack(spacing: 0) {
            Color.black.opacity(1.0 / 3).frame(height: 1)
            Spacer(minLength: 0)
          }
        }
        .frame(height: 2.5).clipShape(Capsule())
        Image("GalleryDial").renderingMode(.original)
          .shadow(color: pressed ? .clear : SIS.color(day: 0x83888A, night: 0x83888A), radius: 0, y: 1)
          .shadow(color: .black.opacity(pressed ? 0.33 : 0.27), radius: 1, y: pressed ? 1 : 2)
          .shadow(color: .black.opacity(pressed ? 0 : 0.2), radius: 2, x: 0.5, y: 2)
          .offset(y: pressed ? 0.8 : 0)
          .animation(reduceMotion ? nil : .easeOut(duration: 0.08), value: pressed)
          .offset(x: x - 10)
      }
      .frame(width: width, height: g.size.height, alignment: .leading)
    }
    .allowsHitTesting(false)
    .accessibilityHidden(true)
  }
}

/// A cell's slimmer control keeps its own tap and continuous drag.
private struct Scrub: View {
  @Binding var index: Int
  let at: Int
  let count: Int
  @GestureState private var pressed = false

  var body: some View {
    GeometryReader { g in
      let w = max(g.size.width - 12, 1)
      Color.clear
        .overlay { GalleryTrack(at: at, count: count, inset: 6, pressed: pressed) }
        .contentShape(.rect)
        .gesture(
          DragGesture(minimumDistance: 0)
            .updating($pressed) { _, down, _ in down = count > 1 }
            .onChanged { v in
              guard count > 1 else { return }
              index = min(count - 1, max(0, Int(((v.location.x - 6) / w * CGFloat(count - 1)).rounded())))
            })
    }
    .frame(height: 20)
    .accessibilityElement()
    .accessibilityValue("\(at + 1) of \(count)")
    .accessibilityAdjustableAction { d in index = min(count - 1, max(0, index + (d == .increment ? 1 : -1))) }
  }
}
