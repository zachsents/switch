import CoreTelephony
import Darwin
import Foundation
import Network
import QuartzCore
import UIKit

/// How long the phone waited on the network, sent to the core as `client.perf` emits (kind `net`): the
/// frames can all be quick while what they show is an hour old. Each launch, return to the front, page
/// opened and message sent is a record: when it first had something on screen (`firstMs`: lines drawn,
/// not only held), when all that's in view of it was the core's latest (`currentMs`; none when the user
/// left before), and what it took, as sockets dialed, when one opened and first said something, bytes,
/// and the kind of network. A launch says when what the last run held was in (`keptMs`), if it held
/// anything. With two ways to the core (`Credential.ways`), whether it opened by the core's `own`, and
/// how often the one in use changed (`moved`). Timings, counts and kinds: no words, and no name of a
/// space, a person, a network or a place.
@MainActor
final class Net {
  static let shared = Net()

  /// One wait, its times from `begun`.
  private struct Wait {
    let what: String
    let begun: CFTimeInterval
    /// The same moment by the clock, which events are stamped by.
    let wall: Double
    let wire: Wire
    var info: [String: JSON] = [:]
    var first: Double?
    var current: Double?
    var dials = 0
    var connected: Double?
    var heard: Double?
    var bytes = 0
    var messages = 0
    var events = 0
    var snapshots = 0
    var lost = 0

    var now: Double { CACurrentMediaTime() - begun }
  }

  private var waits: [Wait] = []
  private var looking = false
  private var batch: [JSON] = []
  /// Pages opened with all they show here and current: only counted.
  private var quick = 0
  private var pictures = (n: 0, ms: 0.0, longest: 0.0, bytes: 0)
  private var moved = 0
  private var path: NWPath?
  /// The app has been in front since it was launched.
  private var fronted = false
  private let born = CACurrentMediaTime()

