import Darwin
import Foundation
import MachO
import MetricKit
import OSLog
import QuartzCore
import Synchronization
import UIKit

/// How smooth the app runs on the phone, sent to the core as `client.perf` emits, for finding what
/// freezes it: a pass of the main thread that ran 100 ms or more (40 in a scroll, where a dropped
/// frame or two is felt), with its stacks sampled while it
/// ran (`stall`); the frames of opening a space and of each scroll of a chat (`frames`, a batch);
/// how long it waited on the network (`net`, Net.swift);
/// and MetricKit's daily metrics (`metrics`: hitches, hang times, these intervals' durations). Each
/// is timings, counts and code addresses: no words of a message and no names. The same intervals
/// go to Instruments (Points of Interest) as signposts.
@MainActor
final class Perf: NSObject, MXMetricManagerSubscriber {
  static let shared = Perf()

  nonisolated static let signposter = OSSignposter(subsystem: "switchboard.perf", category: .pointsOfInterest)
  nonisolated static let metricLog = MXMetricManager.makeLogHandle(category: "perf")

  private let watchdog = Watchdog()
  private var started = false
  /// The spaces opened this launch.
  private var opened: Set<String> = []
  private var meter: Meter?
  private var link: CADisplayLink?
  private var batch: [JSON] = []
  /// Lines in the chat last shown.
  var lines = 0
  private var stalls = 0
  private static let mostStalls = 40
  /// Those under 100 ms, a scroll's, counted apart so they never crowd out the long ones.
  private var short = 0
  private static let mostShort = 20
  private let launched = CACurrentMediaTime()
  private static let sentKey = "perfMetricsSent"

  /// While a page opens, how long the app's own code took in it, by part: each view's body (making
  /// its value, not its children's), a few measures and parses. Its whole second, and the longest
  /// frame's own; set apart from SwiftUI's work by what's left of the frame.
  nonisolated(unsafe) private static var parts: [String: (n: Int, s: Double)] = [:]
  nonisolated(unsafe) private static var frameParts: [String: (n: Int, s: Double)] = [:]
  nonisolated(unsafe) private static var timing = false

  /// Times `make` as the part `name` while a page opens.
  nonisolated static func timed<V>(_ name: String, _ make: () -> V) -> V {
    guard timing, Thread.isMainThread else { return make() }
    let t = CACurrentMediaTime()
    let v = make()
    let d = CACurrentMediaTime() - t
    parts[name, default: (0, 0)].n += 1
    parts[name, default: (0, 0)].s += d
    frameParts[name, default: (0, 0)].n += 1
    frameParts[name, default: (0, 0)].s += d
    return v
  }

  nonisolated private static func json(_ p: [String: (n: Int, s: Double)]) -> JSON {
    .object(p.mapValues { .object(["n": .number(Double($0.n)), "ms": .number(ms($0.s))]) })
  }

  /// The frames of one interval, as the display link saw them.
  private struct Meter {
    let kind: String
    let begun: CFTimeInterval
    var last: CFTimeInterval
    /// When it ends; none while a scroll goes on.
    var until: CFTimeInterval?
    var frames = 0
    var longest = 0.0
    var first: Double?
    var hitches = 0
    var hitch = 0.0
    var info: [String: JSON]
    var signpost: OSSignpostIntervalState
    /// The longest frame's parts.
    var longestParts: [String: (n: Int, s: Double)] = [:]
    /// An open's first frames, each one's length: which of them is the long one.
    var each: [Double] = []
  }

