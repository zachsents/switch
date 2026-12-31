import SwiftUI

@main
struct SwitchboardApp: App {
  @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
  @Environment(\.scenePhase) private var phase
  @State private var backgrounded: Date?

  private var root: some View {
    RootView(phone: Phone.shared)
      .preferredColorScheme(.dark)
      .onOpenURL { Phone.shared.open(url: $0) }
  }

  var body: some Scene {
    WindowGroup {
      #if DEBUG
        if let path = UserDefaults.standard.string(forKey: "diffFixture") {
          DiffFixture(path: path)
        } else if UserDefaults.standard.bool(forKey: "controlsFixture") {
          ControlsFixture()
        } else if let folder = UserDefaults.standard.string(forKey: "widgetPictures") {
          WidgetPictures(folder: folder)
        } else if WidgetHands.tree != nil {
          WidgetHands()
        } else {
          root
        }
      #else
        root
      #endif
    }
    .onChange(of: phase) { _, now in
      AskWindow.shared.front.phase = now
      switch now {
      case .active:
        Trail.shared.note("active")
        // T3 Code's mobile wakeups: back within 10 s probes the socket; longer, the page is stale.
        let away = backgrounded.map { Date().timeIntervalSince($0) }
        Net.shared.fronted(away: away)
        Phone.shared.active(long: (away ?? 0) >= 10)
        backgrounded = nil
      case .background:
        Trail.shared.note("background")
        backgrounded = Date()
        Phone.shared.behind()
      case .inactive:
        Trail.shared.note("inactive")
        // Swiped away from here, it's ended with no more said.
        Phone.shared.keep()
      @unknown default:
        break
      }
    }
  }
}

/// Where a page is: a space, or a thread opened from one.
enum Route: Hashable {
  case space(String)
  case thread(String)
  case memory
  case system

  /// The kind of page it is, as the app's reports name it.
  var screen: String {
    switch self {
    case .space(HOME): "home"
    case .space: "space"
    case .thread: "thread"
    case .memory: "memory"
    case .system: "system"
    }
  }
}

/// The app: one brain, its socket, the widget host, and what the phone tells the core.
@MainActor @Observable
final class Phone {
  static let shared = Phone()

  let brain = Brain()
  /// Where the core is and this phone's token there; nil until paired.
  private(set) var credential: Credential?
  private(set) var sync: Sync?
  let pairing = PairFlow()
  let widgets = WidgetHost()
  var path: [Route] = []
  /// The palette's open.
  var finding = false
  /// A pass a notification asked to add.
  var passToAdd: String?
  /// The action item whose sheet is open.
  var asking: String?
  /// The action item whose live view a notification opened, full screen.
  var portal: String?
  /// An action item a notification or link pointed at, scrolled to on its space's board.
  var lit: String?
  /// Whether what's held is the core's latest: not once it's been out of sight, or out of reach, till
  /// the core has said so again. An ask that isn't held may only not be here yet.
  private(set) var current = false
  /// An item asked for before the core said what's open now: opened once it has.
  @ObservationIgnored private var wanted: String?
  @ObservationIgnored private var started = false
  /// A line of each space's chat to bring into view and ring, by seq: what find opened.
  var chatAt: [String: Int] = [:]
  /// The space whose chat the find bar is open on.
  var findingIn: String?

  /// This install's id, for the core's record of it.
  let device: String = {
    let key = "device"
    if let id = UserDefaults.standard.string(forKey: key) { return id }
    let id = UUID().uuidString.lowercased()
    UserDefaults.standard.set(id, forKey: key)
    return id
  }()

  /// Set once this phone has paired: an older build's core address is moved over only before then.
  private static let pairedKey = "paired"

