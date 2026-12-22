import A2UICore
import A2UISwiftUI
import AVKit
import BasicCatalogSwiftUI
import SwiftUI

/// A picture from a link. As it comes (`mediumFeature`, `largeFeature`) it's desktop's Picture: the
/// cell's whole width, edge to edge, at its own ratio. A `header` is the width at the header's
/// height, cropped; an `icon`, `avatar` (round) and `smallFeature` keep their small sizes, as old
/// Switchboard's iPhone app drew them. Nothing without a link.
struct BasicImage: View {
  let node: Node
  @Environment(\.laid) private var laid
  @Environment(\.lineUp) private var lineUp

  var body: some View {
    if let url = HouseBasic.media(node.string(for: "url")) {
      let variant = node.string(for: "variant") ?? "mediumFeature"
      Group {
        switch variant {
        case "icon", "avatar", "smallFeature":
          small(url, variant).placed(laid, lineUp, room: HouseBasic.keyRoom)
        case "header":
          Color.clear
            .frame(maxWidth: .infinity)
            .frame(height: SIS.header)
            .overlay {
              AsyncImage(url: url) { phase in
                if let image = phase.image { fitted(image, variant) }
              }
            }
            .clipped()
        default:
          AsyncImage(url: url) { phase in
            if let image = phase.image {
              image.resizable().aspectRatio(contentMode: .fit)
                .frame(maxWidth: .infinity, maxHeight: laid == .down ? nil : SIS.feature)
            }
          }
        }
      }
      .accessibilityIdentifier("a2ui-\(node.id)")
      .spoken(node.explicitAccessibilityAttributes?.label ?? node.string(for: "description"))
    }
  }

  private func small(_ url: URL, _ variant: String) -> some View {
    let side =
      switch variant {
      case "icon": SIS.icon
      case "avatar": SIS.avatar
      default: SIS.smallFeature
      }
    return AsyncImage(url: url) { phase in
      if let image = phase.image {
        fitted(image, variant)
      } else {
        SIS.wash.overlay {
          if phase.error != nil { Image(systemName: "photo").foregroundStyle(SIS.ink3) }
        }
      }
    }
    .frame(width: side, height: side)
    .clipShape(variant == "avatar" ? AnyShape(Circle()) : AnyShape(Rectangle()))
  }

  /// Its `fit`, as CSS's object-fit; an avatar and a header cover their frame, the rest fit in it.
  @ViewBuilder private func fitted(_ image: Image, _ variant: String) -> some View {
    switch node.string(for: "fit") ?? (variant == "avatar" || variant == "header" ? "cover" : "contain") {
    case "cover": image.resizable().scaledToFill()
    case "fill": image.resizable()
    case "none": image
    default: image.resizable().scaledToFit()
    }
  }
}

/// One of A2UI's named icons as its SF Symbol (any other name as an SF Symbol's own), or an SVG
/// path; in ink, or a key's own colors on a key.
struct BasicIcon: View {
  let node: Node
  @Environment(\.laid) private var laid
  @Environment(\.lineUp) private var lineUp

  var body: some View {
    Group {
      if let path = svgPath {
        SVGPathShape(pathData: path).fill(.foreground)
      } else {
        Image(systemName: symbol).font(SIS.text(SIS.Size.heading + 1))
      }
    }
    .frame(width: SIS.icon, height: SIS.icon)
    .foregroundStyle(laid == .key ? AnyShapeStyle(.foreground) : AnyShapeStyle(SIS.ink))
    .spoken(node.explicitAccessibilityAttributes?.label ?? node.string(for: "name"))
    .accessibilityIdentifier("a2ui-\(node.id)")
    .placed(laid, lineUp, room: HouseBasic.keyRoom)
  }

