import CryptoKit
import Network
import XCTest

@testable import Switchboard

/// A core as far as the app's socket goes: one that opens each only as it's told to, says nothing back
/// unless it's told what to say, and answers a GET of what it holds, or of the rest of it.
@MainActor private final class Core {
  private let listener: NWListener
  private var dialed: [(at: NWConnection, key: String)] = []
  /// Those the app is done with.
  private(set) var gone: Set<Int> = []
  /// Whether it's there, to a socket that asks; and whether it takes what's sent.
  var answers = false
  var takes = false
  /// What it holds, by its path; how much of one it gives before it's told to give the rest, and how
  /// much it gave as it was asked; and what it says of one that isn't there whole.
  var holds: [String: Data] = [:]
  var gives: [String: Int] = [:]
  private(set) var gave: [String: Int] = [:]
  var says: [String: Int] = [:]
  /// Whether it gives the rest of one, or only all of it; and whether it has a tag for it, or only a date.
  var inParts = true
  var tagged = true
  private var giving: [String: NWConnection] = [:]
  /// The paths asked for, and the messages said on its sockets.
  private(set) var asked: [String] = []
  private(set) var heard: [JSON] = []

  var count: Int { dialed.count }
  var port: UInt16 { listener.port?.rawValue ?? 0 }
  var at: URL { URL(string: "http://127.0.0.1:\(port)")! }

  init() throws {
    listener = try NWListener(using: .tcp)
    listener.newConnectionHandler = { [weak self] c in MainActor.assumeIsolated { self?.take(c) } }
    listener.start(queue: .main)
  }

  private func take(_ c: NWConnection) {
    c.start(queue: .main)
    c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { [weak self] data, _, _, _ in
      MainActor.assumeIsolated {
        let name = "sec-websocket-key:"
        let said = String(decoding: data ?? Data(), as: UTF8.self).components(separatedBy: "\r\n")
        guard let self else { return }
        if let key = said.first(where: { $0.lowercased().hasPrefix(name) })?.dropFirst(name.count) {
          self.dialed.append((c, key.trimmingCharacters(in: .whitespaces)))
          self.mind(c, self.dialed.count - 1, Data())
        } else if let path = said[0].split(separator: " ").dropFirst().first?.split(separator: "?").first.map(String.init) {
          self.asked.append(path)
          // Kept by it, or never answered; nor is what's sent up.
          guard said[0].hasPrefix("GET "), let held = self.holds[path] else { return self.mind(c, nil, Data()) }
          let range = "range: bytes="
          let from = self.inParts ? said.first { $0.lowercased().hasPrefix(range) }.flatMap { Int($0.dropFirst(range.count).prefix { $0 != "-" }) } : nil
          let part = held.prefix(self.gives[path] ?? held.count).dropFirst(from ?? 0)
          let left = held.count - (from ?? 0)
          var head = "HTTP/1.1 \(from == nil ? self.says[path] ?? 200 : 206) As asked\r\nContent-Type: image/png\r\n"
          head += self.tagged ? "ETag: \"\(path)\"\r\n" : "Last-Modified: Thu, 31 Dec 2026 18:00:00 GMT\r\n"
          head += "Cache-Control: private, max-age=31536000, immutable\r\n"
          if let from { head += "Content-Range: bytes \(from)-\(held.count - 1)/\(held.count)\r\n" }
          (self.giving[path], self.gave[path]) = (c, part.count)
          c.send(
            content: Data("\(head)Content-Length: \(left)\r\nConnection: close\r\n\r\n".utf8) + part,
            completion: .contentProcessed { _ in if part.count == left { c.cancel() } })
        }
      }
    }
  }

  private func mind(_ c: NWConnection, _ i: Int?, _ had: Data) {
    c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { [weak self] data, _, ended, error in
      MainActor.assumeIsolated {
        guard let self else { return }
        var had = had + (data ?? Data())
        while i != nil, let (kind, said, rest) = Self.frame([UInt8](had)) {
          had = Data(rest)
          if kind == 9, self.answers { c.send(content: Data([0x8A, UInt8(said.count)] + said), completion: .contentProcessed { _ in }) }
          if kind == 1, let i, let said = JSON.parse(Data(said)) {
            self.heard.append(said)
            if self.takes { self.take(said["id"].str, on: i) }
          }
        }
        if ended || error != nil { if let i { self.gone.insert(i) } } else { self.mind(c, i, had) }
      }
    }
  }