  private init() {
    Net.shared.launched()
    pairing.paired = { [weak self] credential in self?.paired(credential) }
    Outbox.shared.landed = { [weak self] e, seq in self?.landed(e, seq) }
    widgets.attach(
      brain: brain,
      get: { [weak self] path in try? await self?.sync?.get(path) },
      post: { [weak self] path, body in
        guard let sync = self?.sync else { throw Sync.Rejected(reason: "No core") }
        return try await sync.post(path, body)
      }
    ) { [weak self] types in
      self?.sync?.watch(types)
      self?.changed()
    }
    if let credential = Credential.load() {
      connect(credential)
    } else if !UserDefaults.standard.bool(forKey: Self.pairedKey), let legacy = Credential.legacy {
      // An older build's core: the code flow, which the core approves by itself while it migrates.
      pairing.start(legacy)
    }
    // A link to open at launch (`-open switchboard://space/<id>`), as a tapped one would.
    // Once this is made: what opens a page asks for it.
    if let link = UserDefaults.standard.string(forKey: "open"), let url = URL(string: link) { Task { self.open(url: url) } }
  }

  func active(long: Bool) {
    idle(after: nil)
    sync?.wake(long ? .activeLong : .activeProbe)
    guard sync != nil else { return }
    emit("iphone.opened", ["device": .string(device)])
    Push.shared.woke()
    Places.shared.look()
  }

  // MARK: Pairing

  private func paired(_ new: Credential) {
    if let old = credential, old != new { forget(old) }
    new.save()
    UserDefaults.standard.set(true, forKey: Self.pairedKey)
    Trail.shared.note("paired")
    connect(new)
  }

  private func connect(_ credential: Credential) {
    sync?.stop()
    brain.reset()
    widgets.reset()
    current = false
    self.credential = credential
    let sync = Sync(credential: credential, source: "iphone")
    sync.front = { [weak self] in self?.here ?? HOME }
    sync.onSnapshot = { [weak self] seq, state in self?.snapshot(seq, state) }
    sync.onEvents = { [weak self] events in self?.came(events) }
    sync.onMissed = { [weak self] missed in self?.missed(missed) }
    sync.onCurrent = { [weak self] in self?.caughtUp() }
    sync.onLost = { [weak self] in
      self?.current = false
      self?.idle(after: nil)
    }
    sync.onLink = { [brain] link in brain.link = link }
    sync.onUnauthorized = { [weak self] in self?.unpaired() }
    sync.onReplaced = { Blobs.goOn(since: $0) }
    self.sync = sync
    Outbox.shared.use(sync)
    resume(sync)
    if started {
      Push.shared.connected()
    } else {
      started = true
      LiveActivities.shared.start(self)
      Push.shared.start(self)
      Places.shared.start(self)
    }
    emit("iphone.opened", ["device": .string(device)])
  }

  /// Opens on what the last run held, then has the core send what came after.
  private func resume(_ sync: Sync) {
    Task {
      let last = await Last.read(Outbox.key(sync.credential.core))
      guard self.sync === sync else { return }
      if let last {
        brain.hold(last.seq, last.held)
        widgets.offer(last.offered)
        brain.readAhead()
        Net.shared.kept()
        Net.shared.look()
      }
      sync.start(from: last?.seq, stale: last?.stale == true)
    }
  }

  private func came(_ events: [StoredEvent]) {
    brain.apply(events)
    Net.shared.events(events.count)
    // A card taken out of the queue to be reworked, or put back, counts as closed or open does.
    if events.contains(where: { $0.type == "item.closed" || $0.type == "item.revised" }) { tidy() }
    changed()
  }

  /// No notification of an ask that isn't open.
  private func tidy() { Push.shared.tidy(open: Set(brain.actions.keys)) }

  private func snapshot(_ seq: Int, _ state: Snapshot) {
    brain.applySnapshot(seq, state)
    Net.shared.snapshot()
    brain.readAhead()
    widgets.missed(nil)
    changed()
    keep()
  }

  private func missed(_ missed: Missed) {
    brain.catchUp(missed.seq, missed.threads, missed.jobs)
    widgets.missed(missed.types)
    changed()
  }

  /// What's held is the core's latest: what waited for that goes ahead.
  private func caughtUp() {
    // Behind, it's only so until iOS suspends the app.
    current = UIApplication.shared.applicationState != .background
    if current { idle(after: Self.settled) }
    Net.shared.look()
    tidy()
    widgets.connected()
    if case .thread(let id) = path.last { latestItems(id) }
    if let wanted {
      self.wanted = nil
      openItem(wanted, in: nil)
    }
  }

  /// How long after that the page is taken to have all it asked for.
  private static let settled = 5.0
  @ObservationIgnored private var idling: Task<Void, Never>?

