import Foundation
import Observation

/// A widget an extension offers, as `/widgets` lists it.
nonisolated struct Offered: Hashable, Codable, Sendable {
  let app: String
  let name: String
  let title: String
  let refresh: [String]
  var key: String { "\(app)/\(name)" }

  /// Whether an event of `type` refreshes it: a type it names, or `*.<name>` any extension's.
  func refreshes(on type: String) -> Bool {
    refresh.contains { $0 == type || ($0.hasPrefix("*.") && type.hasSuffix($0.dropFirst())) }
  }
}

/// The iPhone as a widget host (the desktop's `src/widgets/host.rs`): each placed widget's messages
/// from the core's `/widgets`, held in its engine (apps/view) and drawn from the tree it makes.
@MainActor @Observable
final class WidgetHost {
  private(set) var offered: [String: Offered] = [:]
  /// Moves on every load, so views re-read their surfaces.
  private(set) var version = 0

  @ObservationIgnored private var fetch: (String) async -> Data? = { _ in nil }
  @ObservationIgnored private var send: (String, Data) async throws -> Data = { _, _ in throw Sync.Rejected(reason: "No core") }
  @ObservationIgnored private weak var brain: Brain?
  @ObservationIgnored private var loading: Set<String> = []
  /// The ones something changed in while their answer was on its way: asked for again once it's here.
  @ObservationIgnored private var again: Set<String> = []
  @ObservationIgnored private var due: Set<String> = []
  /// Behind what the core has: something they refresh on was missed while they were out of sight, or an
  /// answer never came. Asked for once they're in sight, with the core in reach.
  @ObservationIgnored private var lapsed: Set<String> = []
  /// Asking what's offered, and whether this run has.
  @ObservationIgnored private var listing: Task<Void, Never>?
  @ObservationIgnored private var listed = false
  /// Where each surface's messages come from: a placement's by its id (the core calls its widget's
  /// tool with that placement's own input), a chat line's by its input.
  @ObservationIgnored private var paths: [String: String] = [:]
  /// The input each placement's surface was last loaded for: a new one is its data again.
  @ObservationIgnored private var inputs: [String: String] = [:]
  /// The widget each placement's surface is of, by its key: what it refreshes on is its widget's.
  @ObservationIgnored private var placed: [String: String] = [:]
  /// The widgets held, by the same keys.
  @ObservationIgnored private var drawn: [String: DrawnWidget] = [:]
  /// What each was loaded for: which widget, and where it's shown when that's known.
  @ObservationIgnored private var wheres: [String: Where] = [:]
  /// `#id`s changed and not sent yet, by widget, and when they go.
  @ObservationIgnored private var changed: [String: [String: JSON]] = [:]
  @ObservationIgnored private var resting: [String: Task<Void, Never>] = [:]
  /// What was changed in each here that the core's next answer may not hold yet.
  @ObservationIgnored private var told: [String: Told] = [:]
  /// Each widget's private calls still to go, in memory only, and the widgets whose are going.
  @ObservationIgnored private var quiet: [String: [Quiet]] = [:]
  @ObservationIgnored private var telling: Set<String> = []

  @ObservationIgnored private var watch: ([String]) -> Void = { _ in }

  /// The core's HTTP, with the phone's token (Sync.get): nil when it isn't there or says no.
  func attach(
    brain: Brain, get: @escaping (String) async -> Data?, post: @escaping (String, Data) async throws -> Data,
    watch: @escaping ([String]) -> Void
  ) {
    self.brain = brain
    self.fetch = get
    self.send = post
    self.watch = watch
    brain.watchers.append { [weak self] e in self?.saw(e) }
  }

  /// The app whose widgets are the views the agent made (the core's brain app): there for as long as
  /// the brain is, offered or not (desktop's widgets/host.ts `MADE`).
  static let made = "brain"

