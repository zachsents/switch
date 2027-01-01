import Foundation

/// How the app ran, told by itself (Perf.swift), until the core has it: tens of KB that nobody waits
/// for, in a file of their own. In the Outbox's, each save of a message or a keystroke wrote them all
/// out again on the main thread, and hours without a link made that a freeze (and so one more report).
/// Here only its own queue, in the order asked, reads, writes and weighs them: nothing waits for it.
/// The file is a report a line; over `most` bytes, the stacks of the oldest freezes go first, and what
/// says how the link and the frames were goes last.
nonisolated final class Reports: @unchecked Sendable {
  struct Report: Codable, Sendable {
    let id: String
    /// The core it's for (Outbox.key); empty until there is one.
    var core: String
    let payload: JSON

    /// What goes first when there are too many: the least.
    var worth: Int {
      switch payload["kind"].str {
      case "stall": 0
      case "frames", "net": 2
      default: 1
      }
    }
  }

  static let shared = Reports(file: URL.applicationSupportDirectory.appending(path: "reports.jsonl"))

  private let file: URL
  private let most: Int
  private let queue = DispatchQueue(label: "switchboard.reports", qos: .utility)
  // The queue's alone: each report, and its line as it's written.
  private var kept: [(report: Report, line: Data)] = []
  private var writing = false

  init(file: URL, most: Int = 256 * 1024) {
    self.file = file
    self.most = most
    queue.async { [self] in
      let lines = ((try? Data(contentsOf: file)) ?? Data()).split(separator: UInt8(ascii: "\n"))
      kept = lines.compactMap { line in
        (try? JSONDecoder().decode(Report.self, from: line)).map { ($0, Data(line)) }
      }
    }
  }

  /// Keeps one, and says once it's there to be sent.
  func add(_ report: Report, then: @escaping @Sendable () -> Void = {}) {
    queue.async { [self] in
      if !kept.contains(where: { $0.report.id == report.id }), let line = try? JSONEncoder().encode(report) {
        kept.append((report, line))
        trim()
        write()
      }
      then()
    }
  }

  /// Those made before there was a core are this one's.
  func claim(_ core: String) {
    queue.async { [self] in
      for i in kept.indices where kept[i].report.core.isEmpty {
        var report = kept[i].report
        report.core = core
        guard let line = try? JSONEncoder().encode(report) else { continue }
        kept[i] = (report, line)
        write()
      }
    }
  }

  /// The oldest for `core`.
  func next(_ core: String) async -> Report? {
    await withCheckedContinuation { said in
      queue.async { [self] in said.resume(returning: kept.first { $0.report.core == core }?.report) }
    }
  }

  /// The core has it, or won't have it.
  func drop(_ id: String) {
    queue.async { [self] in
      kept.removeAll { $0.report.id == id }
      write()
    }
  }

  private func trim() {
    var size = kept.reduce(0) { $0 + $1.line.count + 1 }
    while size > most, let worst = kept.map(\.report.worth).min(), let i = kept.firstIndex(where: { $0.report.worth == worst }) {
      size -= kept.remove(at: i).line.count + 1
    }
  }

  /// After what's asked already: several changes at once are written once.
  private func write() {
    guard !writing else { return }
    writing = true
    queue.async { [self] in
      writing = false
      var all = Data()
      for k in kept {
        all.append(k.line)
        all.append(UInt8(ascii: "\n"))
      }
      try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
      try? all.write(to: file, options: .atomic)
    }
  }
}