  /// The link's own from then on, for the app's reports: not while someone waits for what's on screen.
  private func idle(after seconds: Double?) {
    idling?.cancel()
    Outbox.shared.idle = false
    guard let seconds else { return }
    idling = Task {
      try? await Task.sleep(for: .seconds(seconds))
      guard !Task.isCancelled else { return }
      Outbox.shared.idle = true
      sync?.learn()
    }
  }

  // MARK: What's held, kept for the next run

  @ObservationIgnored private var keeping: Task<Void, Never>?
  @ObservationIgnored private var unkept = false
  /// How often it's kept in front, should iOS end the app there: on leaving, it always is.
  private static let keepEvery = 60.0

  private func changed() {
    unkept = true
    guard keeping == nil else { return }
    keeping = Task { [weak self] in
      try? await Task.sleep(for: .seconds(Self.keepEvery))
      if !Task.isCancelled { self?.keep() }
    }
  }

  /// Out of sight.
  func behind() {
    current = false
    idle(after: 0)
    keep()
  }

  /// What's held now, if it isn't kept yet.
  func keep() {
    keeping?.cancel()
    keeping = nil
    guard unkept, brain.ready, let sync else { return }
    unkept = false
    let last = Last(
      core: Outbox.key(sync.credential.core), seq: brain.seq, stale: sync.stale, held: brain.held, offered: Array(widgets.offered.values))
    // Suspended moments after it's left, unless iOS is told there's something to finish.
    let task = UIApplication.shared.beginBackgroundTask(withName: "Keep")
    Task {
      await last.keep()
      UIApplication.shared.endBackgroundTask(task)
    }
  }

  /// Unpair: the core's told (if it can be reached), and the pair screen shows.
  func unpair() {
    guard let credential else { return }
    forget(credential)
    unpaired()
  }

  /// Revokes a credential at its core, best effort.
  private func forget(_ credential: Credential) {
    var r = credential.request("auth/self")
    r.httpMethod = "DELETE"
    r.timeoutInterval = 5
    r = Blobs.by(r)
    Task { [r] in _ = try? await URLSession.shared.data(for: r) }
  }

  /// The credential is gone (unpaired here, or revoked: the core said 401).
  private func unpaired() {
    Trail.shared.note("unpaired")
    Credential.forget()
    sync?.stop()
    sync = nil
    credential = nil
    Outbox.shared.use(nil)
    brain.reset()
    keeping?.cancel()
    keeping = nil
    unkept = false
    Last.forget()
    path = []
    finding = false
    asking = nil
    pairing.cancel()
  }

  // MARK: Saying things to the brain

  /// Kept in the Outbox at once, its files still to go up, and shown from there until the core has
  /// it; one the brain says no to stays, marked "Not sent". It says which words were dictated, and
  /// what it replies to.
  func post(_ space: String, _ words: Words, _ files: [Outbox.File] = [], _ replies: [Reply] = []) {
    var payload = words.payload
    payload["origin"] = .object(["machine": .string(device)])
    payload["space"] = .string(space)
    if !replies.isEmpty { payload["replyTo"] = .array(replies.map(\.json)) }
    Trail.shared.note("sent message.post")
    Outbox.shared.add(.command, "message.post", .object(payload), files: files.isEmpty ? nil : files, view: ["space": .string(space)])
  }

  /// A message the brain said no to, back in its space's box.
  func retake(_ id: String, space: String) {
    Outbox.shared.retake(id, into: "space:\(space)")
  }

  /// The core took a message: its bubble stays until its line is in.
  private func landed(_ e: Outbox.Entry, _ seq: Int) {
    if let at = e.time { Net.shared.sent(Date().timeIntervalSince1970 * 1000 - at, files: e.files?.count ?? 0) }
    guard brain.seq < seq, !brain.arrived.contains(e.id), var p = Pending(e) else { return }
    p.landed = seq
    brain.pending[e.id] = p
  }

  /// Kept until the core has it, even if iOS ends the app first (Outbox).
  @discardableResult
  func command(_ type: String, _ payload: JSON) async throws -> Int {
    Trail.shared.note("sent \(type)")
    return try await Outbox.shared.send(type, payload)
  }

