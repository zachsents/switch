import Foundation
import Network
import UIKit

/// One event of the brain's log, as the sync socket sends it.
nonisolated struct StoredEvent: Sendable {
  let seq: Int
  let id: String
  let time: Double
  let type: String
  let source: String
  let payload: JSON

  init?(_ j: JSON) {
    guard let seq = j["seq"].number, let type = j["type"].string else { return nil }
    self.seq = Int(seq)
    id = j["id"].str
    time = j["time"].number ?? 0
    self.type = type
    source = j["source"].str
    payload = j["payload"]
  }
}

/// Why the supervisor was woken, as T3 Code's mobile app names them (client-runtime's wakeups.ts).
enum Wakeup {
  /// Back in front after under 10 seconds.
  case activeProbe
  /// Back in front after longer: what's on screen is stale.
  case activeLong
  case networkChanged
  case offline
}

/// What was missed while it was away: the events to fold in, then how each thread that did anything
/// stands now, the jobs under way, and every type of event there was.
nonisolated struct Missed: Sendable {
  let seq: Int
  let events: [StoredEvent]
  let threads: [ThreadRow]
  let jobs: [String: [BackgroundJob]]
  let types: Set<String>
  /// What was held is from a previous core, which may have shown it otherwise.
  let stale: Bool

  init(_ m: JSON) {
    seq = Int(m["seq"].number ?? 0)
    events = m["events"].array.compactMap(StoredEvent.init)
    threads = m["state"]["threads"].array.compactMap(ThreadRow.init)
    jobs = BackgroundJob.groups(m["state"])
    types = Set(m["types"].array.map(\.str))
    stale = m["stale"].bool == true
  }
}

/// The brain's sync socket (packages/brain/src/sync.ts), as a phone that may be on one bar of LTE
/// takes it (`view=light`, packages/core/src/light.ts): what came after what it holds, then live
/// events, and commands back on the same socket. A snapshot comes when it holds nothing to go on
/// from, or asks for one.
///
/// It keeps itself up the way T3 Code's reconnect supervisor does (client-runtime's
/// connection/supervisor.ts): jittered exponential backoff, reset after 30 s connected; a quick retry
/// after losing a live session; a 15 s limit to connect; and on a wakeup (back in front, a network
/// change) the live socket is asked if it's there with a new one dialed beside it, whichever answers
/// first being the one used. One still on its way gets another beside it too. In front it's asked
/// too when it's been quiet, or leaves something sent unanswered: nothing tells of a network that's
/// gone. A slow one isn't quiet: what's long comes in pieces.
///
/// Where there are two ways to the core (`Credential.ways`), one that's silent, late or didn't come up
/// has the other tried beside it: another machine, which Tailscale keeps a path of its own to. One
/// that dies is trusted for 6.5 s more (magicsock's trustUDPAddrDuration) before its relay is used;
/// one that's been idle goes by both at once.
@MainActor
final class Sync: NSObject, URLSessionWebSocketDelegate {
  enum Link: Equatable { case connecting, open, down }

  var onSnapshot: (Int, Snapshot) -> Void = { _, _ in }
  var onEvents: ([StoredEvent]) -> Void = { _ in }
  var onMissed: (Missed) -> Void = { _ in }
  /// What's held is the core's latest: after a snapshot, what was missed, or a wakeup that missed nothing.
  var onCurrent: () -> Void = {}
  /// It may not be any more: the socket's gone.
  var onLost: () -> Void = {}
  var onLink: (Link) -> Void = { _ in }
  /// The core said this phone's token is no good (revoked), and kept saying so: pair again.
  var onUnauthorized: () -> Void = {}
  /// A socket dialed then is open in place of one that went, and so, likely, did all else from before it.
  var onReplaced: (Date) -> Void = { _ in }
  /// The space on screen: a snapshot has more of its chat.
  var front: () -> String = { HOME }

  private(set) var credential: Credential
  /// The way to the core that last opened: what goes over HTTP goes by it too.
  private(set) var way: URL
  let source: String