  /// A frame of the app's (RFC 6455, 5.2): its kind, what it says, and what comes after it.
  private static func frame(_ d: [UInt8]) -> (UInt8, [UInt8], [UInt8])? {
    guard d.count > 1 else { return nil }
    let long = d[1] & 0x7F == 126
    let mask = long ? 4 : 2
    guard d.count >= mask + 4 else { return nil }
    let end = mask + 4 + (long ? Int(d[2]) << 8 | Int(d[3]) : Int(d[1] & 0x7F))
    guard d.count >= end else { return nil }
    return (d[0] & 0xF, (mask + 4..<end).map { d[$0] ^ d[mask + ($0 - mask) % 4] }, Array(d[end...]))
  }

  /// Answers one, which opens it (RFC 6455, 4.2.2).
  func open(_ i: Int) {
    let accept = Data(Insecure.SHA1.hash(data: Data((dialed[i].key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))).base64EncodedString()
    let said = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
    dialed[i].at.send(content: Data(said.utf8), completion: .contentProcessed { _ in })
  }

  /// Gives the next `n` bytes of what it was giving of `path`, or all there's left.
  func give(_ path: String, _ n: Int? = nil) {
    guard let held = holds[path], let c = giving[path] else { return }
    let at = gives[path] ?? 0
    let end = min(held.count, at + (n ?? held.count))
    gives[path] = end
    c.send(content: held[at..<end], completion: .contentProcessed { _ in if end == held.count { c.cancel() } })
  }

  /// The connection what it was giving of `path` went by is gone.
  func cut(_ path: String) { giving[path]?.forceCancel() }

  /// Says it has what was sent as `id`.
  func take(_ id: String, on i: Int) {
    let said = [UInt8](JSON.object(["type": "receipt", "id": .string(id), "seq": 1]).text.utf8)
    dialed[i].at.send(content: Data([0x81, UInt8(said.count)] + said), completion: .contentProcessed { _ in })
  }

  func stop() {
    listener.cancel()
    for d in dialed { d.at.cancel() }
  }
}

private struct Late: Error { let what: String }

@MainActor private func until(_ what: String, within seconds: Double = 10, _ holds: () async -> Bool) async throws {
  let end = Date(timeIntervalSinceNow: seconds)
  while !(await holds()) {
    guard Date() < end else { throw Late(what: what) }
    try await Task.sleep(for: .milliseconds(20))
  }
}

/// The app's socket, woken while one is still on its way, as an app is that's launched on a slow
/// network.
@MainActor final class SyncTests: XCTestCase {
  private var core: Core!
  private var sync: Sync!

  override func setUp() async throws {
    core = try Core()
    try await until("a core") { self.core.port != 0 }
    sync = Sync(credential: Credential(core: core.at, token: "none"), source: "test")
    sync.start()
    try await until("the first dial") { self.core.count == 1 }
  }

  override func tearDown() async throws {
    sync?.stop()
    core?.stop()
  }

  /// In front again (iOS says so twice over as an app is opened from the lock screen), a while into a dial.
  private func wokenLate(for dial: Int) async throws {
    try await Task.sleep(for: .seconds(1.2))
    sync.wake(.activeProbe)
    try await until("dial \(dial)") { self.core.count == dial }
  }

  func testOneOnItsWayIsUsedIfItOpensFirst() async throws {
    try await wokenLate(for: 2)
    core.open(0)
    try await until("a socket") { self.sync.link == .open }
    try await until("an end to the other") { self.core.gone == [1] }
  }

  func testTheNewOneIsUsedIfItOpensFirst() async throws {
    try await wokenLate(for: 2)
    core.open(1)
    try await until("a socket") { self.sync.link == .open }
    try await until("an end to the other") { self.core.gone == [0] }
  }

  func testWokenAgainItKeepsThemAll() async throws {
    try await wokenLate(for: 2)
    try await wokenLate(for: 3)
    XCTAssertEqual(core.gone, [])
    core.open(0)
    try await until("a socket") { self.sync.link == .open }
    try await until("an end to the others") { self.core.gone == [1, 2] }
  }
}

/// Two ways to one core: its own address, and the one it was paired at, which passes the app on.
@MainActor final class WaysTests: XCTestCase {
  private var own: Core!
  private var paired: Core!
  private var sync: Sync!

  override func setUp() async throws {
    (own, paired) = (try Core(), try Core())
    try await until("two ways") { self.own.port != 0 && self.paired.port != 0 }
  }

  override func tearDown() async throws {
    sync?.stop()
    if Phone.shared.credential != nil { Phone.shared.unpair() }
    own?.stop()
    paired?.stop()
  }

