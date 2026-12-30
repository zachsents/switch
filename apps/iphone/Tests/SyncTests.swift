import CryptoKit
import Network
import XCTest

@testable import Switchboard

/// The app's socket, woken while one is still on its way, as an app is that's launched on a slow
/// network: the core here is one that opens each only as it's told to.
@MainActor final class SyncTests: XCTestCase {
  private struct Late: Error { let what: String }

  @MainActor private final class Core {
    private let listener: NWListener
    private var dialed: [(at: NWConnection, key: String)] = []
    /// Those the app is done with.
    private(set) var gone: Set<Int> = []

    var count: Int { dialed.count }
    var port: UInt16 { listener.port?.rawValue ?? 0 }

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
          guard let self, let key = said.first(where: { $0.lowercased().hasPrefix(name) })?.dropFirst(name.count) else { return }
          self.dialed.append((c, key.trimmingCharacters(in: .whitespaces)))
          self.mind(c, self.dialed.count - 1)
        }
      }
    }

    private func mind(_ c: NWConnection, _ i: Int) {
      c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { [weak self] _, _, ended, error in
        MainActor.assumeIsolated { if ended || error != nil { _ = self?.gone.insert(i) } else { self?.mind(c, i) } }
      }
    }

    /// Answers one, which opens it (RFC 6455, 4.2.2).
    func open(_ i: Int) {
      let accept = Data(Insecure.SHA1.hash(data: Data((dialed[i].key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))).base64EncodedString()
      let said = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n"
      dialed[i].at.send(content: Data(said.utf8), completion: .contentProcessed { _ in })
    }

    func stop() {
      listener.cancel()
      for d in dialed { d.at.cancel() }
    }
  }

  private var core: Core!
  private var sync: Sync!

  override func setUp() async throws {
    core = try Core()
    try await until("a core") { self.core.port != 0 }
    sync = Sync(credential: Credential(core: URL(string: "http://127.0.0.1:\(core.port)")!, token: "none"), source: "test")
    sync.start()
    try await until("the first dial") { self.core.count == 1 }
  }

  override func tearDown() async throws {
    sync?.stop()
    core?.stop()
  }

  private func until(_ what: String, _ holds: () -> Bool) async throws {
    let end = Date(timeIntervalSinceNow: 10)
    while !holds() {
      guard Date() < end else { throw Late(what: what) }
      try await Task.sleep(for: .milliseconds(20))
    }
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

  func testWokenAgainItKeepsTheFirst() async throws {
    try await wokenLate(for: 2)
    try await wokenLate(for: 3)
    core.open(0)
    try await until("a socket") { self.sync.link == .open }
    try await until("an end to the others") { self.core.gone == [1, 2] }
  }
}