  /// A placement's surface, under its id, asked for by its id so its widget's tool is called with
  /// its own input; a new input is its data again.
  func surface(_ p: Placement) -> DrawnWidget? {
    _ = version
    let id = p.key.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? p.key
    let path = "widgets/\(p.widget)?placement=\(id)"
    let input = p.input?.text ?? ""
    let changed = inputs[p.key] != nil && inputs[p.key] != input
    inputs[p.key] = input
    placed[p.key] = p.widget
    wheres[p.key] = Where(app: p.app, name: p.name, input: p.input, placement: p.id, space: p.space)
    if let widget = drawn[p.key] {
      if changed { Task { await load(p.key) } }
      return widget
    }
    if offered[p.widget] != nil || p.app == Self.made {
      Task { await load(p.key, from: path) }
      if let last = JotLast.read(p.key), let widget = take(last, into: p.key) { return widget }
    }
    return nil
  }

  /// A widget shown in a chat line: a surface of its own (`<app>/<name>#<seq>`, as desktop keys it),
  /// its tool called with the line's input.
  func surface(_ shown: Shown, seq: Int) -> DrawnWidget? {
    _ = version
    let key = "\(shown.key)#\(seq)"
    if let widget = drawn[key] { return widget }
    wheres[key] = Where(app: shown.app, name: shown.name, input: shown.input, message: seq)
    if shown.app == Self.made || offered[shown.key] != nil {
      // A line's own input, none an empty one: never a placement's.
      let text = shown.input.map(\.text) ?? "{}"
      let input = text.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
      Task { await load(key, from: "widgets/\(shown.key)?input=\(input)") }
    }
    return nil
  }