  func start() {
    guard !started else { return }
    started = true
    watchdog.start { report in Task { @MainActor in Perf.shared.stalled(report) } }
    MXMetricManager.shared.add(self)
    metrics(MXMetricManager.shared.pastPayloads)
    let center = NotificationCenter.default
    center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
      MainActor.assumeIsolated { Perf.shared.watchdog.awake(true) }
    }
    center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
      MainActor.assumeIsolated {
        Perf.shared.watchdog.awake(false)
        Perf.shared.finish()
        Perf.shared.flush()
      }
    }
    if UIApplication.shared.applicationState == .active { watchdog.awake(true) }
  }

  /// A page opened: its frames for the next second.
  func opening(_ screen: String, id: String) {
    let first = opened.insert(id).inserted
    begin(
      "open", until: 1.0,
      info: [
        "screen": .string(screen), "first": .bool(first), "firstOfLaunch": .bool(first && opened.count == 1),
        // Opened at a message (a notification, a find), it draws down to that one at once.
        "atMessage": .bool(Phone.shared.chatAt[id] != nil),
        "sinceLaunchMs": .number(Self.ms(CACurrentMediaTime() - launched)),
      ])
  }

  /// The page being opened has lines on screen: how long that took, beside its frames.
  func drawn() {
    guard let m = meter, m.kind == "open", m.info["linesMs"] == nil else { return }
    meter?.info["linesMs"] = .number(Self.ms(CACurrentMediaTime() - m.begun))
  }

  /// A chat's scroll moving or come to rest: its frames while it moves.
  func scrolling(_ moving: Bool) {
    if moving {
      if meter == nil {
        begin("scroll", until: nil, info: [:])
      } else if meter?.kind == "scroll" {
        meter?.until = nil
      }
    } else if meter?.kind == "scroll", meter?.until == nil {
      meter?.until = CACurrentMediaTime() + 0.25
    }
  }

  private func begin(_ kind: String, until: Double?, info: [String: JSON]) {
    finish()
    let now = CACurrentMediaTime()
    let name: StaticString = kind == "open" ? "open" : "scroll"
    let state = Self.signposter.beginInterval(name)
    mxSignpost(.begin, log: Self.metricLog, name: name)
    meter = Meter(kind: kind, begun: now, last: now, until: until.map { now + $0 }, info: info, signpost: state)
    Self.timing = true
    watchdog.least.store(kind == "scroll" ? 40 : 100, ordering: .relaxed)
    Self.parts = [:]
    Self.frameParts = [:]
    if link == nil {
      let l = CADisplayLink(target: self, selector: #selector(tick))
      l.add(to: .main, forMode: .common)
      link = l
    }
  }

  @objc private func tick(_ link: CADisplayLink) {
    guard var m = meter else { return finish() }
    let now = link.timestamp
    let expected = max(link.targetTimestamp - link.timestamp, 1.0 / 120)
    let delta = max(0, now - m.last)
    if m.frames == 0 { m.first = delta }
    m.frames += 1
    if delta > m.longest { m.longestParts = Self.frameParts }
    if m.kind == "open", m.each.count < 24 { m.each.append(delta) }
    Self.frameParts = [:]
    m.longest = max(m.longest, delta)
    if delta > expected * 1.5 {
      m.hitches += 1
      m.hitch += delta - expected
    }
    m.last = now
    meter = m
    if let until = m.until, now >= until { finish() }
  }

  /// The interval measured, into the batch.
  private func finish() {
    link?.invalidate()
    link = nil
    guard let m = meter else { return }
    meter = nil
    Self.timing = false
    watchdog.least.store(100, ordering: .relaxed)
    let name: StaticString = m.kind == "open" ? "open" : "scroll"
    Self.signposter.endInterval(name, m.signpost)
    mxSignpost(.end, log: Self.metricLog, name: name)
    let span = max(m.last - m.begun, 0.001)
    if m.kind == "scroll", span < 0.2 || m.frames < 5 { return }
    var record = m.info
    record["kind"] = .string(m.kind)
    record["at"] = .number((Date().timeIntervalSince1970 - (CACurrentMediaTime() - m.begun)) * 1000)
    record["ms"] = .number(Self.ms(span))
    record["frames"] = .number(Double(m.frames))
    record["longestMs"] = .number(Self.ms(m.longest))
    record["firstMs"] = .number(Self.ms(m.first ?? 0))
    record["hitches"] = .number(Double(m.hitches))
    record["hitchMs"] = .number(Self.ms(m.hitch))
    record["hitchMsPerS"] = .number(Self.ms(m.hitch) / span)
    record["lines"] = .number(Double(lines))
    record["longestParts"] = Self.json(m.longestParts)
    if m.kind == "open" {
      record["parts"] = Self.json(Self.parts)
      record["frameMs"] = .array(m.each.map { .number(Self.ms($0)) })
    }
    batch.append(.object(record))
    if batch.count >= 12 { flush() }
  }

  private func flush() {
    guard !batch.isEmpty || !sheets.isEmpty else { return }
    emit("frames", ["records": .array(batch), "sheets": .object(sheets.mapValues { .number(Double($0)) })])
    batch = []
    sheets = [:]
  }

  /// The sheet up over the page, if one is.
  var sheet: String? {
    didSet {
      if let sheet, sheet != oldValue { sheets[sheet, default: 0] += 1 }
    }
  }
  // Even a sheet that never stalled counts. Only the kind, never the item.
  private var sheets: [String: Int] = [:]

  private func stalled(_ r: Watchdog.Report) {
    if r.ms < 100 {
      guard short < Self.mostShort else { return }
      short += 1
    } else {
      guard stalls < Self.mostStalls else { return }
      stalls += 1
    }
    var data: [String: JSON] = [
      "ms": .number(r.ms.rounded()), "samples": .number(Double(r.samples)), "stacks": .array(r.stacks.map { s in
        ["count": .number(Double(s.count)), "frames": .array(s.frames.map { .number(Double($0)) })]
      }),
      "frames": .array(r.frames.map(JSON.string)), "lines": .number(Double(lines)),
      "path": .array(Phone.shared.path.map { route in
        switch route {
        case .space: "space"
        case .thread: "thread"
        case .memory: "memory"
        case .system: "system"
        }
      }),
    ]
    if let sheet { data["sheet"] = .string(sheet) }
    // What it was in: a page opening or a scroll, and how far into it.
    if let m = meter {
      data["during"] = .string(m.kind)
      data["intoMs"] = .number(Self.ms(CACurrentMediaTime() - m.begun - r.ms / 1000))
      for (k, v) in m.info { data[k] = v }
    }
    emit("stall", .object(data), binary: Watchdog.appUUID)
  }

  nonisolated func didReceive(_ payloads: [MXMetricPayload]) {
    let kept = payloads.map { $0.jsonRepresentation() }
    Task { @MainActor in Perf.shared.metrics(kept) }
  }

  private func metrics(_ payloads: [MXMetricPayload]) { metrics(payloads.map { $0.jsonRepresentation() }) }

  /// MetricKit's day of metrics: only how smooth and how quick it was.
  private func metrics(_ payloads: [Data]) {
    var sent = UserDefaults.standard.stringArray(forKey: Self.sentKey) ?? []
    for data in payloads {
      guard let tree = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
      let id = "\(tree["timeStampBegin"] ?? "")-\(tree["timeStampEnd"] ?? "")"
      if sent.contains(id) { continue }
      var kept: [String: Any] = [:]
      for key in [
        "timeStampBegin", "timeStampEnd", "animationMetrics", "applicationResponsivenessMetrics", "signpostMetrics",
        "applicationLaunchMetrics", "metaData",
      ] {
        if let v = tree[key] { kept[key] = v }
      }
      guard let json = try? JSONSerialization.data(withJSONObject: kept), let value = JSON.parse(json) else { continue }
      emit("metrics", value)
      sent.append(id)
    }
    UserDefaults.standard.set(Array(sent.suffix(60)), forKey: Self.sentKey)
  }

  func emit(_ kind: String, _ data: JSON, binary: String? = nil) {
    let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? ""
    var payload: [String: JSON] = [
      "client": "iphone", "device": .string(Phone.shared.device), "kind": .string(kind), "build": .string(build),
      "at": .number((Date().timeIntervalSince1970 * 1000).rounded()), "data": data,
    ]
    if let binary { payload["binary"] = .string(binary) }
    Outbox.shared.add(.emit, "client.perf", .object(payload), id: "perf-\(UUID().uuidString)")
  }

  nonisolated private static func ms(_ seconds: Double) -> Double { (seconds * 10_000).rounded() / 10 }
}