  private static let retryBase = 1.0
  /// Someone's looking at it, and a dial is a few hundred bytes.
  private static let retryMax = 5.0
  private static let lossRetry = 0.25
  private static let backoffResetAfter = 30.0
  private static let establishment = 15.0
  /// How long a drop may last before it shows, and how long the core may take to answer.
  private static let dropShows = 2.0
  private static let silenceShows = 5.0
  /// How long a live socket has to answer before a new one is dialed beside it: none after a long
  /// time away, which iOS takes sockets in without a word.
  private static let shortPatience = 0.5
  private static let quietPatience = 2.0
  /// Doubled at most this often, for sockets that keep going quiet soon after they open.
  private static let hushedMost = 5
  /// In front, it's asked after this long without a word, or this long with something unanswered.
  private static let quiet = 10.0
  private static let unanswered = 2.0
  /// A dial begun longer ago than this gets another beside it on a wakeup: it may have gone out on a
  /// network that's gone.
  private static let oldDial = 1.0
  /// One not open by then has the other way tried beside it.
  private static let late = 2.0
  private static let few = 3
  /// A snapshot that replaces what's held waits this long, and until nothing sent is unanswered.
  private static let calm = 1.0

  /// A socket asked if it's there.
  private struct Asked {
    let at: Date
    /// Only its answer counts: what it had said before the app was suspended comes in on waking too.
    let sure: Bool
  }

  /// One dial, and the socket that came of it.
  private final class Socket {
    let task: URLSessionWebSocketTask
    /// The way to the core it goes by.
    let way: URL
    let dialed = Date()
    var opened: Date?
    /// When it last said anything.
    var heard = Date()
    /// Being asked if it's there.
    var asked: Asked?
    /// What was written to it, by id.
    var written: Set<String> = []
    var limit: Task<Void, Never>?
    /// The pieces of a long message so far (the core's `inPieces`).
    private var pieces = Data()

    init(_ task: URLSessionWebSocketTask, by way: URL) { (self.task, self.way) = (task, way) }

    /// It's been up a while.
    var settled: Bool { opened.map { Date().timeIntervalSince($0) >= Sync.backoffResetAfter } ?? false }

    func close() {
      limit?.cancel()
      task.cancel(with: .goingAway, reason: nil)
    }

    /// The message a frame is, or ends; none while there's more of it to come.
    func whole(_ frame: Data) -> Data? {
      switch frame.first {
      case UInt8(ascii: "+"):
        pieces += frame.dropFirst()
        return nil
      case UInt8(ascii: "="):
        defer { pieces = Data() }
        return pieces + frame.dropFirst()
      default: return frame
      }
    }
  }

  private lazy var session = URLSession(configuration: .default, delegate: self, delegateQueue: .main)
  private var socket: Socket?
  /// Those that haven't answered, or haven't opened yet, while another is dialed: whichever comes
  /// first is used.
  private var doubted: [Socket] = []
  /// What was on its way before then, as of the last wakeup, may have gone with its network.
  private var woken = Date.distantPast
  /// How far the log has been read, in what's held.
  private(set) var cursor: Int?
  /// What's held is from a previous core or build of the app: replaced once nothing waits.
  private(set) var stale = false
  private var refreshing: Task<Void, Never>?
  private var failures = 0
  /// How many in a row went quiet before they'd settled: a slow link, which starting again only makes
  /// slower.
  private var hushed = 0
  /// The times it was asked whether what's held is the core's latest.
  private var asks = 0
  /// Since when it's failed to come up, and the last word on why: down past a few minutes is a
  /// failure reported (Crashes.swift), not a blip.
  private var downSince: Date?
  private var lastFailure = ""
  private var retry: Task<Void, Never>?
  /// When the core shows as out of reach, unless it's heard from.
  private var down: (at: Date, timer: Task<Void, Never>)?
  private var minding: Task<Void, Never>?
  private var watched: [String] = []
  private var waiting: [String: (message: JSON, since: Date, done: CheckedContinuation<JSON, Error>)] = [:]
  private var order: [String] = []
  private let path = NWPathMonitor()
  private var lastPath: NWPath?
  private var observers: [NSObjectProtocol] = []
  private(set) var link: Link = .connecting

  private var started = false
  private var stopped = false
  /// One has been open.
  private var connected = false
  /// A 401 being checked before it unpairs.
  private var doubting = false
  private static let checks = 3
  private static let checkEvery = 5.0
  /// The core's been asked where it's reached.
  private var learned = false

  init(credential: Credential, source: String) {
    self.credential = credential
    way = credential.ways[0]
    self.source = source
    super.init()
  }