  private func start(own at: URL?) {
    sync = Sync(credential: Credential(core: paired.at, token: "none", own: at), source: "test")
    sync.start()
  }

  func testTheOtherIsUsedWhenTheFirstIsLate() async throws {
    start(own: own.at)
    try await until("the first dial") { self.own.count == 1 }
    try await until("one the other way") { self.paired.count == 1 }
    paired.open(0)
    try await until("a socket") { self.sync.link == .open }
    XCTAssertEqual(sync.way, paired.at)
    try await until("an end to the first") { self.own.gone == [0] }
  }

  func testTheOtherIsUsedWhenTheFirstIsntThere() async throws {
    let at = own.at
    own.stop()
    try await until("an end to it") { (try? await URLSession.shared.data(from: at)) == nil }
    start(own: at)
    try await until("one the other way") { self.paired.count == 1 }
    paired.open(0)
    try await until("a socket") { self.sync.link == .open }
    XCTAssertEqual(sync.way, paired.at)
  }

  func testTheFirstIsUsedIfItOpensLate() async throws {
    start(own: own.at)
    try await until("one the other way") { self.paired.count == 1 }
    own.open(0)
    try await until("a socket") { self.sync.link == .open }
    XCTAssertEqual(sync.way, own.at)
    try await until("an end to the other") { self.paired.gone == [0] }
  }

  func testWokenAgainItKeepsOneEachWay() async throws {
    start(own: own.at)
    try await until("one the other way") { self.paired.count == 1 }
    try await Task.sleep(for: .seconds(1.2))
    sync.wake(.networkChanged)
    try await until("one more") { self.own.count == 2 }
    XCTAssertEqual(paired.gone, [])
    paired.open(0)
    try await until("a socket") { self.sync.link == .open }
    XCTAssertEqual(sync.way, paired.at)
    try await until("an end to the others") { self.own.gone == [0, 1] }
  }

  func testAWayWhoseDialWentWithItsNetworkIsDialedAgain() async throws {
    start(own: own.at)
    try await until("a dial") { self.own.count == 1 }
    try await Task.sleep(for: .seconds(1.2))
    sync.wake(.networkChanged)
    try await until("one the other way") { self.paired.count == 1 }
    try await until("another by the first") { self.own.count == 2 }
    own.open(1)
    try await until("a socket") { self.sync.link == .open }
    XCTAssertEqual(sync.way, own.at)
    try await until("an end to the others") { self.own.gone == [0] && self.paired.gone == [0] }
  }

  func testWhatsSentGoesTheOtherWayWhenTheFirstIsSilent() async throws {
    start(own: own.at)
    try await until("a dial") { self.own.count == 1 }
    own.open(0)
    try await until("a socket") { self.sync.link == .open }
    let sent = Task { try await self.sync.emit("test", [:], id: "one") }
    try await until("one the other way") { self.paired.count == 1 }
    XCTAssert(own.heard.contains { $0["id"].str == "one" }, "it went by the first")
    paired.open(0)
    try await until("it there too") { self.paired.heard.contains { $0["id"].str == "one" } }
    paired.take("one", on: 0)
    try await sent.value
    XCTAssertEqual(sync.way, paired.at)
  }

  func testOneThatsOnlySlowToAnswerIsKept() async throws {
    own.answers = true
    start(own: own.at)
    try await until("a dial") { self.own.count == 1 }
    own.open(0)
    try await until("a socket") { self.sync.link == .open }
    let sent = Task { try await self.sync.emit("test", [:], id: "one") }
    try await Task.sleep(for: .seconds(4))
    own.take("one", on: 0)
    try await sent.value
    XCTAssertEqual(paired.count, 0)
  }

  func testAPictureComesTheOtherWayAndIsKeptForBoth() async throws {
    let picture = Data((0..<900).map { UInt8($0 % 251) })
    own.takes = true
    paired.holds["/blobs/a"] = picture
    let credential = Credential(core: paired.at, token: "none", own: own.at)
    Phone.shared.pairing.paired(credential)
    try await until("a dial") { self.own.count == 1 }
    own.open(0)
    try await until("a socket") { Phone.shared.sync?.link == .open }
    let url = paired.at.appending(path: "blobs/a")
    let drawn = Task { await Blobs.picture(url) {} }
    try await until("it asked for by the first") { self.own.asked.contains("/blobs/a") }
    try await until("one the other way") { self.paired.count == 1 }
    paired.open(0)
    let came = await drawn.value
    XCTAssertEqual(came, picture)
    // Launched again it goes by the first way, which still has nothing to say.
    try await until("it kept") { await Blobs.had([url]) != nil }
    Phone.shared.pairing.paired(credential)
    XCTAssertEqual(Phone.shared.sync?.way, own.at)
    let again = await Blobs.picture(url) {}
    XCTAssertEqual(again, picture)
    XCTAssertEqual(own.asked.filter { $0 == "/blobs/a" }.count, 1)
  }