/// Waits for the screen's own frames, so work put off to a later frame is in a later frame: a timer
/// of a frame's length ran out while the first was still being made, and its work joined it (on the
/// phone, a page opening in one 160 ms frame that made its lines twice over).
@MainActor
final class Frames: NSObject {
  private var left: Int
  private let done: () -> Void

  private init(_ count: Int, _ done: @escaping () -> Void) {
    (left, self.done) = (count, done)
    super.init()
    // It holds this until it's invalidated.
    CADisplayLink(target: self, selector: #selector(tick)).add(to: .main, forMode: .common)
  }

  /// Returns once `count` frames have begun. Two is the least that's sure to be past the one being
  /// made now.
  static func pass(_ count: Int = 2) async {
    await withCheckedContinuation { done in _ = Frames(count) { done.resume() } }
  }

  /// Calls `make` as the next frame begins, so what it changes is in that one: what waits on `pass` goes
  /// on a turn later, and is in the one after. Called as a page is laid out, that's past the page's own.
  static func next(_ make: @escaping () -> Void) { _ = Frames(1, make) }

  @objc private func tick(_ link: CADisplayLink) {
    left -= 1
    guard left <= 0 else { return }
    link.invalidate()
    done()
  }
}

/// Watches the main thread from a thread of its own: each pass of its run loop is timed (from waking
/// to going to sleep, everything in between, layout and drawing too), and one that runs past 20 ms
/// has its stack sampled every 5 ms, the main thread held still for each sample, until it ends. A
/// pass of `least` ms or more is a report: its samples as frames, each its image, offset and symbol.
nonisolated final class Watchdog: @unchecked Sendable {
  struct Report: Sendable {
    let ms: Double
    let samples: Int
    /// Each distinct stack and how many samples had it, innermost frame first, as indexes into frames.
    let stacks: [(count: Int, frames: [Int])]
    /// "image offset symbol+n", each once.
    let frames: [String]
  }

  /// When the main thread's pass began (mach time), 0 while it sleeps.
  private let begun = Atomic<UInt64>(0)
  /// When its last pass ended.
  private let ended = Atomic<UInt64>(0)
  private let running = Atomic<Bool>(false)
  /// The shortest pass reported, in ms.
  let least = Atomic<Int>(100)
  private let park = DispatchSemaphore(value: 0)
  private var main: thread_act_t = 0
  private var low: UInt64 = 0
  private var high: UInt64 = 0
  private var scale = 1.0
  private static let depth = 256
  private static let most = 200
  /// Samples, written while the main thread is held, so nothing here allocates or locks.
  private let buffer = UnsafeMutablePointer<UInt64>.allocate(capacity: depth * most)
  private let counts = UnsafeMutablePointer<Int>.allocate(capacity: most)
  private var taken = 0
  private var report: (@Sendable (Report) -> Void)?
  /// Pointer authentication's bits off a return address.
  private static let mask: UInt64 = 0x0000_000F_FFFF_FFFF

  /// Starts it; on the main thread.
  func start(_ report: @escaping @Sendable (Report) -> Void) {
    self.report = report
    main = mach_thread_self()
    let me = pthread_self()
    high = UInt64(UInt(bitPattern: pthread_get_stackaddr_np(me)))
    low = high - UInt64(pthread_get_stacksize_np(me))
    var info = mach_timebase_info_data_t()
    mach_timebase_info(&info)
    scale = Double(info.numer) / Double(info.denom) / 1_000_000
    // First on waking or a new pass, last before sleeping: after Core Animation's commit and SwiftUI's.
    let wake = CFRunLoopObserverCreateWithHandler(
      nil, CFRunLoopActivity.afterWaiting.rawValue | CFRunLoopActivity.beforeTimers.rawValue, true, CFIndex.min
    ) { [self] _, _ in begun.store(mach_absolute_time(), ordering: .relaxed) }
    let sleep = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, CFIndex.max) {
      [self] _, _ in
      ended.store(mach_absolute_time(), ordering: .relaxed)
      begun.store(0, ordering: .relaxed)
    }
    CFRunLoopAddObserver(CFRunLoopGetMain(), wake, .commonModes)
    CFRunLoopAddObserver(CFRunLoopGetMain(), sleep, .commonModes)
    let thread = Thread { [self] in run() }
    thread.name = "switchboard.watchdog"
    thread.qualityOfService = .userInteractive
    thread.start()
  }

