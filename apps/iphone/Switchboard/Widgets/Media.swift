import AVKit
import SwiftUI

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
    let playing = AVPlayer(url: Blobs.by(url))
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

  private var time: some View { Figure("\(AudioModel.clock(model.at)) / \(AudioModel.clock(model.length))").fixedSize() }
}

/// What an AudioPlayer plays (old Switchboard's iPhone app).
@Observable final class AudioModel {
  static func clock(_ seconds: Double) -> String {
    let whole = Int(seconds.isFinite ? seconds : 0)
    return String(format: "%d:%02d", whole / 60, whole % 60)
  }

  private(set) var playing = false
  private(set) var at: Double = 0
  private(set) var length: Double = 0
  @ObservationIgnored private var player: AVPlayer?
  @ObservationIgnored private var watch: Any?

  func toggle(_ url: URL?) {
    if player == nil, let url {
      let player = AVPlayer(url: Blobs.by(url))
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