  /// Asks the core, once a run, where it's reached itself, and keeps that as another way to it, the
  /// first from the next run on, once it's the one that answers there.
  func learn() {
    guard !learned, !stopped else { return }
    learned = true
    Task {
      guard let said = (try? await get("auth/self")).flatMap(JSON.parse), let me = said["id"].string else { return learned = false }
      var own = said["core"].string.flatMap(Credential.coreURL)
      if own == credential.core { own = nil }
      guard own != credential.own else { return }
      if let own {
        var r = Credential(core: own, token: credential.token).request("auth/self")
        r.timeoutInterval = 10
        let there = (try? await URLSession.shared.data(for: r)).flatMap { JSON.parse($0.0) }
        guard there?["id"].string == me else { return learned = false }
      }
      guard !stopped else { return }
      credential.own = own
      credential.save()
    }
  }

  /// A GET of the core's HTTP (its widgets, passes) with this phone's token; a 401 that holds unpairs.
  func get(_ path: String) async throws -> Data {
    let (data, response) = try await Blobs.fetch(credential.request(path))
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 401 { unauthorized() }
    guard status == 200 else { throw Rejected(reason: "Core said \(status)") }
    return data
  }

  /// A POST of the core's HTTP (a widget's tool) with this phone's token; a 401 that holds unpairs.
  func post(_ path: String, _ body: Data) async throws -> Data {
    var request = credential.request(path)
    request.httpMethod = "POST"
    request.setValue("text/plain", forHTTPHeaderField: "Content-Type")
    request.httpBody = body
    let (data, response) = try await Blobs.session.data(for: Blobs.by(request))
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 401 { unauthorized() }
    guard status == 200 else {
      // A refusal of a widget's call says why (`{isError, content}`).
      throw Rejected(reason: JSON.parse(data)?["content"].array.first?["text"].string ?? "Core said \(status)")
    }
    return data
  }

  /// A 401 may be a core mid-restart: unpaired only if `auth/self` says 401 each time it's asked, a
  /// few seconds apart.
  private func unauthorized() {
    guard !stopped, !doubting else { return }
    doubting = true
    Task { [weak self] in
      for _ in 0..<Self.checks {
        try? await Task.sleep(for: .seconds(Self.checkEvery))
        guard let self, !self.stopped else { return }
        var r = self.credential.request("auth/self")
        r.timeoutInterval = 10
        let status = (try? await Blobs.session.data(for: Blobs.by(r))).flatMap { ($0.1 as? HTTPURLResponse)?.statusCode }
        if status != 401 {
          self.doubting = false
          return
        }
      }
      guard let self, !self.stopped else { return }
      self.onUnauthorized()
    }
  }

  /// Done with this socket for good (unpaired): what's waiting fails with `Stopped`.
  func stop() {
    stopped = true
    path.cancel()
    for o in observers { NotificationCenter.default.removeObserver(o) }
    observers = []
    for t in [retry, down?.timer, minding, refreshing] { t?.cancel() }
    use(nil)
    let all = waiting.values
    waiting = [:]
    order = []
    for w in all { w.done.resume(throwing: Stopped()) }
  }

