import SwiftUI

/// What a task is doing now, over its transcript (the core's `happening/<thread>`; desktop's
/// happening.rs, compact): a few words, and the pictures it's working from as a strip, each opening
/// in Quick Look. Asked again once newer steps are in, at most every 20 s, while it's shown.
struct Happening: View {
  let phone: Phone
  let id: String
  @State private var said: Said?
  @State private var asked: Date?

  private static let gap: TimeInterval = 20

  struct Said {
    var seq: Int
    var now: String
    var lines: [String]
    var pictures: [Attachment]

    init(_ j: JSON) {
      seq = Int(j["seq"].number ?? 0)
      now = j["now"].str
      lines = j["lines"].array.map(\.str).filter { !$0.isEmpty }
      pictures = j["files"].array.compactMap { Attachment($0) }.filter { $0.kind == .image }
    }
  }

  private var latest: Int { phone.brain.threads[id]?.items.last?.seq ?? 0 }

  var body: some View {
    // Always there, if empty, so it's asked for as the page shows.
    VStack(spacing: 0) {
      Color.clear.frame(height: 0)
      if let said, !said.now.isEmpty || !said.pictures.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          if !said.now.isEmpty {
            Text(said.now).font(SIS.text(15, weight: .semibold)).foregroundStyle(SIS.ink).lineLimit(2)
          }
          ForEach(Array(said.lines.enumerated()), id: \.offset) { _, line in
            Text(line).font(SIS.text(13)).foregroundStyle(SIS.ink2).lineLimit(2)
          }
          if !said.pictures.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
              HStack(spacing: 6) {
                ForEach(said.pictures, id: \.blob) { a in
                  RemoteImage(url: Blobs.source(a), key: Drawn.key(a), height: 72).modifier(Opens(attachment: a))
                }
              }
            }
            .padding(.top, 6)
          }
        }
        .padding(.horizontal, SIS.inset)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { Rectangle().fill(SIS.hair).frame(height: SIS.hairWidth) }
      }
    }
    .task(id: latest) { await want(latest) }
  }

  /// Asks the core when there's newer than what it said, once the gap since the last ask is over.
  private func want(_ latest: Int) async {
    while latest > 0, said.map({ $0.seq < latest }) ?? true, !Task.isCancelled {
      if let asked {
        let wait = Self.gap - Date().timeIntervalSince(asked)
        if wait > 0 {
          try? await Task.sleep(for: .seconds(wait))
          if Task.isCancelled { return }
        }
      }
      guard let sync = phone.sync else { return }
      asked = Date()
      let path = "happening/\(id)"
      // One that failed keeps what it had, and is asked again after the gap.
      if let data = try? await sync.get(path), let j = JSON.parse(data) {
        said = Said(j)
      }
    }
  }
}