  /// `{"svgPath": …}`, resolved or as written, or a path given as the name.
  private var svgPath: String? {
    if let shape = node.dictionary(for: "name") {
      let path = (shape["svgPath"] as? String) ?? (shape["svgPath"] as? DataBinding<String>)?.value
      if let path, !path.isEmpty { return path }
    }
    if let path = node.jsonValue(for: "name")?["svgPath"]?.stringValue, !path.isEmpty { return path }
    let name = (node.string(for: "name") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return name.hasPrefix("M") || name.hasPrefix("m") ? name : nil
  }

  private var symbol: String {
    let name = node.string(for: "name") ?? ""
    if let known = Self.symbols[name] { return known }
    return UIImage(systemName: name) == nil ? "questionmark.circle" : name
  }

  /// A2UI's icon names as SF Symbols (old Switchboard's iPhone app).
  static let symbols = [
    "accountCircle": "person.crop.circle", "add": "plus", "arrowBack": "arrow.backward", "arrowForward": "arrow.forward",
    "attachFile": "paperclip", "calendarToday": "calendar", "call": "phone", "camera": "camera", "check": "checkmark",
    "close": "xmark", "delete": "trash", "download": "arrow.down.to.line", "edit": "pencil", "event": "calendar.badge.clock",
    "error": "exclamationmark.octagon.fill", "fastForward": "forward.fill", "favorite": "heart.fill", "favoriteOff": "heart",
    "folder": "folder", "help": "questionmark.circle", "home": "house", "info": "info.circle", "locationOn": "mappin.and.ellipse",
    "lock": "lock", "lockOpen": "lock.open", "mail": "envelope", "menu": "line.3.horizontal", "moreVert": "ellipsis.vertical",
    "moreHoriz": "ellipsis", "notificationsOff": "bell.slash", "notifications": "bell", "pause": "pause.fill",
    "payment": "creditcard", "person": "person", "phone": "phone", "photo": "photo", "play": "play.fill", "print": "printer",
    "refresh": "arrow.clockwise", "rewind": "backward.fill", "search": "magnifyingglass", "send": "paperplane",
    "settings": "gearshape", "share": "square.and.arrow.up", "shoppingCart": "cart", "skipNext": "forward.end.fill",
    "skipPrevious": "backward.end.fill", "star": "star.fill", "starHalf": "star.leadinghalf.filled", "starOff": "star",
    "stop": "stop.fill", "upload": "arrow.up.to.line", "visibility": "eye", "visibilityOff": "eye.slash",
    "volumeDown": "speaker.wave.1", "volumeMute": "speaker", "volumeOff": "speaker.slash", "volumeUp": "speaker.wave.3",
    "warning": "exclamationmark.triangle.fill",
  ]
}

/// A video, edge to edge at the video's height: its poster (if any) with a Play key, then the
/// system's player. Nothing without a link.
struct BasicVideo: View {
  let node: Node

  var body: some View {
    if let url = HouseBasic.media(node.string(for: "url")) {
      VideoBox(url: url, poster: HouseBasic.media(node.string(for: "posterUrl")))
        .frame(height: SIS.video)
        .clipped()
        .accessibilityIdentifier("a2ui-\(node.id)")
    }
  }
}

/// A video in the box it's given: its poster with a Play key, then the system's player.
struct VideoBox: View {
  let url: URL
  let poster: URL?
  /// Plays as it's shown, without its sound, or over again when it ends.
  var autoplay = false
  var muted = false
  var again = false
  /// Its words in time (WebVTT), along its foot.
  var captions: URL?
  /// Told as it starts and ends, or what kept it from playing.
  var played: ((Bool) -> Void)?
  var failed: ((String) -> Void)?
  @State private var player: AVPlayer?
  @State private var cues: [Captions.Cue] = []

  var body: some View {
    ZStack {
      if let player {
        if cues.isEmpty {
          VideoPlayer(player: player)
        } else {
          VideoPlayer(player: player) { Captioned(player: player, cues: cues) }
        }
      } else {
        SIS.desk
        if let poster {
          SwiftUI.Group {
            if JotPictures.drawn(poster.absoluteString) {
              DrawnPicture(src: poster.absoluteString)
            } else {
              AsyncImage(url: poster) { $0.resizable().scaledToFill() } placeholder: { SIS.desk }
            }
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        Button {
          play()
        } label: {
          Label("Play", systemImage: "play.fill")
        }
        .buttonStyle(KeyStyle())
      }
    }
    .frame(maxWidth: .infinity)
    .onAppear { if autoplay, player == nil { play() } }
    .onChange(of: url) { player = nil }
    .task(id: captions) { cues = await Captions.read(captions) }
    .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.didPlayToEndTimeNotification)) { note in
      guard let player, note.object as? AVPlayerItem === player.currentItem else { return }
      if again {
        player.seek(to: .zero)
        player.play()
      } else {
        played?(false)
      }
    }
    .onDisappear { player?.pause() }
  }