  /// A picture that began to come by the first way as the other came up.
  private func comingAsItMoves(_ picture: Data) async throws -> Task<Data?, Never> {
    own.takes = true
    (own.holds["/blobs/a"], own.gives["/blobs/a"]) = (picture, 0)
    paired.holds["/blobs/a"] = picture
    Phone.shared.pairing.paired(Credential(core: paired.at, token: "none", own: own.at))
    try await until("a dial") { self.own.count == 1 }
    own.open(0)
    try await until("a socket") { Phone.shared.sync?.link == .open }
    let url = paired.at.appending(path: "blobs/a")
    let drawn = Task { await Blobs.picture(url) {} }
    try await until("one the other way") { self.paired.count == 1 }
    // More than the 512 bytes URLSession keeps to itself till it can tell what they are.
    own.give("/blobs/a", 3000)
    try await Task.sleep(for: .seconds(0.7))
    paired.open(0)
    try await until("it to be the one in use") { Phone.shared.sync?.way == self.paired.at }
    return drawn
  }

  func testAPictureStillComingIsLeftToCome() async throws {
    let picture = Data((0..<9000).map { UInt8($0 % 241) })
    let drawn = try await comingAsItMoves(picture)
    for _ in 0..<3 {
      try await Task.sleep(for: .seconds(1))
      own.give("/blobs/a", 1000)
    }
    own.give("/blobs/a")
    let came = await drawn.value
    XCTAssertEqual(came, picture)
    XCTAssertFalse(paired.asked.contains("/blobs/a"), "it was begun again")
  }

  func testOneLeftThereThatStopsIsAskedForAgain() async throws {
    let picture = Data((0..<9000).map { UInt8($0 % 239) })
    let drawn = try await comingAsItMoves(picture)
    XCTAssertFalse(paired.asked.contains("/blobs/a"))
    try await until("it asked for the other way") { self.paired.asked.contains("/blobs/a") }
    let came = await drawn.value
    XCTAssertEqual(came, picture)
  }

  /// Up by the first way, whose socket takes what it's sent and says nothing of itself.
  private func upByTheFirst() async throws {
    own.takes = true
    Phone.shared.pairing.paired(Credential(core: paired.at, token: "none", own: own.at))
    try await until("a dial") { self.own.count == 1 }
    own.open(0)
    try await until("a socket") { Phone.shared.sync?.link == .open }
  }

  func testOnesJustAskedForDontHideThatNothingComes() async throws {
    try await upByTheFirst()
    let scrolled = Task {
      for i in 0..<20 {
        Task { await Blobs.picture(self.paired.at.appending(path: "blobs/\(i)")) {} }
        try await Task.sleep(for: .seconds(0.7))
      }
    }
    defer { scrolled.cancel() }
    try await until("one the other way", within: 6) { self.paired.count == 1 }
  }

  func testAPhotoGoingUpSaysNothingOfTheLink() async throws {
    (own.holds["/blobs"], own.says["/blobs"]) = (JSON.object(["at": 0]).data, 409)
    try await upByTheFirst()
    let photo = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try Data(repeating: 7, count: 100_000).write(to: photo)
    defer { try? FileManager.default.removeItem(at: photo) }
    let sent = Task { try await Blobs.upload(photo, as: "one", name: "a.jpg", type: "image/jpeg") }
    try await until("it on its way") { self.own.asked.count { $0 == "/blobs" } == 2 }
    try await Task.sleep(for: .seconds(4))
    XCTAssertEqual(paired.count, 0, "it was taken for a link that went")
    Blobs.stop("one")
    _ = try? await sent.value
  }

  /// A file cut a third of the way in, with one way to the core: what it gave the second time.
  private func cut(inParts: Bool) async throws -> Int? {
    let bytes = Data((0..<300_000).map { UInt8($0 % 241) })
    (paired.holds["/blobs/f"], paired.gives["/blobs/f"], paired.inParts) = (bytes, 100_000, inParts)
    Phone.shared.pairing.paired(Credential(core: paired.at, token: "none"))
    try await until("a dial") { self.paired.count == 1 }
    paired.open(0)
    try await until("a socket") { Phone.shared.sync?.link == .open }
    let file = Task { try await Blobs.file(self.paired.at.appending(path: "blobs/f"), folder: UUID().uuidString, name: "f.bin") }
    try await until("it asked for") { self.paired.asked.contains("/blobs/f") }
    try await Task.sleep(for: .seconds(0.5))
    paired.gives["/blobs/f"] = nil
    paired.cut("/blobs/f")
    let at = try await file.value
    XCTAssert(try Data(contentsOf: at) == bytes, "it isn't what it was")
    try FileManager.default.removeItem(at: at.deletingLastPathComponent())
    return paired.gave["/blobs/f"]
  }