  /// An answer given from a notification: kept until the core has it, even if iOS ends the app.
  func answer(_ type: String, _ payload: JSON, id: String) {
    Trail.shared.note("answered \(type)")
    Outbox.shared.add(.command, type, payload, id: id)
  }

  func steer(_ thread: String, _ words: Words) async throws {
    try await command("thread.steer", .object(words.payload.merging(["thread": .string(thread)]) { _, given in given }))
  }

  /// A space's chat on screen is read to its latest reply: the mark clears here and everywhere.
  func read(_ space: String) {
    guard let at = brain.unreadAt(space) else { return }
    brain.readTo(space, at)
    Task { try? await command("space.read", ["space": .string(space), "seq": .number(Double(at))]) }
  }

  /// What was said and kept that holds the words, across every space, best first.
  func find(_ query: String) async -> [Found] {
    guard let sync, let page = try? await sync.page("find", ["query": .string(query)]) else { return [] }
    return page.array.map(Found.init)
  }

  /// The seqs of a space's chat lines that hold the words, oldest first.
  func find(_ query: String, in space: String) async -> [Int] {
    guard let sync, let page = try? await sync.page("find", ["query": .string(query), "space": .string(space)]) else { return [] }
    return page.array.compactMap { $0.number.map { Int($0) } }
  }

  /// Opens a space at a line of its chat, brought into view.
  func open(_ space: String, at seq: Int) {
    chatAt[space] = seq
    open(.space(space))
  }

  /// Stops a thread's running turn.
  func stop(_ thread: String) async throws {
    try await command("thread.stop", ["thread": .string(thread)])
  }

  /// Runs a turn that didn't finish again.
  func retry(_ thread: String) async throws {
    try await command("thread.retry", ["thread": .string(thread)])
  }

  /// The user's last message, changed: the brain runs it again, or sends it new once what it
  /// started reached outside.
  func edit(_ seq: Int, _ text: String) async throws {
    try await command("message.edit", ["seq": .number(Double(seq)), "text": .string(text)])
  }

  /// Unsends the user's own message at once; back as it was if the brain refuses (past its ten minutes).
  /// A task's feed of updates on or off: so at once, back as it was should the brain say no.
  func setUpdates(_ thread: String, _ on: Bool) {
    brain.setUpdates(thread, on)
    Task {
      do {
        try await command("thread.updates.set", ["thread": .string(thread), "on": .bool(on)])
      } catch {
        brain.setUpdates(thread, !on)
      }
    }
  }

  func unsend(_ seq: Int) {
    brain.unsent(seq, true)
    Task {
      do {
        try await command("message.unsend", ["seq": .number(Double(seq))])
      } catch {
        brain.unsent(seq, false)
      }
    }
  }

  /// The user's tapback on a line, as iMessage's: the one they have again takes it off, another
  /// replaces it. Shows at once; put back if the brain says no.
  func react(_ seq: Int, _ reaction: Reaction, was: Reaction?, file: Int? = nil) {
    let chosen = reaction == was ? nil : reaction
    show(seq, file, chosen)
    var payload: [String: JSON] = ["seq": .number(Double(seq)), "reaction": chosen.map { JSON.string($0.rawValue) } ?? .null]
    if let file { payload["file"] = .number(Double(file)) }
    Task {
      do {
        try await command("message.react", .object(payload))
      } catch {
        show(seq, file, was)
      }
    }
  }

  /// The user's tapback on words of line `seq` (a paragraph), as desktop's on words it selects:
  /// the one they have there again takes it off. Shows at once; put back if the brain says no.
  func react(_ seq: Int, _ reaction: Reaction, was: Reaction?, words: String) {
    let chosen = reaction == was ? nil : reaction
    let quote: JSON = .object(["text": .string(words)])
    brain.react(seq, agent: false, words: quote, chosen)
    let payload: [String: JSON] = ["seq": .number(Double(seq)), "reaction": chosen.map { JSON.string($0.rawValue) } ?? .null, "quote": quote]
    Task {
      do {
        try await command("message.react", .object(payload))
      } catch {
        brain.react(seq, agent: false, words: quote, was)
      }
    }
  }

