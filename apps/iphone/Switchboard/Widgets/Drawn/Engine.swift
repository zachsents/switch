import Foundation
import SwitchViewC

/// One widget in the shared engine (apps/view's `Ui`, over C): made, used and freed on the main
/// thread. Everything goes in and comes back as JSON.
@MainActor final class JotEngine {
  nonisolated(unsafe) private let ui: UnsafeMutableRawPointer

  init(_ env: Jot.Env) {
    ui = Self.bytes(Self.json(env)) { switch_view_new($0, $1) }
  }

  deinit {
    // The last one to let go of it may be on another thread.
    nonisolated(unsafe) let ui = ui
    if Thread.isMainThread { switch_view_free(ui) } else { DispatchQueue.main.async { switch_view_free(ui) } }
  }

  var env: Jot.Env? {
    didSet {
      guard let env, env != oldValue else { return }
      Self.bytes(Self.json(env)) { switch_view_env(ui, $0, $1) }
    }
  }

  // MARK: In

  func load(_ messages: Data) -> [Jot.Effect] { Self.bytes(messages) { effects(switch_view_load(ui, $0, $1)) } }

  func state(_ values: JSON) -> [Jot.Effect] { Self.bytes(values.data) { effects(switch_view_state(ui, $0, $1)) } }

  func event(_ view: String, _ event: Jot.Event) -> [Jot.Effect] {
    Self.bytes(Data(view.utf8)) { v, vn in
      Self.bytes(event.json.data) { e, en in effects(switch_view_event(ui, v, vn, e, en)) }
    }
  }

  /// How a call went: its answer, or what went wrong in words.
  func settled(_ call: String, _ got: Result<JSON, Failure>) -> [Jot.Effect] {
    let (ok, data): (Bool, Data) =
      switch got {
      case .success(let answer): (true, answer.data)
      case .failure(let wrong): (false, JSON.string(wrong.words).data)
      }
    return Self.bytes(Data(call.utf8)) { c, cn in
      Self.bytes(data) { g, gn in effects(switch_view_settled(ui, c, cn, ok, g, gn)) }
    }
  }

  struct Failure: Error {
    let words: String
  }

  func answered(_ call: String, yes: Bool, why: String) -> [Jot.Effect] {
    Self.bytes(Data(call.utf8)) { c, cn in Self.bytes(Data(why.utf8)) { w, wn in effects(switch_view_answered(ui, c, cn, yes, w, wn)) } }
  }

  func fixing(_ node: String, _ on: Bool) { Self.bytes(Data(node.utf8)) { switch_view_fixing(ui, $0, $1, on) } }

  func tick(_ now: Double) -> [Jot.Effect] { effects(switch_view_tick(ui, now)) }

  // MARK: Out

  var rev: UInt64 { switch_view_rev(ui) }

  func view() throws -> Jot.View { try JSONDecoder().decode(Jot.View.self, from: Self.take(switch_view_view(ui))) }

  var empty: Bool { switch_view_empty(ui) }

  var meta: Jot.Meta { (try? JSONDecoder().decode(Jot.Meta.self, from: Self.take(switch_view_meta(ui)))) ?? Jot.Meta() }

  /// When it next wants a tick (ms since 1970).
  var wake: Double? {
    let at = switch_view_wake(ui)
    return at.isFinite && at > 0 ? at : nil
  }

  func canvas(_ view: String, _ frame: Jot.Frame) -> Jot.Drawing? {
    let data = Self.bytes(Data(view.utf8)) { v, vn in
      Self.bytes(Self.json(frame)) { f, fn in Self.take(switch_view_canvas(ui, v, vn, f, fn)) }
    }
    return try? JSONDecoder().decode(Jot.Drawing.self, from: data)
  }

  func shader(_ view: String, _ frame: Jot.Frame) -> [Float] {
    let data = Self.bytes(Data(view.utf8)) { v, vn in
      Self.bytes(Self.json(frame)) { f, fn in Self.take(switch_view_shader(ui, v, vn, f, fn)) }
    }
    return (try? JSONDecoder().decode([Float].self, from: data)) ?? []
  }

  /// One tree of every part, its popups, modals and toasts `opened` or not.
  static func sample(opened: Bool) throws -> Jot.View {
    try JSONDecoder().decode(Jot.View.self, from: take(switch_view_sample(opened)))
  }

  static func sampleData(opened: Bool) -> Data { take(switch_view_sample(opened)) }

  // MARK: Bytes

  private static func json(_ value: some Encodable) -> Data { (try? JSONEncoder().encode(value)) ?? Data("{}".utf8) }

  private static func bytes<T>(_ data: Data, _ body: (UnsafePointer<UInt8>?, Int) -> T) -> T {
    data.withUnsafeBytes { body($0.bindMemory(to: UInt8.self).baseAddress, $0.count) }
  }

  /// What came back, copied, its own bytes given back.
  private static func take(_ text: SwitchViewText) -> Data {
    defer { switch_view_free_text(text) }
    guard let from = text.ptr, text.len > 0 else { return Data() }
    return Data(bytes: from, count: text.len)
  }

  /// Read one by one: an effect a newer engine adds is only one not done.
  private func effects(_ text: SwitchViewText) -> [Jot.Effect] {
    let data = Self.take(text)
    if let all = try? JSONDecoder().decode([Jot.Effect].self, from: data) { return all }
    return (JSON.parse(data)?.array ?? []).compactMap { try? JSONDecoder().decode(Jot.Effect.self, from: $0.data) }
  }
}