  func testAFileThatsCutGoesOnFromThere() async throws {
    let gave = try await cut(inParts: true)
    XCTAssertEqual(gave, 200_000)
  }

  func testAFileKnownOnlyByItsDateGoesOnToo() async throws {
    paired.tagged = false
    let gave = try await cut(inParts: true)
    XCTAssertEqual(gave, 200_000)
  }

  func testAFileGivenOnlyWholeIsAskedForAgain() async throws {
    let gave = try await cut(inParts: false)
    XCTAssertEqual(gave, 300_000)
  }

  func testAFileGoesOnByTheOtherWay() async throws {
    let bytes = Data((0..<300_000).map { UInt8($0 % 251) })
    (own.holds["/blobs/f"], own.gives["/blobs/f"]) = (bytes, 100_000)
    paired.holds["/blobs/f"] = bytes
    try await upByTheFirst()
    let file = Task { try await Blobs.file(self.paired.at.appending(path: "blobs/f"), folder: UUID().uuidString, name: "f.bin") }
    try await until("one the other way") { self.paired.count == 1 }
    paired.open(0)
    let at = try await file.value
    XCTAssert(try Data(contentsOf: at) == bytes, "it isn't what it was")
    XCTAssertEqual(paired.gave["/blobs/f"], 200_000, "only the rest of it")
    try FileManager.default.removeItem(at: at.deletingLastPathComponent())
  }

  func testItLearnsWhereTheCoreIsReached() async throws {
    paired.holds["/auth/self"] = JSON.object(["id": "a", "core": .string(own.at.absoluteString)]).data
    own.holds["/auth/self"] = JSON.object(["id": "a"]).data
    start(own: nil)
    sync.learn()
    try await until("the core's own way") { self.sync.credential.own == self.own.at }
    XCTAssertEqual(sync.way, paired.at, "the one that's reached it, till another has")
    Credential.forget()
  }

  func testOneKeptBeforeThereWereTwoStillReads() throws {
    let kept = try JSONDecoder().decode(Credential.self, from: Data(#"{"core":"http://a:4871","token":"b"}"#.utf8))
    XCTAssertEqual(kept.ways, [URL(string: "http://a:4871")!])
    let both = Credential(core: kept.core, token: "b", own: own.at)
    XCTAssertEqual(try JSONDecoder().decode(Credential.self, from: JSONEncoder().encode(both)).ways, [own.at, kept.core])
  }

  func testOneThatDoesntAnswerJustNowIsKept() async throws {
    paired.holds["/auth/self"] = JSON.object(["id": "a", "core": .string(own.at.absoluteString)]).data
    start(own: own.at)
    sync.learn()
    try await until("it asked") { self.paired.asked.contains("/auth/self") }
    try await Task.sleep(for: .seconds(0.5))
    XCTAssertEqual(sync.credential.own, own.at)
  }

  func testItDoesntTakeAnotherCoresWord() async throws {
    paired.holds["/auth/self"] = JSON.object(["id": "a", "core": .string(own.at.absoluteString)]).data
    own.holds["/auth/self"] = JSON.object(["id": "b"]).data
    start(own: nil)
    sync.learn()
    try await until("it asked") { self.own.asked.contains("/auth/self") }
    try await Task.sleep(for: .seconds(0.5))
    XCTAssertNil(sync.credential.own)
  }

  func testOnlyTheCoresGoesByItsWays() {
    let credential = Credential(core: paired.at, token: "none", own: own.at)
    let ours = URL(string: "\(paired.at)/blobs/a?type=image%2Fpng&name=a%20b.png")!
    XCTAssertEqual(credential.url(ours, by: own.at).absoluteString, "\(own.at)/blobs/a?type=image%2Fpng&name=a%20b.png")
    let other = URL(string: "https://example.com/a.png")!
    XCTAssertEqual(credential.url(other, by: own.at), other)
    XCTAssertEqual(credential.url(credential.url(ours, by: own.at), by: paired.at), ours)
  }
}