  /// Watching while the app's in front; parked otherwise.
  func awake(_ on: Bool) {
    let was = running.exchange(on, ordering: .relaxed)
    if on && !was { park.signal() }
  }

  private func run() {
    var episode: UInt64 = 0
    while true {
      if !running.load(ordering: .relaxed) {
        episode = 0
        park.wait()
        continue
      }
      let b = begun.load(ordering: .relaxed)
      let now = mach_absolute_time()
      if episode != 0 && b != episode {
        let end = ended.load(ordering: .relaxed)
        finish(ms(end > episode ? end - episode : now - episode))
        episode = 0
      }
      if b != 0 && now > b && ms(now - b) >= 20 {
        if episode != b {
          episode = b
          taken = 0
        }
        if taken < Self.most { sample() }
        usleep(5_000)
      } else {
        usleep(16_000)
      }
    }
  }

  private func ms(_ ticks: UInt64) -> Double { Double(ticks) * scale }

  /// The main thread's stack now: held still, read by its frame pointers, let go.
  private func sample() {
    #if arch(arm64)
      let row = buffer + taken * Self.depth
      var n = 0
      guard thread_suspend(main) == KERN_SUCCESS else { return }
      var state = arm_thread_state64_t()
      var count = mach_msg_type_number_t(MemoryLayout<arm_thread_state64_t>.size / MemoryLayout<natural_t>.size)
      let got = withUnsafeMutablePointer(to: &state) { p in
        p.withMemoryRebound(to: natural_t.self, capacity: Int(count)) { thread_get_state(main, thread_state_flavor_t(ARM_THREAD_STATE64), $0, &count) }
      }
      if got == KERN_SUCCESS {
        row[n] = state.__pc & Self.mask
        n += 1
        var fp = state.__fp
        while n < Self.depth, fp >= low, fp + 16 <= high, fp & 7 == 0 {
          let frame = UnsafePointer<UInt64>(bitPattern: UInt(fp))!
          let next = frame[0]
          let back = frame[1] & Self.mask
          if back == 0 { break }
          row[n] = back
          n += 1
          if next <= fp { break }
          fp = next
        }
      }
      thread_resume(main)
      counts[taken] = n
      taken += 1
    #endif
  }