  /// The user's tapback on line `seq`, or on its file `file`, shown at once.
  private func show(_ seq: Int, _ file: Int?, _ r: Reaction?) {
    if let file { brain.react(seq, agent: false, file: file, r) } else { brain.react(seq, agent: false, r) }
  }

  /// The spaces line `seq` can be taken out of, each with its name: none when it shows in one.
  func removable(_ line: Line) -> [(id: String, name: String)] {
    let spaces = line.spaces
    guard spaces.count > 1 else { return [] }
    return spaces.compactMap { id in brain.spaces[id].map { (id: id, name: $0.name) } }
  }

  /// Takes line `seq` out of `space` at once, leaving it in the others; put back if the brain says
  /// no. Shaking undoes it, as anywhere on iPhone.
  func remove(_ seq: Int, from space: String, undo: UndoManager?) {
    brain.removed(seq, from: space)
    undo?.registerUndo(withTarget: self) { phone in MainActor.assumeIsolated { phone.restore(seq, to: space, undo: undo) } }
    undo?.setActionName("Remove")
    Task {
      do {
        try await command("message.remove", ["seq": .number(Double(seq)), "space": .string(space)])
      } catch {
        brain.restored(seq, to: space)
      }
    }
  }

  /// A removal undone: the line is in that space again (and Redo takes it out once more).
  func restore(_ seq: Int, to space: String, undo: UndoManager?) {
    brain.restored(seq, to: space)
    undo?.registerUndo(withTarget: self) { phone in MainActor.assumeIsolated { phone.remove(seq, from: space, undo: undo) } }
    undo?.setActionName("Remove")
    Task {
      do {
        try await command("message.restore", ["seq": .number(Double(seq)), "space": .string(space)])
      } catch {
        brain.removed(seq, from: space)
      }
    }
  }

  /// Best effort: a dropped one isn't worth a word on screen.
  func emit(_ event: String, _ payload: JSON) {
    Task { try? await sync?.emit(event, payload) }
  }

  // MARK: Older history, a page at a time

  @ObservationIgnored private var paging: Set<String> = []

  private func pageOnce(_ key: String, _ name: String, _ args: JSON, _ done: @escaping (JSON) -> Void) {
    guard let sync, paging.insert(key).inserted else { return }
    Task {
      defer { paging.remove(key) }
      if let page = try? await sync.page(name, args) {
        done(page)
        Net.shared.look()
      }
    }
  }

  /// A page of the brain's view by name: the memories, the system page.
  func page(_ name: String) async throws -> JSON {
    guard let sync else { throw Sync.Rejected(reason: "No core") }
    return try await sync.page(name, [:])
  }

  /// Forgets a memory, putting back what it replaced: the memory page's Forget, a line's Undo.
  func forget(_ id: String, restore: [String] = []) async throws {
    try await command("memory.forget", ["id": .string(id), "restore": .array(restore.map(JSON.string))])
  }

  /// Pages in a space's older chat.
  func olderChat(_ space: String) {
    // A chat not held (an archived space's) pages in from the latest.
    let chat = brain.chats[space] ?? Chat(more: true)
    guard chat.more else { return }
    let before = chat.lines.first?.seq ?? Int.max
    pageOnce("chat:\(space):\(before)", "chat", ["space": .string(space), "before": .number(Double(before))]) { [brain] in
      brain.addChatPage(space, $0, before: before)
    }
  }

  /// The lines of a chat a page brings (the core's `CHAT_PAGE`): a snapshot has fewer of the ones
  /// that weren't on screen.
  private static let chatPage = 50

  /// A chat comes on screen: the rest of its latest page, before it's scrolled up to.
  func fillChat(_ space: String) {
    guard let chat = brain.chats[space], chat.lines.count < Self.chatPage else { return }
    olderChat(space)
  }

  /// The latest of a thread's transcript, unless it's held as it stands. A thread not held (it ended
  /// before the phone's snapshot) comes with it.
  func latestItems(_ thread: String) {
    guard brain.threads[thread]?.loaded != true else { return }
    items(thread, before: .max)
  }

  /// Pages in a thread's transcript as the user scrolls up.
  func olderItems(_ thread: String) {
    guard let t = brain.threads[thread], t.loaded else { return latestItems(thread) }
    if t.more { items(thread, before: t.items.first?.seq ?? .max) }
  }

