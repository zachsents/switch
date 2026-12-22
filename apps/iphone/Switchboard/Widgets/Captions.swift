import AVFoundation
import SwiftUI

/// WebVTT: a video's words and when each is said.
nonisolated enum Captions {
  struct Cue: Equatable {
    let from: Double
    let to: Double
    let words: String
  }

  static func read(_ url: URL?) async -> [Cue] {
    guard let url, let (data, _) = try? await URLSession.shared.data(from: url) else { return [] }
    return parse(String(decoding: data, as: UTF8.self))
  }

  static func parse(_ text: String) -> [Cue] {
    let blocks = text.replacing("\r\n", with: "\n").replacing("\r", with: "\n").split(separator: /\n[ \t]*\n+/)
    return blocks.compactMap { block in
      let lines = block.split(separator: "\n").map(String.init)
      guard let at = lines.firstIndex(where: { $0.contains("-->") }) else { return nil }
      let ends = lines[at].components(separatedBy: "-->")
      guard ends.count == 2, let from = seconds(ends[0]), let to = seconds(ends[1]) else { return nil }
      let words = lines[(at + 1)...].joined(separator: "\n").replacing(/<[^>]*>/, with: "")
        .replacing("&lt;", with: "<").replacing("&gt;", with: ">").replacing("&nbsp;", with: " ").replacing("&amp;", with: "&")
      return words.isEmpty ? nil : Cue(from: from, to: to, words: words)
    }
  }

  /// "01:02:03.500" or "02:03.500", its settings after it left out.
  private static func seconds(_ text: String) -> Double? {
    guard let time = text.split(whereSeparator: \.isWhitespace).first else { return nil }
    let parts = time.split(separator: ":").map { Double($0.replacing(",", with: ".")) }
    guard (2...3).contains(parts.count), !parts.contains(nil) else { return nil }
    return parts.reduce(0) { $0 * 60 + ($1 ?? 0) }
  }
}

/// What's said now, over a playing video's foot.
struct Captioned: View {
  let player: AVPlayer
  let cues: [Captions.Cue]
  @State private var now: String?

  var body: some View {
    VStack {
      Spacer()
      if let now {
        Text(now).font(SIS.text(14, weight: .medium)).foregroundStyle(.white).multilineTextAlignment(.center)
          .padding(.horizontal, 8).padding(.vertical, 3)
          .background(Color.black.opacity(0.7), in: RoundedRectangle(cornerRadius: 4))
          .padding(.horizontal, SIS.inset).padding(.bottom, 10)
      }
    }
    .allowsHitTesting(false)
    .task {
      while !Task.isCancelled {
        let at = player.currentTime().seconds
        let said = cues.first { $0.from <= at && at < $0.to }?.words
        if said != now { now = said }
        try? await Task.sleep(for: .milliseconds(120))
      }
    }
  }
}