  private init() {
    NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
      MainActor.assumeIsolated { Net.shared.left() }
    }
  }

  // MARK: What's waited for

  /// The app starts: timed from the process's own start, unless iOS had it made ready long before.
  func launched() {
    let ago = Self.age()
    begin("launch", ago: ago < 2 ? ago : 0, info: ["prewarmed": .bool(ago >= 2)])
  }

  /// It's opened on what the last run held.
  func kept() { each { if $0.what == "launch" { $0.info["keptMs"] = Self.ms($0.now) } } }

  /// In front, after `away` seconds behind; none for a launch, or a glance at Control Center.
  func fronted(away: Double?) {
    if !fronted {
      fronted = true
      // Launched behind (a push, a reply from the lock screen), its wait begins as it's looked at.
      if CACurrentMediaTime() - born > 5 {
        waits = []
        begin("launch", info: ["behind": true])
      }
      return look()
    }
    guard let away else { return }
    waits = []
    begin("resume", info: ["awayS": .number(away.rounded())])
    look()
  }

  /// A page opened.
  func opening(_ screen: String) {
    waits.removeAll { $0.what == "open" }
    begin("open", info: ["screen": .string(screen)])
    look()
  }

  /// A message the core has, `ms` after it was sent.
  func sent(_ ms: Double, files: Int) {
    batch.append(["what": "send", "ms": .number(ms.rounded()), "files": .number(Double(files)), "net": kind])
    if batch.count >= 8 { flush() }
  }

  /// A picture that came from the core, drawn `ms` after it was asked for.
  func picture(_ ms: Double, bytes: Int) {
    pictures = (pictures.n + 1, pictures.ms + ms, max(pictures.longest, ms), pictures.bytes + bytes)
  }

  private func begin(_ what: String, ago: Double = 0, info: [String: JSON] = [:]) {
    waits.append(
      Wait(what: what, begun: CACurrentMediaTime() - ago, wall: (Date().timeIntervalSince1970 - ago) * 1000, wire: Wire.now(), info: info))
  }

  // MARK: What the socket tells

  func path(_ p: NWPath) { path = p }

  func dialed() { each { $0.dials += 1 } }

  func connected(own: Bool?, moved: Bool) {
    if moved { self.moved += 1 }
    each {
      guard $0.connected == nil else { return }
      $0.connected = $0.now
      if let own { $0.info["own"] = .bool(own) }
    }
  }

  func lost() { each { $0.lost += 1 } }

  func heard(_ bytes: Int) {
    each {
      if $0.heard == nil { $0.heard = $0.now }
      $0.bytes += bytes
      $0.messages += 1
    }
  }

  func snapshot() { each { $0.snapshots += 1 } }

  func events(_ n: Int) { each { $0.events += n } }

  private func each(_ change: (inout Wait) -> Void) { for i in waits.indices { change(&waits[i]) } }

  // MARK: What's on screen

  /// What the page in front has drawn by now, on screen two frames from here: something, or all there is.
  func look() {
    guard fronted, !looking, !waits.isEmpty else { return }
    let (shows, whole) = (Phone.shared.showing, Phone.shared.whole)
    guard waits.contains(where: { ($0.first == nil && shows) || ($0.current == nil && whole) }) else { return }
    looking = true
    let asked = CACurrentMediaTime()
    Task {
      await Frames.pass()
      looking = false
      // What came in as it was asked may have more to draw than those two frames took.
      let still = whole && Phone.shared.whole
      for i in waits.indices where waits[i].begun <= asked {
        let now = waits[i].now
        if waits[i].first == nil {
          waits[i].first = now
          if waits[i].what == "open" { Perf.shared.drawn() }
        }
        if still, waits[i].current == nil { waits[i].current = now }
      }
      end()
      look()
    }
  }

  // MARK: Telling

  /// Waits that are over, recorded.
  private func end() {
    let over = waits.filter { $0.first != nil && $0.current != nil }
    waits.removeAll { $0.first != nil && $0.current != nil }
    for w in over { record(w) }
    if over.contains(where: { $0.what != "open" }) || batch.count >= 8 { flush() }
  }

  /// The app's left: what it still waited for is told as it stands.
  private func left() {
    for w in waits { record(w) }
    waits = []
    flush()
  }

  private func record(_ w: Wait) {
    if w.what == "open", w.dials == 0, let first = w.first, first < 0.2, let current = w.current, current <= first {
      quick += 1
      return
    }
    let used = Wire.now().since(w.wire)
    var r = w.info
    r["what"] = .string(w.what)
    r["at"] = .number(w.wall.rounded())
    r["firstMs"] = Self.ms(w.first)
    r["currentMs"] = Self.ms(w.current)
    r["waitedMs"] = Self.ms(w.now)
    r["dials"] = .number(Double(w.dials))
    r["lost"] = .number(Double(w.lost))
    r["connectedMs"] = Self.ms(w.connected)
    r["heardMs"] = Self.ms(w.heard)
    r["bytes"] = .number(Double(w.bytes))
    r["messages"] = .number(Double(w.messages))
    r["events"] = .number(Double(w.events))
    r["snapshots"] = .number(Double(w.snapshots))
    // On the air and through the tunnel, for every app: the socket doesn't say what it took compressed.
    r["airIn"] = .number(Double(used.airIn))
    r["airOut"] = .number(Double(used.airOut))
    r["tunnelIn"] = .number(Double(used.tunnelIn))
    r["tunnelOut"] = .number(Double(used.tunnelOut))
    r["net"] = kind
    batch.append(.object(r))
  }

  private func flush() {
    guard !batch.isEmpty else { return }
    var data: [String: JSON] = ["records": .array(batch), "quick": .number(Double(quick))]
    if pictures.n > 0 {
      data["pictures"] = [
        "n": .number(Double(pictures.n)), "ms": .number(pictures.ms.rounded()), "longestMs": .number(pictures.longest.rounded()),
        "bytes": .number(Double(pictures.bytes)),
      ]
    }
    if moved > 0 { data["moved"] = .number(Double(moved)) }
    batch = []
    quick = 0
    moved = 0
    pictures = (0, 0, 0, 0)
    Task {
      // Asked of a system service, so off the main thread.
      if let radio = await Self.radio() { data["radio"] = .string(radio) }
      Perf.shared.emit("net", .object(data))
    }
  }

  private static func ms(_ seconds: Double?) -> JSON { seconds.map { .number(($0 * 1000).rounded()) } ?? .null }

  /// "cellular", "wifi expensive": the kind of network, never which.
  private var kind: JSON {
    guard let path else { return .null }
    guard path.status == .satisfied else { return "none" }
    let on = [(NWInterface.InterfaceType.wifi, "wifi"), (.cellular, "cellular"), (.wiredEthernet, "wired")].first { path.usesInterfaceType($0.0) }?.1
    return .string([on ?? "other", path.isExpensive ? "expensive" : "", path.isConstrained ? "constrained" : ""].filter { !$0.isEmpty }.joined(separator: " "))
  }

  /// "LTE", "NR": the radio's technology, when there's one.
  @concurrent nonisolated private static func radio() async -> String? {
    CTTelephonyNetworkInfo().serviceCurrentRadioAccessTechnology?.values.first.map { $0.replacingOccurrences(of: "CTRadioAccessTechnology", with: "") }
  }

  /// Seconds since this process began.
  private static func age() -> Double {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var name = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    guard sysctl(&name, 4, &info, &size, nil, 0) == 0 else { return 0 }
    let start = info.kp_proc.p_starttime
    return max(0, Date().timeIntervalSince1970 - Double(start.tv_sec) - Double(start.tv_usec) / 1_000_000)
  }

  /// Bytes through the phone's radios and tunnels so far, every app's, as its interfaces count them.
  private struct Wire {
    var airIn: UInt32 = 0
    var airOut: UInt32 = 0
    var tunnelIn: UInt32 = 0
    var tunnelOut: UInt32 = 0

    static func now() -> Wire {
      var out = Wire()
      var list: UnsafeMutablePointer<ifaddrs>?
      guard getifaddrs(&list) == 0 else { return out }
      defer { freeifaddrs(list) }
      var at = list
      while let i = at?.pointee {
        at = i.ifa_next
        guard i.ifa_addr?.pointee.sa_family == UInt8(AF_LINK), let data = i.ifa_data?.assumingMemoryBound(to: if_data.self).pointee else { continue }
        let name = String(cString: i.ifa_name)
        if name.hasPrefix("utun") {
          out.tunnelIn &+= data.ifi_ibytes
          out.tunnelOut &+= data.ifi_obytes
        } else if name == "en0" || name.hasPrefix("pdp_ip") {
          out.airIn &+= data.ifi_ibytes
          out.airOut &+= data.ifi_obytes
        }
      }
      return out
    }

    /// Since `was`: the counters are 32 bits and come round again.
    func since(_ was: Wire) -> Wire {
      Wire(airIn: airIn &- was.airIn, airOut: airOut &- was.airOut, tunnelIn: tunnelIn &- was.tunnelIn, tunnelOut: tunnelOut &- was.tunnelOut)
    }
  }
}