  private func items(_ thread: String, before: Int) {
    pageOnce("thread:\(thread):\(before)", "transcript", ["thread": .string(thread), "before": .number(Double(before))]) { [brain] in
      brain.addThreadPage(thread, $0, before: before)
    }
  }

  /// Steps of a thread whole: the core sends them cut to what their lines say.
  func wholeItems(_ thread: String, _ items: [Item]) {
    let cut = items.filter(\.cut).map(\.seq)
    guard !cut.isEmpty else { return }
    pageOnce("entries:\(cut)", "entries", ["thread": .string(thread), "seqs": .array(cut.map { .number(Double($0)) })]) { [brain] in
      brain.addEntries(thread, $0)
    }
  }

  // MARK: Going places

  /// How much of the page of each space and thread is drawn, some of it and all that's in view, once it's made.
  @ObservationIgnored private var pages: [String: () -> (some: Bool, all: Bool)] = [:]

  /// The page of a space, or a thread, comes up: on its lines, which say how many of them there are, or on what's drawn whole.
  func made(_ page: String, _ shown: @escaping () -> (some: Bool, all: Bool) = { (true, true) }) {
    pages[page] = shown
    Net.shared.look()
  }

  /// Whether the page in front has something on it: the chat of its space, its thread's transcript. Drawn, not only
  /// held: a page that slid in blank was counted as there.
  var showing: Bool { shown.some }

  /// Whether that's all of it, as the core has it now: a transcript is paged in as it's opened.
  var whole: Bool {
    guard current, shown.all else { return false }
    guard case .thread(let id) = path.last else { return true }
    return brain.threads[id]?.loaded == true
  }

  private var shown: (some: Bool, all: Bool) {
    guard brain.ready else { return (false, false) }
    let (page, bare): (String, Bool)
    switch path.last {
    case .memory, .system: return (true, true)
    case .thread(let id):
      guard let t = brain.threads[id], t.loaded || !t.items.isEmpty else { return (false, false) }
      (page, bare) = (id, t.items.isEmpty)
    case nil, .space:
      guard let chat = brain.chats[here] else { return (false, false) }
      (page, bare) = (here, chat.lines.isEmpty)
    }
    // Where nothing's been said there's no line to come.
    return bare ? (true, true) : pages[page]?() ?? (false, false)
  }

  /// The space the page in front is in.
  var here: String {
    for r in path.reversed() {
      switch r {
      case .space(let id): return id
      case .thread(let id): return brain.threads[id].map(brain.spaceOf) ?? HOME
      case .memory, .system: continue
      }
    }
    return HOME
  }

  /// What's on screen, for the crash reports' trail: the page and its space.
  var screen: String {
    guard credential != nil else { return "pair" }
    let name = { (id: String) in self.brain.spaces[id]?.name ?? id }
    switch path.last {
    case .thread(let id): return "thread \(brain.threadHead(id)?.title ?? id) in \(name(here))"
    default: return "space \(name(here))"
    }
  }

  func open(_ route: Route) {
    Album.close()
    switch route {
    case .space(let to): Perf.shared.opening(to == HOME ? "home" : "space", id: to)
    case .thread(let to): Perf.shared.opening("thread", id: to)
    case .memory: Perf.shared.opening("memory", id: "memory")
    case .system: Perf.shared.opening("system", id: "system")
    }
    if case .space(let to) = route {
      if to != here { switched("space", from: here, to: to) }
      Push.shared.seen(to)
    }
    if case .space(HOME) = route {
      path = []
    } else if let at = path.lastIndex(of: route) {
      path = Array(path[...at])
    } else {
      path.append(route)
    }
    Net.shared.opening(route.screen)
  }

  /// An action item's space, scrolled to the item; one not held, once the core has said what's open.
  func openItem(_ item: String, in space: String?) {
    guard let to = (brain.actions[item] ?? brain.revising[item])?.space ?? space else {
      if !current { wanted = item }
      return
    }
    lit = item
    open(.space(to))
  }

  /// A space, scrolled to a chat line if given.
  func openSpace(_ space: String, at seq: Int?) {
    if let seq { open(space, at: seq) } else { open(.space(space)) }
  }