  /// A pass that ended: a report if it ran `least` ms or more.
  private func finish(_ ms: Double) {
    defer { taken = 0 }
    guard ms >= Double(least.load(ordering: .relaxed)), taken > 0, let report else { return }
    var index: [UInt64: Int] = [:]
    var frames: [String] = []
    var stacks: [[Int]: Int] = [:]
    for s in 0..<taken {
      let row = buffer + s * Self.depth
      var stack: [Int] = []
      for i in 0..<counts[s] {
        let address = row[i]
        if let at = index[address] {
          stack.append(at)
        } else {
          index[address] = frames.count
          stack.append(frames.count)
          frames.append(Self.describe(address))
        }
      }
      stacks[stack, default: 0] += 1
    }
    let sorted = stacks.sorted { $0.value > $1.value }.prefix(60).map { (count: $0.value, frames: $0.key) }
    report(Report(ms: ms, samples: taken, stacks: sorted, frames: frames))
  }

  /// "image offset symbol+n" for an address: its image's UUID names the dSYM that reads it.
  private static func describe(_ address: UInt64) -> String {
    var info = Dl_info()
    guard dladdr(UnsafeRawPointer(bitPattern: UInt(address)), &info) != 0, let base = info.dli_fbase else {
      return "? \(String(address, radix: 16))"
    }
    let image = info.dli_fname.map { String(cString: $0) } ?? ""
    let name = (image as NSString).lastPathComponent
    let offset = address - UInt64(UInt(bitPattern: base))
    var line = "\(name) \(String(offset, radix: 16))"
    // The app's own symbols are stripped, so its nearest isn't its own: read those with the dSYM.
    if name != appName, let symbol = info.dli_sname, let start = info.dli_saddr {
      line += " \(String(cString: symbol))+\(address - UInt64(UInt(bitPattern: start)))"
    }
    return line
  }

  static let appName = Bundle.main.executableURL?.lastPathComponent ?? "Switchboard"

  /// This app image's UUID (its Mach-O LC_UUID).
  static let appUUID: String = {
    let header = UnsafeRawPointer(#dsohandle).assumingMemoryBound(to: mach_header_64.self)
    var command = UnsafeRawPointer(header).advanced(by: MemoryLayout<mach_header_64>.size)
    for _ in 0..<header.pointee.ncmds {
      let load = command.assumingMemoryBound(to: load_command.self).pointee
      if load.cmd == LC_UUID {
        return UUID(uuid: command.assumingMemoryBound(to: uuid_command.self).pointee.uuid).uuidString
      }
      command = command.advanced(by: Int(load.cmdsize))
    }
    return ""
  }()
}