  /// A widget drawn inside another (a layout's Widget part): a surface of its own under
  /// `<app>/<name>@<input>`, its tool called with that input, refreshed on its widget's events as a
  /// placement's is.
  func surface(app: String, name: String, input: JSON) -> DrawnWidget? {
    _ = version
    let widget = "\(app)/\(name)"
    // Its keys in order, so the same input is the same surface every time it's drawn.
    let sorted = JSONEncoder()
    sorted.outputFormatting = .sortedKeys
    let text = (try? sorted.encode(input)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
    let key = "\(widget)@\(text)"
    placed[key] = widget
    if let widget = drawn[key] { return widget }
    wheres[key] = Where(app: app, name: name, input: input)
    if app == Self.made || offered[widget] != nil {
      let encoded = text.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
      Task { await load(key, from: "widgets/\(widget)?input=\(encoded)") }
    }
    return nil
  }

  private func get(_ path: String) async -> JSON? {
    guard let data = await fetch(path) else { return nil }
    return await Self.parsed(data)
  }

  /// What the core sent, read away from the main thread: a camera's frame is a few hundred KB of
  /// base64, several a second.
  @concurrent nonisolated private static func parsed(_ data: Data) async -> JSON? { JSON.parse(data) }

  /// Another core's, or none: nothing is offered till it says.
  func reset() {
    listing?.cancel()
    offered = [:]
    listed = false
  }

  /// What was offered in the last run, until the core says what is now.
  func offer(_ last: [Offered]) {
    if offered.isEmpty { take(last) }
  }

  private func take(_ list: [Offered]) {
    offered = Dictionary(list.map { ($0.key, $0) }, uniquingKeysWith: { a, _ in a })
    // High-rate streams come to clients only for the widgets that refresh on them.
    watch(Array(Set(list.flatMap(\.refresh))).sorted())
  }

  /// The core's in reach: the ones behind are asked for, and what it offers, once a run.
  func connected() {
    for key in lapsed where drawn[key]?.isDrawn != false { Task { await load(key) } }
    if !listed { list() }
  }

  private func seen(_ key: String) { if lapsed.contains(key) { Task { await load(key) } } }

  /// Asks what the core's extensions offer, and again while one of a placed widget's hasn't
  /// connected, less often as it goes on: a Mac asleep keeps its widgets away all night.
  @discardableResult
  func list() -> Task<Void, Never> {
    listing?.cancel()
    let asking = Task { [weak self] in
      var rest = 3.0
      while !Task.isCancelled, let self {
        if let all = await self.get("widgets") {
          self.listed = true
          self.take(
            all.array.map {
              Offered(app: $0["app"].str, name: $0["name"].str, title: $0["title"].str, refresh: $0["refresh"].array.map(\.str))
            })
        }
        guard let brain = self.brain, brain.widgets.contains(where: { !$0.terminal && self.offered[$0.widget] == nil }) else { return }
        try? await Task.sleep(for: .seconds(rest))
        rest = min(rest * 2, 60)
      }
    }
    listing = asking
    return asking
  }

  /// Something was missed, of these types, or of any (none): the widgets that refresh on it are
  /// asked for again, the ones on screen now.
  func missed(_ types: Set<String>?) {
    for (key, widget) in placed where drawn[key] != nil {
      if let types, !types.contains(where: { offered[widget]?.refreshes(on: $0) == true }) { continue }
      if drawn[key]?.isDrawn == true { soon(key) } else { lapsed.insert(key) }
    }
  }

  /// Its messages asked for, from `path` the first time, and taken by its engine.
  func load(_ key: String, from path: String? = nil) async {
    if let path { paths[key] = path }
    guard loading.insert(key).inserted else {
      // A view that has nothing to draw yet asks at each drawing: that one's on its way.
      if path == nil { again.insert(key) }
      return
    }
    defer { loading.remove(key) }
    repeat {
      again.remove(key)
      await answer(key)
    } while again.contains(key)
  }

  /// One answer of the core's, asked for and taken. One that isn't a widget's messages (a view that's gone) is
  /// nothing to draw.
  private func answer(_ key: String) async {
    guard let path = paths[key] else { return }
    let from = Date()
    lapsed.remove(key)
    guard var data = await fetch(path), let raw = await Self.parsed(data) else {
      lapsed.insert(key)
      return
    }
    if Self.isJot(raw) {
      if let since = told[key]?.since(from), !since.isEmpty { data = Told.into(raw, since).data }
      guard take(data, into: key) != nil else { return }
      if Self.isPrivate(raw) { JotLast.forget(key) } else if inputs[key] != nil { JotLast.keep(data, for: key) }
    } else {
      // Still nothing: to say so would have it drawn again, and asked for again, for ever.
      guard drawn.removeValue(forKey: key) != nil else { return }
      JotLast.forget(key)
    }
    version += 1
  }

  /// Which widget one is, as the core is told it.
  private struct Where {
    let app: String
    let name: String
    var input: JSON?
    var placement: String?
    var space: String?
    var message: Int?

    var json: JSON {
      var out: [String: JSON] = ["app": .string(app), "name": .string(name)]
      if let input { out["input"] = input }
      if let placement { out["placement"] = .string(placement) }
      if let space, !space.isEmpty { out["space"] = .string(space) }
      if let message { out["message"] = .number(Double(message)) }
      return .object(out)
    }

    /// Whether it's the widget a key of the core's names (`<app>/<name>`, `?` and its input after).
    func matches(_ key: String) -> Bool {
      let parts = key.split(separator: "?", maxSplits: 1).map(String.init)
      guard parts.first == "\(app)/\(name)" else { return false }
      if app == WidgetHost.made { return true }
      let given = parts.count > 1 ? JSON.parse(parts[1]) ?? .object([:]) : .object([:])
      return given.object == (input ?? .object([:])).object
    }
  }

  /// Jot's messages, known by their catalog: one of Jot's own site's.
  private static func isJot(_ messages: JSON) -> Bool {
    messages.array.contains { message in
      guard let id = message["createSurface"]["catalogId"].string, let url = URL(string: id) else { return false }
      return url.host()?.hasPrefix("jotui.") == true && url.path().hasPrefix("/catalog/")
    }
  }

  /// One that says `meta private`: nothing of it is written down.
  static func isPrivate(_ messages: JSON) -> Bool {
    messages.array.contains { message in
      message["createSurface"]["components"].array.contains { c in
        guard c["component"].str.lowercased() == "meta" else { return false }
        if let said = c["private"].bool { return said }
        return c["private"] != .null || c["options"].array.contains { [$0.str, $0["value"].str, $0["label"].str].contains("private") }
      }
    }
  }

  /// A widget's call to the core: through the Outbox, which keeps it until it's taken; a private one
  /// straight there, once, in the order it was done, and nowhere else.
  private func tell(_ name: String, _ body: JSON, _ call: Jot.Call, of key: String, answered: @escaping (Result<JSON, Sync.Rejected>) -> Void) {
    guard call.isPrivate else { return Outbox.shared.call(name, body, id: call.call, answered: answered) }
    quiet[key, default: []].append(Quiet(path: "widgets/\(name)?id=\(call.call.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? call.call)", body: body.data, answered: answered))
    guard telling.insert(key).inserted else { return }
    Task {
      while let next = quiet[key]?.first {
        quiet[key]?.removeFirst()
        do {
          let got = try await send(next.path, next.body)
          next.answered(.success(await Self.parsed(got) ?? .null))
        } catch let refused as Sync.Rejected {
          next.answered(.failure(refused))
        } catch {
          // Not there: what was done after it goes no further either, or half of what was typed would land.
          let rest = [next] + (quiet.removeValue(forKey: key) ?? [])
          for one in rest { one.answered(.failure(Sync.Rejected(reason: "Can't reach the core"))) }
        }
      }
      quiet[key] = nil
      telling.remove(key)
    }
  }

  private struct Quiet {
    let path: String
    let body: Data
    let answered: (Result<JSON, Sync.Rejected>) -> Void
  }

  /// The most widgets kept off screen; the longest unseen go first, their state in the core.
  private static let most = 40

  /// Loads a widget's messages in its engine, made as it first comes.
  private func take(_ messages: Data, into key: String) -> DrawnWidget? {
    guard let place = wheres[key] else { return nil }
    let widget = drawn[key] ?? {
      var env = Jot.Env(me: UUID().uuidString.lowercased())
      env.agent = place.app == Self.made
      env.look = Jot.Look(dark: true)
      let made = DrawnWidget(key: key, env: env)
      made.perform = { [weak self, weak made] effect in if let made { self?.perform(effect, of: made) } }
      made.sighted = { [weak self] in self?.seen(key) }
      drawn[key] = made
      return made
    }()
    widget.load(messages)
    let idle = drawn.filter { $0.key != key && !$0.value.isDrawn }
    if idle.count > Self.most, let oldest = idle.min(by: { $0.value.seen < $1.value.seen }) { drawn[oldest.key] = nil }
    return widget
  }

  /// What a widget asks of what holds it.
  func perform(_ effect: Jot.Effect, of widget: DrawnWidget) {
    guard let place = wheres[widget.key] else { return }
    switch effect {
    case .act(let call) where place.app != Self.made:
      tell("\(place.app)/\(call.action)", call.args == .null ? .object([:]) : call.args, call, of: widget.key) { [weak self, weak widget] got in
        widget?.settled(call.call, Self.answered(got))
        // What the press changed shows.
        if let widget { Task { await self?.load(widget.key) } }
      }
    case .act(let call):
      tell("\(Self.made)/widget_act", Self.pressed(call, place), call, of: widget.key) { [weak widget] got in
        widget?.settled(call.call, Self.answered(got))
      }
    case .ask(let call):
      tell("\(Self.made)/widget_ask", Self.pressed(call, place), call, of: widget.key) { [weak widget] got in
        // Asked: the agent's word comes later, as an event. A refusal is the end of it.
        if case .failure = Self.answered(got) { widget?.settled(call.call, Self.answered(got)) }
      }
    case .state(let values):
      changed[widget.key, default: [:]].merge(values.object) { _, new in new }
      told[widget.key, default: Told()].tell(values.object, in: nil)
      resting[widget.key]?.cancel()
      resting[widget.key] = Task { [weak self, me = widget.me, key = widget.key] in
        try? await Task.sleep(for: .milliseconds(300))
        guard !Task.isCancelled, let self, let values = self.changed.removeValue(forKey: key) else { return }
        let id = UUID().uuidString
        self.told[key, default: Told()].tell(values, in: id)
        if self.inputs[key] != nil { JotLast.change(key, values) }
        Outbox.shared.call(
          "\(Self.made)/widget_state", ["widget": place.json, "values": .object(values), "by": .string(me)], id: id
        ) { [weak self] _ in self?.told[key]?.taken(id) }
      }
    case .plot(let call, let spec, let dark, let w, let h):
      Task { [weak self, weak widget] in
        let body: JSON = ["spec": spec, "dark": .bool(dark), "w": .number(w), "h": .number(h)]
        do { widget?.settled(call, .success(try await self?.call(Self.made, "widget_plot", body) ?? .null)) } catch {
          widget?.settled(call, .failure(.init(words: error.localizedDescription)))
        }
      }
    case .fault(let block, let node, let line, let nodeLine, let message):
      Task { [weak self, weak widget] in
        let body: JSON = [
          "widget": place.json, "block": .string(block), "node": .string(node), "line": JSON(line.map(Double.init)),
          "nodeLine": .number(Double(nodeLine)), "message": .string(message),
        ]
        if let answer = try? await self?.call(Self.made, "widget_fault", body) { widget?.fixing(node, answer["fixing"].bool == true) }
      }
    default: break
    }
  }

  private static func pressed(_ call: Jot.Call, _ place: Where) -> JSON {
    var body: [String: JSON] = [
      "widget": place.json, "call": .string(call.call), "view": .string(call.view), "action": .string(call.action), "args": call.args,
      "state": call.state,
    ]
    if call.value != .null { body["value"] = call.value }
    if call.item != .null { body["item"] = call.item }
    return .object(body)
  }

  /// A tool's answer: what went wrong in its own words when it says so.
  private static func answered(_ got: Result<JSON, Sync.Rejected>) -> Result<JSON, JotEngine.Failure> {
    switch got {
    case .success(let answer) where answer["isError"].bool == true:
      .failure(.init(words: answer["content"].array.first?["text"].string ?? "Didn't go through"))
    case .success(let answer): .success(answer)
    case .failure(let refused): .failure(.init(words: refused.reason))
    }
  }

  /// An event of a widget: the agent's word, `#id`s changed elsewhere, or its source fixed.
  private func heard(_ e: StoredEvent) {
    switch e.type {
    case "widget.answered":
      for widget in drawn.values { widget.answered(e.payload["call"].str, yes: e.payload["yes"].bool == true, why: e.payload["why"].str) }
    case "widget.state":
      let by = e.payload["by"].str
      // An answer on its way may have been made before it.
      for key in loading where drawn[key]?.me != by && wheres[key]?.matches(e.payload["key"].str) == true { again.insert(key) }
      for (key, widget) in drawn where widget.me != by && wheres[key]?.matches(e.payload["key"].str) == true {
        told[key]?.forget(e.payload["values"].object.keys)
        widget.state(e.payload["values"])
      }
    case "widget.changed":
      let at = e.payload["widget"]
      for key in drawn.keys where wheres[key]?.app == at["app"].str && wheres[key]?.name == at["name"].str { Task { await load(key) } }
    default: break
    }
  }

  /// Calls one of an extension's tools for its widget, a swap or a camera frame (desktop's
  /// widgets/call.ts `callChecked`): its MCP result, or what it said went wrong, thrown.
  func call(_ app: String, _ tool: String, _ args: JSON) async throws -> JSON {
    let answer: JSON
    do {
      answer = await Self.parsed(try await send("widgets/\(app)/\(tool)", args.data)) ?? .null
    } catch {
      throw Sync.Rejected(reason: "Can't reach the core")
    }
    if answer["isError"].bool == true {
      throw Sync.Rejected(reason: answer["content"].array.first?["text"].string ?? "Didn't go through")
    }
    return answer
  }

  /// A widget's data comes again when an event it names lands, at most once per 100 ms.
  private func saw(_ e: StoredEvent) {
    heard(e)
    if e.type.hasPrefix("widget."), !e.payload["app"].str.isEmpty, !Placement.terminal(app: e.payload["app"].str, name: e.payload["name"].str),
      offered["\(e.payload["app"].str)/\(e.payload["name"].str)"] == nil
    {
      list()
    }
    let refreshed = placed.filter { _, widget in offered[widget]?.refreshes(on: e.type) == true }
    for key in refreshed.keys where drawn[key] != nil { soon(key) }
  }

  private func soon(_ key: String) {
    guard due.insert(key).inserted else { return }
    Task {
      try? await Task.sleep(for: .milliseconds(100))
      due.remove(key)
      await load(key)
    }
  }
}

/// The `#id`s changed in a widget here, till an answer of the core's that was asked for after it took
/// them: one made before would put back what they were.
nonisolated struct Told {
  private struct One {
    let value: JSON
    /// The call that tells the core, once it's made.
    let call: String?
    var taken: Date?
  }
  private var all: [String: One] = [:]

  mutating func tell(_ values: [String: JSON], in call: String?) {
    for (id, value) in values { all[id] = One(value: value, call: call) }
  }

  /// The core has what a call told it, or won't.
  mutating func taken(_ call: String, at: Date = Date()) {
    for (id, one) in all where one.call == call { all[id]?.taken = at }
  }

  /// Changed elsewhere since.
  mutating func forget(_ ids: some Sequence<String>) { for id in ids { all[id] = nil } }

  /// What an answer asked for at `from` may not hold; what it must is let go.
  mutating func since(_ from: Date) -> [String: JSON] {
    all = all.filter { $0.value.taken.map { $0 >= from } ?? true }
    return all.mapValues(\.value)
  }

  /// A widget's messages with those in them, as the core would answer them: each named as kept, since one
  /// no component declares is known for the widget's own only by that (apps/view's sent.rs).
  static func into(_ messages: JSON, _ values: [String: JSON]) -> JSON {
    .array(
      messages.array.map { message in
        guard case .object(var surface) = message["createSurface"] else { return message }
        surface["dataModel"] = .object((surface["dataModel"]?.object ?? [:]).merging(values) { _, here in here })
        let kept = surface["kept"]?.array.map(\.str) ?? []
        surface["kept"] = .array((kept + values.keys.sorted().filter { !kept.contains($0) }).map(JSON.string))
        var m = message.object
        m["createSurface"] = .object(surface)
        return .object(m)
      })
  }
}

/// Each placed widget's last messages, for its first drawing at the next launch.
enum JotLast {
  private static let folder = URL.cachesDirectory.appending(path: "jot-widgets", directoryHint: .isDirectory)

  private static func file(_ key: String) -> URL {
    let core = Phone.shared.credential.map { Outbox.key($0.core) } ?? ""
    let name = "\(core) \(key)".utf8.reduce(UInt64(5381)) { ($0 &* 33) &+ UInt64($1) }
    return folder.appending(path: "\(String(name, radix: 16)).json")
  }

  static func read(_ key: String) -> Data? { try? Data(contentsOf: file(key)) }

  /// One after another, so what's kept is the last of them.
  private static let writes = DispatchQueue(label: "jot-last", qos: .utility)

  static func keep(_ messages: Data, for key: String) {
    let (to, folder) = (file(key), folder)
    writes.async {
      try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      try? messages.write(to: to, options: .atomic)
    }
  }

  /// `#id`s changed in it since.
  static func change(_ key: String, _ values: [String: JSON]) {
    let to = file(key)
    writes.async {
      guard let last = try? Data(contentsOf: to), let messages = JSON.parse(last) else { return }
      try? Told.into(messages, values).data.write(to: to, options: .atomic)
    }
  }

  static func forget(_ key: String) {
    let to = file(key)
    writes.async { try? FileManager.default.removeItem(at: to) }
  }
}