  /// `switchboard://space/<id>[?seq=<n>]`, `switchboard://thread/<id>`, `switchboard://item/<id>` (its sheet),
  /// `switchboard://pass/<serial>`, `switchboard://pair?core=<url>&offer=<offer>`, and the old app's
  /// `open/ws/<slug>`, `workspace/<slug>`, `work/<id>` and `ask/<id>`. What can't be found opens Home.
  func open(url: URL) {
    var parts = ([url.host() ?? ""] + url.pathComponents.dropFirst()).filter { !$0.isEmpty }
    if parts.first == "open" { parts.removeFirst() }
    let kind = parts.first ?? ""
    let id = parts.dropFirst().joined(separator: "/").removingPercentEncoding ?? ""
    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    let value = { (name: String) in query.first { $0.name == name }?.value }
    switch kind {
    case "pair":
      guard let core = value("core").flatMap(Credential.coreURL), let offer = value("offer"), !offer.isEmpty else { return }
      // Already paired there: a second credential would be one too many.
      guard credential?.core != core else { return }
      pairing.redeem(core, offer: offer)
    case "space": openSpace(id.isEmpty ? HOME : id, at: value("seq").flatMap { Int($0) })
    case "ws", "workspace": open(.space(spaceNamed(id)))
    case "thread": open(.thread(id))
    case "work": openThread(id, or: HOME)
    case "item":
      openItem(id, in: nil)
      asking = id
    case "ask": open(.space((brain.actions[id] ?? brain.revising[id])?.space ?? HOME))
    // A link the agent wrote to a bare id: whichever record has it.
    case "id":
      if brain.actions[id] != nil || brain.revising[id] != nil {
        openItem(id, in: nil)
        asking = id
      } else {
        openThread(id, or: spaceNamed(id))
      }
    case "pass": passToAdd = id
    default: open(.space(HOME))
    }
  }

  /// The thread a link's id names, or `space` when none is. One that ended a while ago isn't held:
  /// the core's asked for it, and it opens unless the user has gone elsewhere by then.
  private func openThread(_ id: String, or space: String) {
    let names = [id, "sb:\(id)", "space:\(id)"]
    if let held = names.first(where: { brain.threads[$0] != nil }) { return open(.thread(held)) }
    guard space == HOME, let sync else { return open(.space(space)) }
    let from = path
    Task {
      for name in names {
        guard let page = try? await sync.page("transcript", ["thread": .string(name)]), !page["row"].isNull else { continue }
        brain.addThreadPage(name, page, before: .max)
        if path == from { open(.thread(name)) }
        return
      }
      if path == from { open(.space(HOME)) }
    }
  }

  /// A space by id, or an old workspace's slug: its id, or its name made a slug.
  private func spaceNamed(_ given: String) -> String {
    let want = given.hasPrefix("ws:") ? String(given.dropFirst(3)) : given
    if want.isEmpty || want == HOME { return HOME }
    let slug = { (s: String) in
      s.lowercased().replacingOccurrences(of: "[^a-z0-9]+", with: "-", options: .regularExpression)
        .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    }
    return brain.spaces[want]?.id
      ?? brain.spaces.values.first { $0.id.lowercased() == want.lowercased() || slug($0.name) == slug(want) }?.id
      ?? HOME
  }

  /// A space's link, as Copy Link gives it.
  static func link(_ space: String) -> String {
    "switchboard://space/\(space.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? space)"
  }

  // MARK: UI analytics: what the user did, felt like touch

  private static let backedOutMs = 2000.0

  func viewed(_ surface: String, _ item: String) {
    emit("ui.viewed", ["surface": .string(surface), "item": .string(item)])
  }

  func switched(_ surface: String, from: String, to: String) {
    emit("ui.switched", ["surface": .string(surface), "from": .string(from), "to": .string(to)])
  }

  /// Leaving something opened at `opened`: backed out if quick, else a dwell.
  func left(_ surface: String, _ item: String, opened: Date) {
    let ms = max(0, Date().timeIntervalSince(opened) * 1000)
    emit(ms < Self.backedOutMs ? "ui.backed_out" : "ui.dwelled", ["surface": .string(surface), "item": .string(item), "ms": .number(ms.rounded())])
  }
}