  /// Dials, to go on from what the last run held: read through `cursor`, `stale` if it's to be replaced.
  func start(from cursor: Int? = nil, stale: Bool = false) {
    guard !stopped, !started else { return }
    started = true
    (self.cursor, self.stale) = (cursor, stale)
    path.pathUpdateHandler = { [weak self] p in
      Task { @MainActor in
        Net.shared.path(p)
        self?.pathChanged(p)
      }
    }
    path.start(queue: .main)
    // Down time counts only while the app is in front and dialing: a suspended app isn't dialing, and what
    // it finds on waking is the first failure of a new stretch (Dec 16: "down 289 s, 0 tries" filed twice).
    for name in [UIApplication.willResignActiveNotification, UIApplication.didBecomeActiveNotification] {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.downSince = nil }
      })
    }
    open()
  }

  private func pathChanged(_ now: NWPath) {
    let was = lastPath
    lastPath = now
    // No satisfied path: the phone is what's out of reach, so the stretch starts over.
    if now.status != .satisfied { downSince = nil }
    // Told again with nothing new in it, which iOS does now and then: no change.
    guard let was, was != now, was.status == .satisfied || now.status == .satisfied else { return }
    wake(now.status == .satisfied ? .networkChanged : .offline)
  }

  // MARK: Whether the core's in reach, as it shows

  private func setLink(_ l: Link) {
    guard l != link else { return }
    link = l
    onLink(l)
  }

  /// Unless it's heard from by then, the core is out of reach.
  private func expect(within seconds: Double) {
    let at = Date(timeIntervalSinceNow: seconds)
    guard link != .down, down.map({ $0.at > at }) ?? true else { return }
    down?.timer.cancel()
    let timer = Task { [weak self] in
      try? await Task.sleep(for: .seconds(seconds))
      // Run out while the app was behind, it says nothing of now: the wakeup asks again.
      guard let self, !Task.isCancelled else { return }
      self.down = nil
      if UIApplication.shared.applicationState != .background { self.setLink(.down) }
    }
    down = (at, timer)
  }

  private func forgive() {
    down?.timer.cancel()
    down = nil
  }

  private func reached() {
    forgive()
    setLink(.open)
  }

  // MARK: The socket

  private func dial(by way: URL) -> Socket {
    var c = URLComponents(url: way, resolvingAgainstBaseURL: false)!
    c.scheme = c.scheme == "https" ? "wss" : "ws"
    c.path = "/"
    var query = [
      URLQueryItem(name: "source", value: source), URLQueryItem(name: "view", value: "light"), URLQueryItem(name: "front", value: front()),
    ]
    if let cursor { query.append(URLQueryItem(name: "since", value: String(cursor))) }
    c.queryItems = query
    var request = URLRequest(url: c.url!)
    request.setValue("Bearer \(credential.token)", forHTTPHeaderField: "Authorization")
    let t = session.webSocketTask(with: request)
    t.maximumMessageSize = 64 << 20
    let s = Socket(t, by: way)
    t.resume()
    Net.shared.dialed()
    receive(s)
    s.limit = Task { [weak self] in
      try? await Task.sleep(for: .seconds(Self.late))
      if !Task.isCancelled { self?.late(s) }
      try? await Task.sleep(for: .seconds(Self.establishment - Self.late))
      guard !Task.isCancelled, s.opened == nil else { return }
      self?.lost(s)
    }
    return s
  }

  /// The way to go: the one that last opened, or, once `tried` hasn't done, the other.
  private func way(after tried: URL?) -> URL { tried.map { tried in credential.ways.first { $0 != tried } ?? tried } ?? way }

  private func open(after tried: URL? = nil) {
    retry?.cancel()
    retry = nil
    socket?.close()
    socket = nil
    guard !stopped else { return }
    if link != .down { setLink(.connecting) }
    expect(within: Self.silenceShows)
    socket = dial(by: way(after: tried))
  }

  /// One dialed a while ago still isn't open: the other way is tried beside it, if there's one that
  /// isn't being tried since the last wakeup.
  private func late(_ s: Socket) {
    let other = way(after: s.way)
    guard s === socket, s.opened == nil, other != s.way,
      !doubted.contains(where: { $0.opened == nil && $0.way == other && $0.dialed >= woken })
    else { return }
    aside(s)
    socket = dial(by: other)
  }

  /// Another's dialed beside one that may be gone, which is used should it come after all: one on its
  /// way isn't begun again, but for the last when there's a few of them.
  private func aside(_ s: Socket) {
    socket = nil
    if s.opened == nil, doubted.count(where: { $0.opened == nil }) >= Self.few { s.close() } else { doubted.append(s) }
  }

  /// The one that's used from here on: done with any other.
  private func use(_ s: Socket?) {
    for other in all where other !== s { other.close() }
    (socket, doubted) = (s, [])
  }

  private var all: [Socket] { doubted + [socket].compactMap(\.self) }

  /// Whether what a socket says still counts.
  private func uses(_ s: Socket) -> Bool { !stopped && all.contains { $0 === s } }

  nonisolated func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?
  ) {
    MainActor.assumeIsolated { if let s = self.all.first(where: { $0.task === webSocketTask }) { self.didOpen(s) } }
  }

  nonisolated func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    MainActor.assumeIsolated { if let s = self.all.first(where: { $0.task === webSocketTask }) { self.lost(s) } }
  }

  /// One dialed is open: one that never answered is done with, and any other on its way.
  private func didOpen(_ s: Socket) {
    s.opened = Date()
    s.heard = Date()
    s.limit?.cancel()
    retry?.cancel()
    retry = nil
    let quiet = all.contains { $0 !== s && $0.opened != nil && !$0.settled }
    hushed = quiet ? min(hushed + 1, Self.hushedMost) : 0
    use(s)
    let moved = s.way != way
    way = s.way
    Net.shared.connected(own: credential.own.map { $0 == way }, moved: moved)
    downSince = nil
    lastFailure = ""
    reached()
    tell(s)
    if connected || moved { onReplaced(s.dialed) }
    connected = true
  }

  /// What's watched, and what waits, told to a socket that hasn't been.
  private func tell(_ s: Socket) {
    if !watched.isEmpty { write(["type": "watch", "types": .array(watched.map(JSON.string))], as: "watch", to: s) }
    for id in order { if let w = waiting[id] { write(w.message, as: id, to: s) } }
    mind()
  }

  private func receive(_ s: Socket) {
    s.task.receive { [weak self] result in
      Task { @MainActor in
        guard let self, self.uses(s) else { return }
        switch result {
        case .failure(let error):
          self.lastFailure = error.localizedDescription
          // Refused at the upgrade: the token may have been revoked. Retried meanwhile.
          if (s.task.response as? HTTPURLResponse)?.statusCode == 401 { self.unauthorized() }
          self.lost(s)
        case .success(let message):
          let frame = Self.data(message)
          s.heard = Date()
          Net.shared.heard(frame.count)
          if let whole = s.whole(frame) {
            // Read off the main thread, then handled here in order: the next frame is asked for only
            // once this one is in.
            let read = await Self.read(whole)
            guard self.uses(s) else { return }
            if let read {
              self.handle(read)
            } else {
              Crashes.shared.failed("frame", "A frame from the core didn't read", "\(whole.count) bytes")
            }
          }
          if s.asked?.sure == false { self.answered(s) }
          // Heard from, whatever the phone says of its network.
          if s.asked == nil, self.link == .down || self.down != nil { self.reached() }
          self.receive(s)
        }
      }
    }
  }

  /// A frame's bytes, as they were before the socket compressed them.
  private static func data(_ message: URLSessionWebSocketTask.Message) -> Data {
    switch message {
    case .string(let text): Data(text.utf8)
    case .data(let data): data
    @unknown default: Data()
    }
  }

  /// A message read: its JSON made into the brain's values, all off the main thread.
  enum Read: Sendable {
    case snapshot(Int, Snapshot)
    case events([StoredEvent])
    case missed(Missed)
    case other(JSON)
  }

  @concurrent nonisolated private static func read(_ message: Data) async -> Read? {
    guard let m = JSON.parse(message) else { return nil }
    return switch m["type"].str {
    case "snapshot": .snapshot(Int(m["seq"].number ?? 0), Snapshot(m["state"]))
    case "events": .events(m["events"].array.compactMap(StoredEvent.init))
    case "current": .missed(Missed(m))
    default: .other(m)
    }
  }

  private func handle(_ read: Read) {
    switch read {
    case .snapshot(let seq, let state):
      cursor = seq
      stale = false
      onSnapshot(seq, state)
      onCurrent()
    case .events(let events):
      take(events)
    case .missed(let missed):
      take(missed.events)
      cursor = max(cursor ?? 0, missed.seq)
      if missed.stale { stale = true }
      onMissed(missed)
      onCurrent()
      refreshSoon()
    case .other(let m):
      let id = m["id"].str
      guard ["receipt", "rejected", "page"].contains(m["type"].str), let w = waiting.removeValue(forKey: id) else { return }
      order.removeAll { $0 == id }
      for s in live { s.written.remove(id) }
      if m["type"].str != "rejected" {
        w.done.resume(returning: m)
      } else {
        w.done.resume(throwing: Rejected(reason: m["reason"].str))
      }
      refresh()
    }
  }

  private func take(_ events: [StoredEvent]) {
    let fresh = events.filter { $0.seq > (cursor ?? 0) }
    guard let last = fresh.last else { return }
    cursor = last.seq
    onEvents(fresh)
  }

  /// What's held is replaced a moment from now: what's on screen, and what was said there, goes first.
  private func refreshSoon() {
    refreshing?.cancel()
    refreshing = nil
    guard stale else { return }
    refreshing = Task { [weak self] in
      try? await Task.sleep(for: .seconds(Self.calm))
      guard let self, !Task.isCancelled else { return }
      self.refreshing = nil
      self.refresh()
    }
  }

  /// Asks for a snapshot in place of what's held from before, once nothing else waits on the socket.
  private func refresh() {
    guard stale, refreshing == nil, waiting.isEmpty, let s = socket, s.opened != nil else { return }
    write(["type": "refresh", "front": .string(front())], as: "refresh", to: s)
  }

  /// A socket is gone, or never came: the next is dialed on the supervisor's schedule.
  private func lost(_ s: Socket) {
    guard uses(s) else { return }
    s.close()
    // Another's being dialed in its place already.
    if s !== socket { return doubted.removeAll { $0 === s } }
    socket = nil
    let failed = s.opened == nil
    if failed {
      let since = downSince ?? Date()
      downSince = since
      let status = (s.task.response as? HTTPURLResponse)?.statusCode
      let down = Int(Date().timeIntervalSince(since))
      let reachable = lastPath?.status == .satisfied && UIApplication.shared.applicationState == .active
      if !reachable { downSince = nil }
      if down > 180, reachable {
        Crashes.shared.failed(
          "connect", "Can't reach the core\(lastFailure.isEmpty ? "" : ": \(lastFailure)")",
          "down \(down) s, \(failures) tries\(status.map { ", status \($0)" } ?? "")")
      }
    }
    Net.shared.lost()
    onLost()
    confirm()
    if s.settled { failures = 0 }
    let delay: Double
    if failed {
      let ceiling = min(Self.retryMax, Self.retryBase * pow(2, Double(failures / credential.ways.count + 1)))
      failures += 1
      // Longer each time, once every way there is has been tried.
      delay = failures.isMultiple(of: credential.ways.count) ? ceiling / 2 + ceiling / 2 * Double.random(in: 0...1) : Self.lossRetry
    } else {
      delay = Self.lossRetry
    }
    if doubted.isEmpty { expect(within: Self.dropShows) }
    retry = Task { [weak self] in
      try? await Task.sleep(for: .seconds(delay))
      guard let self, !Task.isCancelled else { return }
      self.open(after: failed ? s.way : nil)
    }
  }

  // MARK: Whether it's still there

  /// Back in front or a network change: dials now if there's no socket, else asks the one there is.
  func wake(_ reason: Wakeup) {
    guard started, !stopped else { return }
    if reason == .offline { return expect(within: Self.dropShows) }
    (failures, hushed, woken) = (0, 0, Date(timeIntervalSinceNow: -Self.oldDial))
    // What was expected before then is no word on now.
    forgive()
    if reason == .activeLong {
      // In doubt before then, they aren't worth asking again.
      for s in doubted { s.close() }
      doubted = []
    }
    if let s = socket, s.opened != nil {
      ask(s, sure: reason != .activeProbe, patience: reason == .activeLong ? 0 : Self.shortPatience)
    } else if let s = socket, Date().timeIntervalSince(s.dialed) <= Self.oldDial {
      expect(within: Self.silenceShows)
    } else {
      // One dialed a while ago may be gone with its network, or about to open.
      let tried = (socket ?? doubted.last)?.way
      if let s = socket { aside(s) }
      open(after: tried)
    }
    confirm()
  }

  /// What's held may not be the core's latest any more. One dialed says it is as it opens; one that's
  /// open, or was and hasn't answered yet, is asked for nothing: by its answer, all it had said is in.
  private func confirm() {
    guard !live.isEmpty else { return }
    asks += 1
    let this = asks
    Task { if (try? await page("entries", ["thread": "", "seqs": []])) != nil, asks == this { onCurrent() } }
  }

  /// What went out over HTTP has had nothing back for a while: with another way to go, the socket's
  /// asked if it's there, once it's been as quiet.
  func doubt() {
    guard credential.ways.count > 1, let s = socket, s.opened != nil, s.asked == nil,
      Date().timeIntervalSince(s.heard) >= Self.unanswered
    else { return }
    ask(s, sure: false, patience: patience(for: s))
  }

  /// How long a quiet one has to answer in front: with another way to go it's worth less of a wait,
  /// unless a file's on the link. Longer each time those before it went quiet too.
  private func patience(for s: Socket) -> Double {
    let first = credential.ways.count > 1 && !Blobs.busy ? Self.shortPatience : Self.quietPatience
    return first * (s.settled ? 1 : pow(2, Double(hushed)))
  }

  /// Asks a socket if it's there: with no answer in `patience`, another is dialed beside it, and
  /// whichever's heard from first is used. With none given it's iOS that likely took the socket, not
  /// the link: the same way again, which leaves the other fresh should the link go next.
  private func ask(_ s: Socket, sure: Bool, patience: Double) {
    let at = Date()
    s.asked = Asked(at: at, sure: sure)
    // URLSession can call a ping's handler more than once: a pong, then an error as the socket closes.
    s.task.sendPing { [weak self] error in
      Task { @MainActor in
        guard let self, self.uses(s) else { return }
        if error != nil { self.lost(s) } else if s.asked?.at == at { self.answered(s) }
      }
    }
    expect(within: Self.silenceShows)
    Task { [weak self] in
      if patience > 0 { try? await Task.sleep(for: .seconds(patience)) }
      guard let self, self.socket === s, s.asked?.at == at else { return }
      self.aside(s)
      self.socket = self.dial(by: patience > 0 ? self.way(after: s.way) : s.way)
    }
  }

  /// It's there: it's the one used, and whatever was dialed in its place isn't.
  private func answered(_ s: Socket) {
    s.asked = nil
    s.heard = Date()
    if s !== socket {
      retry?.cancel()
      retry = nil
      use(s)
    }
    reached()
    tell(s)
  }

  /// In front, asks after the socket when it has said nothing for a while, or leaves something sent
  /// unanswered: sleeps until either could be.
  private func mind() {
    minding?.cancel()
    minding = Task { [weak self] in
      while let self, !Task.isCancelled, let s = self.socket, s.opened != nil {
        var due = s.heard.addingTimeInterval(Self.quiet)
        if let since = self.order.first.flatMap({ self.waiting[$0]?.since }) {
          due = min(due, max(since, s.heard).addingTimeInterval(Self.unanswered))
        }
        let left = due.timeIntervalSinceNow
        if left > 0 {
          try? await Task.sleep(for: .seconds(left))
        } else if UIApplication.shared.applicationState == .background {
          return
        } else {
          if s.asked == nil { self.ask(s, sure: false, patience: self.patience(for: s)) }
          try? await Task.sleep(for: .seconds(Self.quietPatience))
        }
      }
    }
  }

  // MARK: Commands

  struct Rejected: LocalizedError {
    let reason: String
    var errorDescription: String? { reason }
  }

  struct Stopped: LocalizedError {
    var errorDescription: String? { "Unpaired" }
  }

  /// The sockets that take what's sent: one that hasn't answered may be there yet.
  private var live: [Socket] { all.filter { $0.opened != nil } }

  /// Once to each socket.
  private func write(_ message: JSON, as id: String, to s: Socket) {
    guard s.written.insert(id).inserted else { return }
    s.task.send(.string(message.text)) { _ in }
  }

  /// Sends now, or once the socket is back; a retry with the same id is a no-op in the brain.
  private func send(_ message: JSON) async throws -> JSON {
    let id = message["id"].str
    return try await withCheckedThrowingContinuation { done in
      guard !stopped else { return done.resume(throwing: Stopped()) }
      waiting[id] = (message, Date(), done)
      order.append(id)
      for s in live { write(message, as: id, to: s) }
      mind()
    }
  }

  @discardableResult
  func command(_ type: String, _ payload: JSON, id: String = UUID().uuidString) async throws -> Int {
    Int(try await send(["type": "command", "id": .string(id), "command": .string(type), "payload": payload])["seq"].number ?? 0)
  }

  /// What's asked for as it's opened: one of the core view's pages (`chat`, `transcript`).
  func page(_ name: String, _ args: JSON) async throws -> JSON {
    try await send(["type": "page", "id": .string(UUID().uuidString), "name": .string(name), "args": args])["value"]
  }

  /// Event types a widget on screen refreshes on, beyond what clients get anyway.
  func watch(_ types: [String]) {
    guard types != watched else { return }
    watched = types
    for s in live {
      s.written.remove("watch")
      tell(s)
    }
  }

  func emit(_ event: String, _ payload: JSON, id: String = UUID().uuidString) async throws {
    _ = try await send(["type": "emit", "id": .string(id), "event": .string(event), "payload": payload])
  }
}
