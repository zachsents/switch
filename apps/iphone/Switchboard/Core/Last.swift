import Foundation

/// What the app last held, kept between runs: it opens on it at once, with the core still to answer
/// or no network at all, and asks only for what came after. T3 Code's phone app does the same with
/// its shell and threads (docs/internals/09_connection-runtime.md). One file in the caches folder,
/// for the core it came from: iOS may clear it, and then the core sends it all again.
nonisolated struct Last: Codable, Sendable {
  /// Raised when what's kept means something else than it did: an older one isn't read.
  private static let version = 1
  private static let file = URL.cachesDirectory.appending(path: "last.lzfse")
  /// Written and removed one at a time, in the order asked: the last word stands.
  private static let writes = DispatchQueue(label: "last", qos: .utility)
  /// The lines kept of a chat, and the entries of a transcript, for the threads last at work.
  private static let lines = 50
  private static let items = 80
  /// And of one at work that wasn't opened: about what the core sends of its end.
  private static let end = 20
  private static let threads = 12

  private let version: Int
  private let build: String
  /// The core it's of, by its origin.
  private let core: String
  /// How far the log had been read.
  let seq: Int
  /// From another build of the app, or a previous core: right to draw, and replaced once the phone
  /// has caught up.
  private(set) var stale: Bool
  let held: Snapshot
  let offered: [Offered]

  init(core: String, seq: Int, stale: Bool, held: Snapshot, offered: [Offered]) {
    version = Self.version
    build = Self.build
    self.core = core
    self.seq = seq
    self.stale = stale
    self.held = held
    self.offered = offered
  }

  private static var build: String { Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "" }

  /// What was kept of this core; none when there's none, or it doesn't read.
  @concurrent static func read(_ core: String) async -> Last? {
    guard let packed = try? Data(contentsOf: file), let data = try? (packed as NSData).decompressed(using: .lzfse) as Data,
      var last = try? JSONDecoder().decode(Last.self, from: data), last.version == version, last.core == core
    else { return nil }
    if last.build != build { last.stale = true }
    return last
  }

  /// Keeps it, in place of the last one.
  func keep() async {
    await withCheckedContinuation { done in
      Self.writes.async {
        write()
        done.resume()
      }
    }
  }

  /// Each chat's latest lines, and the threads the next run opens on, their transcripts to be paged
  /// in again.
  private func write() {
    var held = held
    for (space, chat) in held.chats {
      if held.spaces[space]?.archived != false {
        held.chats[space] = nil
      } else if chat.lines.count > Self.lines {
        held.chats[space] = Chat(lines: chat.lines.suffix(Self.lines), more: true)
      }
    }
    let opened = held.threads.values.filter { $0.loaded || $0.stale }.sorted { $0.since > $1.since }.prefix(Self.threads).map(\.id)
    for (id, thread) in held.threads {
      var row = thread
      row.streaming = ""
      if opened.contains(id) {
        row.items = row.items.suffix(Self.items)
        row.lapse()
        row.more = true
      } else if id.hasPrefix("space:") || row.status == "running" || held.backgroundJobs[id] != nil {
        row.items = row.items.suffix(Self.end)
      } else {
        held.threads[id] = nil
        continue
      }
      held.threads[id] = row
    }
    let kept = Last(core: core, seq: seq, stale: stale, held: held, offered: offered)
    guard let data = try? JSONEncoder().encode(kept), let packed = try? (data as NSData).compressed(using: .lzfse) else { return }
    try? packed.write(to: Self.file, options: .atomic)
  }

  /// Unpaired: nothing of it is left here.
  static func forget() { writes.async { try? FileManager.default.removeItem(at: file) } }
}