  private func play() {
    let playing = AVPlayer(url: url)
    playing.isMuted = muted
    player = playing
    playing.play()
    guard played != nil || failed != nil else { return }
    played?(true)
    Task {
      // Its first word on whether it loads.
      while player === playing, playing.currentItem?.status == .unknown { try? await Task.sleep(for: .milliseconds(250)) }
      if player === playing, playing.currentItem?.status == .failed {
        failed?(playing.currentItem?.error?.localizedDescription ?? "The video didn't load")
        player = nil
      }
    }
  }
}

/// A sound: its description, then a play key, how far it's got along a track, and the time.
struct BasicAudio: View {
  let node: Node
  @Environment(\.laid) private var laid
  @Environment(\.lineUp) private var lineUp

  var body: some View {
    VStack(alignment: .leading, spacing: SIS.gap) {
      if let about = node.string(for: "description"), !about.isEmpty {
        Text(about).font(SIS.text(SIS.Size.caption)).foregroundStyle(SIS.ink2)
      }
      AudioLine(url: HouseBasic.media(node.string(for: "url")))
    }
    .placed(laid, lineUp, room: SIS.gap)
    .a2uiAccessibilityElement(for: node, children: .contain)
    .accessibilityIdentifier("a2ui-\(node.id)")
  }

  static func clock(_ seconds: Double) -> String {
    let whole = Int(seconds.isFinite ? seconds : 0)
    return String(format: "%d:%02d", whole / 60, whole % 60)
  }
}

/// A sound's play key, how far it's got along a track, and the time.
struct AudioLine: View {
  let url: URL?
  /// Told as it starts and stops.
  var played: ((Bool) -> Void)?
  @State private var model = AudioModel()
  @State private var seeking = false

  var body: some View {
    // In a narrow place the time goes first, then the track: neither is ever cut.
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 10) { key; track; time }
      HStack(spacing: 10) { key; track }
      HStack(spacing: 10) { key; time }
      key
    }
    .onChange(of: model.playing) { _, now in played?(now) }
    .onDisappear { model.stop() }
  }

  private var key: some View {
    Button {
      model.toggle(url)
    } label: {
      Image(systemName: model.playing ? "pause.fill" : "play.fill").frame(width: SIS.icon)
    }
    .buttonStyle(KeyStyle())
    .accessibilityLabel(model.playing ? "Pause" : "Play")
  }

  private var track: some View {
    Slider(value: Binding(get: { model.at }, set: { model.seek($0) }), in: 0...max(model.length, 0.1), onEditingChanged: { seeking = $0 })
      .unpainted()
      .overlay { MachinedTrack(fraction: CGFloat(model.at / max(model.length, 0.1)), pressed: seeking) }
      .frame(minWidth: 84, idealWidth: 84, maxWidth: .infinity)
  }

  private var time: some View { Figure("\(BasicAudio.clock(model.at)) / \(BasicAudio.clock(model.length))").fixedSize() }
}

/// What an AudioPlayer plays (old Switchboard's iPhone app).
@Observable final class AudioModel {
  private(set) var playing = false
  private(set) var at: Double = 0
  private(set) var length: Double = 0
  @ObservationIgnored private var player: AVPlayer?
  @ObservationIgnored private var watch: Any?

  func toggle(_ url: URL?) {
    if player == nil, let url {
      let player = AVPlayer(url: url)
      watch = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.25, preferredTimescale: 600), queue: .main) { [weak self] time in
        MainActor.assumeIsolated {
          guard let self, let player = self.player else { return }
          self.at = time.seconds
          let length = player.currentItem?.duration.seconds ?? 0
          if length.isFinite { self.length = length }
          self.playing = player.rate > 0
        }
      }
      self.player = player
      if at > 0 { player.seek(to: CMTime(seconds: at, preferredTimescale: 600)) }
    }
    guard let player else { return }
    if player.rate > 0 { player.pause() } else { player.play() }
    playing = player.rate > 0
  }

  /// Its length, read before it plays.
  func know(_ length: Double) {
    if self.length == 0, length.isFinite { self.length = length }
  }

  /// Whether `item` is what it plays.
  func plays(_ item: AVPlayerItem) -> Bool { item == player?.currentItem }

  /// Played through: stopped, back at the start.
  func ended() {
    stop()
    seek(0)
  }

  func seek(_ seconds: Double) {
    at = seconds
    player?.seek(to: CMTime(seconds: seconds, preferredTimescale: 600))
  }

  func stop() {
    player?.pause()
    playing = false
  }
}
