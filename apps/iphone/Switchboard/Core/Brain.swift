import Foundation
import Observation

nonisolated let HOME = "home"

nonisolated struct Space: Identifiable, Hashable, Codable {
  let id: String
  var name: String
  var parent: String?
  var about: String
  var ephemeral: Bool
  var archived: Bool
  var ink: Ink?
  /// Where it was made, for stable order and station numbers.
  var made: Int
  /// Its cover's blob (at /blobs/<hash>), or none.
  var cover: String? = nil

  struct Ink: Hashable, Codable {
    let day: String
    let night: String
  }
}

/// One transcript entry of a thread, in log order.
nonisolated struct Item: Identifiable, Hashable, Codable {
  enum Kind: String, Codable { case user, text, tool, result, steer, wake }
  let seq: Int
  let turn: String
  let kind: Kind
  let text: String
  var name: String = ""
  var input: JSON = .null
  var error = false
  /// A tool call's id, and the id of the call a result answers.
  var call = ""
  /// The core cut it to what its line says: whole, it's asked for (`entries`).
  var cut = false
  var id: Int { seq }
}

nonisolated struct ThreadRow: Identifiable, Hashable, Codable {
  let id: String
  let parent: String?
  var title: String
  /// idle, running, done, interrupted, failed or limited.
  var status: String
  var turn: String?
  /// The seq it was opened at: its tag says its space.
  var opened: Int
  /// Its own tag; without one it works where its parent does.
  var home: String?
  /// When the running turn started, or the last ended, in ms.
  var since: Double
  var result: String
  /// Where a task's work stands, as it says ("building"); empty when it hasn't said.
  var stage = ""
  /// The effort a task runs at, as its delegator chose; empty for one that named none.
  var effort = ""
  /// Its work is held on something else, by its own word: a job of its own doesn't count as running.
  var blocked = false
  /// It keeps a feed of updates on its page.
  var updates = false
  /// Its latest turn has none of the user's words in it (no steer of theirs joined it).
  var woken = false
  /// And the senses woke it: nothing shows it running.
  var sensed = false
  /// What the user might say next (Claude Code's prompt suggestion), while its last turn stands done.
  var suggestion = ""
  /// Text streaming into the running turn, until its block lands.
  var streaming = ""
  var items: [Item] = []
  /// Its transcript was paged in (it's been opened); else only the running turn's latest is held.
  var loaded = false
  /// It was, then something was missed: what's held is drawn until it's paged in again.
  var stale = false
  /// The last entry held with none missed before it, while it's stale.
  var through = 0
  var more = true
  /// Its feed's updates, newest first, once it's been opened.
  var posts: [Post] = []
}

extension ThreadRow {
  /// As the core has it: a snapshot's row, a page's, or a turn's as it starts.
  nonisolated init?(_ j: JSON) {
    guard let id = j["id"].string else { return nil }
    self.init(
      id: id, parent: j["parent"].string, title: j["title"].str, status: j["status"].string ?? "idle",
      turn: j["turn"].string, opened: Int(j["opened"].number ?? 0), home: j["home"].string,
      since: j["since"].number ?? 0, result: j["result"].str, stage: j["stage"].str, effort: j["effort"].str,
      blocked: !j["blocked"].str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      updates: j["updates"].bool == true, woken: j["woken"].bool == true, sensed: j["sensed"].bool == true,
      suggestion: j["suggestion"].str, items: j["items"].array.compactMap(Brain.item))
  }

  /// This row with the transcript that was held of it, if it had been opened: something may have
  /// been missed in between.
  nonisolated func holding(_ was: ThreadRow) -> ThreadRow {
    guard was.loaded || was.stale else { return self }
    var (row, was) = (self, was)
    was.lapse()
    let last = was.items.last?.seq ?? 0
    row.items = was.items + items.filter { $0.seq > last }
    (row.posts, row.stale, row.through, row.more) = (was.posts, true, was.through, was.more)
    return row
  }

  /// Something may be missed from here on: what's held of its transcript is to be paged in again.
  nonisolated mutating func lapse() {
    if loaded { through = items.last?.seq ?? 0 }
    (loaded, stale) = (false, true)
  }
}

/// A thread's standing, without its transcript: what a chat or a row shows of it.
nonisolated struct ThreadHead: Equatable {
  let title: String
  let status: String
  let turn: String?
  let home: String?
  let since: Double
  let result: String
  let stage: String
  let updates: Bool
  let woken: Bool
  let sensed: Bool
  let suggestion: String
}

extension ThreadRow {
  nonisolated var head: ThreadHead {
    ThreadHead(
      title: title, status: status, turn: turn, home: home, since: since, result: result, stage: stage, updates: updates, woken: woken,
      sensed: sensed, suggestion: suggestion)
  }
}

/// An update on a task's feed: a line of what it did, with what shows it.
nonisolated struct Post: Identifiable, Hashable, Codable {
  let seq: Int
  let time: Double
  let text: String
  let attachments: [Attachment]
  /// Its files one at a time with a track to scrub.
  let slider: Bool
  let widget: Shown?
  var id: Int { seq }

  init(_ j: JSON, seq: Int, time: Double) {
    self.seq = seq
    self.time = time
    text = j["text"].str
    attachments = j["attachments"].array.compactMap { Attachment($0) }
    slider = j["gallery"].str == "slider"
    widget = Shown(j["widget"])
  }

  /// A page's feed, with updates that came live after it, newest first.
  static func kept(_ page: JSON, _ held: [Post]) -> [Post] {
    let posts = page.array.map { Post($0, seq: Int($0["seq"].number ?? 0), time: $0["time"].number ?? 0) }
    let newest = posts.first?.seq ?? 0
    return held.filter { $0.seq > newest } + posts
  }
}

nonisolated struct Backlink: Hashable, Identifiable, Codable {
  let id: Int
  let space: String
  let parent: Bool
  var stale = false
  var passage: String?
  var start: Int?

  init(id: Int, space: String, parent: Bool, ref: JSON) {
    self.id = id
    self.space = space
    self.parent = parent
    stale = ref["stale"].bool == true
    passage = ref["kind"].str == "quote" ? ref["text"].string : ref["passage"].string
    start = ref["start"].number.map { Int($0) }
  }
}

/// A line in a space's chat: where it was said, and the other spaces it mentions.
nonisolated struct Line: Identifiable, Hashable, Codable {
  let seq: Int
  let time: Double
  /// On the agent's side: Switch's, or a peer's when `from` names it.
  let agent: Bool
  var text: String
  var home: String
  var mentions: [String]
  /// The spaces the user took it out of: its own among them, it shows only where it's mentioned.
  var removed: [String] = []
  /// A peer's name, as it gave it: an outside agent posting into the space.
  var from: String? = nil
  /// A quiet line: an app's outcome (its words in `text`), or where an exchange went.
  var quiet: Quiet? = nil
  /// The turn a reply came from.
  var turn: String? = nil
  var attachments: [Attachment] = []
  /// Its files' gallery one at a time with a track to scrub, not a strip.
  var slider = false
  /// A reply's long version, opened on demand.
  var detail: String? = nil
  /// Edited since it posted: the user's last message, or a reply of the agent's.
  var edited = false
  /// Its words before each edit, oldest first (the edits' own records keep them).
  var was: [String] = []
  /// Unsent by whoever said it: a line saying so, its words a tap away.
  var unsent = false
  /// Each side's tapback.
  var reactions = Reactions()
  /// A widget shown in the chat in place of words: its text is then the widget's title.
  var widget: Shown? = nil
  /// What it replies to, in order: words of a message, an ask.
  var replyTo: [Reply] = []
  var revision: Int? = nil
  var backlinks: [Backlink] = []
  /// Each side's tapbacks on words of it.
  var parts: [PartReaction] = []
  /// Each side's tapbacks on its files, by each one's place among them.
  var files: [Int: Reactions] = [:]
  /// The display name of the model that wrote it.
  var model: String? = nil
  var id: Int { seq }
  /// The spaces it shows in: where it was said and those it's mentioned in, but those it was taken out of.
  var spaces: [String] {
    var out: [String] = []
    for s in [home] + mentions where !removed.contains(s) && !out.contains(s) { out.append(s) }
    return out
  }
  /// Its general words: none when they only repeat its replies under what it replies to (the
  /// pre-read once stored those as its words too).
  var general: String {
    let replies = replyTo.map { $0.said.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    return !replies.isEmpty && text.trimmingCharacters(in: .whitespacesAndNewlines) == replies.joined(separator: "\n\n") ? "" : text
  }
}

/// What a message replies to (packages/brain/src/messages.ts): words of message `seq` as they
/// stand in its text (`start`, `end`: UTF-16 offsets into it, when known), a message whole (its
/// seq and an excerpt, never all of it), or an ask, with its title when known; each with the
/// user's words to it (`reply`), when it has its own.
nonisolated struct PostAnchor: Hashable, Codable {
  var at: Int?
  var revision: Int?
  var sourceSpace: String?
  var parent = false

  init(_ j: JSON = .object([:])) {
    at = j["at"].number.flatMap { Int(exactly: $0) }
    revision = j["revision"].number.flatMap { Int(exactly: $0) }
    sourceSpace = j["sourceSpace"].string
    parent = j["parent"].bool == true
  }
}

nonisolated enum Reply: Hashable, Codable {
  case quote(seq: Int, text: String, start: Int?, said: String, anchor: PostAnchor = PostAnchor())
  case message(seq: Int, text: String, said: String, anchor: PostAnchor = PostAnchor())
  case ask(id: String, title: String?, said: String)

  init?(_ j: JSON) {
    switch j["kind"].str {
    case "quote":
      self = .quote(seq: Int(j["seq"].number ?? 0), text: j["text"].str, start: j["start"].number.map { Int($0) }, said: j["reply"].str, anchor: PostAnchor(j))
    case "message": self = .message(seq: Int(j["seq"].number ?? 0), text: j["text"].str, said: j["reply"].str, anchor: PostAnchor(j))
    case "ask": self = .ask(id: j["id"].str, title: j["title"].string, said: j["reply"].str)
    default: return nil
    }
  }

  /// A reply to a line whole: its seq, and its opening and its ending for the words.
  static func whole(_ line: Line) -> Reply { .message(seq: line.seq, text: excerpt(line.general), said: "") }

  /// A message as a whole-message reply names it: one line, its opening and its ending with an
  /// ellipsis between, a link's label for the link; all of it when it's short. As the desktop's
  /// `brain::excerpt`.
  static func excerpt(_ text: String) -> String {
    let plain = text.replacingOccurrences(of: #"\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
    let words = plain.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    let all = words.joined(separator: " ")
    guard all.count > 90 else { return all }
    let opening = fill(words, 45)
    let ending = fill(words.dropFirst(opening.count).reversed(), 30).reversed()
    return "\(opening.joined(separator: " ")) … \(ending.joined(separator: " "))"
  }

  /// Words in turn until `most` characters are taken, the first one always.
  private static func fill(_ words: some Sequence<String>, _ most: Int) -> [String] {
    var out: [String] = []
    var n = 0
    for w in words {
      if !out.isEmpty && n + w.count > most { break }
      n += w.count + 1
      out.append(w)
    }
    return out
  }

  /// As the brain takes it in `replyTo`.
  var json: JSON {
    let said = self.said.trimmingCharacters(in: .whitespacesAndNewlines)
    var j: [String: JSON]
    switch self {
    case .quote(let seq, let text, let start, _, _):
      j = ["kind": "quote", "seq": .number(Double(seq)), "text": .string(text)]
      if let start { j["start"] = .number(Double(start)) }
    case .message(let seq, let text, _, _): j = ["kind": "message", "seq": .number(Double(seq)), "text": .string(text)]
    case .ask(let id, _, _): j = ["kind": "ask", "id": .string(id)]
    }
    if let anchor {
      if let at = anchor.at { j["at"] = .number(Double(at)) }
      if let revision = anchor.revision { j["revision"] = .number(Double(revision)) }
      if let space = anchor.sourceSpace { j["sourceSpace"] = .string(space) }
      if anchor.parent { j["parent"] = .bool(true) }
    }
    if !said.isEmpty { j["reply"] = .string(said) }
    return .object(j)
  }

  /// A line's refs, and the ask it was a reply on (`item`) when they don't name it.
  static func of(_ refs: JSON, item: JSON) -> [Reply] {
    var out = refs.array.compactMap(Reply.init)
    let on = item.str
    if !on.isEmpty, !out.contains(where: { if case .ask(let id, _, _) = $0 { id == on } else { false } }) {
      out.append(.ask(id: on, title: nil, said: ""))
    }
    return out
  }

  var sourceSeq: Int? {
    switch self {
    case .quote(let seq, _, _, _, _), .message(let seq, _, _, _): seq
    case .ask: nil
    }
  }

  func placed(at offset: Int) -> Reply {
    guard var anchor else { return self }
    anchor.at = offset
    switch self {
    case .quote(let seq, let text, let start, let said, _):
      return .quote(seq: seq, text: text, start: start, said: said, anchor: anchor)
    case .message(let seq, let text, let said, _):
      return .message(seq: seq, text: text, said: said, anchor: anchor)
    case .ask: return self
    }
  }

  var anchor: PostAnchor? {
    switch self {
    case .quote(_, _, _, _, let anchor), .message(_, _, _, let anchor): anchor
    case .ask: nil
    }
  }

  /// The user's own words to it.
  var said: String {
    switch self {
    case .quote(_, _, _, let said, _), .message(_, _, let said, _), .ask(_, _, let said): said
    }
  }
}

/// A side's tapback on words of a line (packages/brain/src/reactions.ts): one per side per stretch of
/// words, its text and where it starts (a UTF-16 offset into the line's text, when known).
nonisolated struct PartReaction: Hashable, Codable {
  let agent: Bool
  let reaction: Reaction
  let text: String
  let start: Int?

  init(agent: Bool, reaction: Reaction, text: String, start: Int?) {
    self.agent = agent
    self.reaction = reaction
    self.text = text
    self.start = start
  }

  init?(_ j: JSON) {
    guard let reaction = Reaction(rawValue: j["reaction"].str), !j["text"].str.isEmpty else { return nil }
    self.init(agent: j["side"].str == "agent", reaction: reaction, text: j["text"].str, start: j["start"].number.map { Int($0) })
  }
}

/// A widget shown in a chat: an app's, or one the agent made (the brain's, `WidgetHost.made`), its
/// tool called with `input` (desktop's brain/store.ts `Shown`).
nonisolated struct Shown: Hashable, Codable {
  let app: String
  let name: String
  let input: JSON?
  var key: String { "\(app)/\(name)" }

  init?(_ j: JSON) {
    guard !j["app"].str.isEmpty else { return nil }
    app = j["app"].str
    name = j["name"].str
    input = j["input"] == .null ? nil : j["input"]
  }
}

/// The tapbacks, iMessage's six then yes and no: the brain's `REACTIONS`, in its order
/// (packages/brain/src/reactions.ts).
nonisolated enum Tapback: String, CaseIterable, Hashable {
  case love, like, dislike, laugh, emphasize, question, yes, no
}

/// A reaction: one of the tapbacks, or any one emoji (packages/brain/src/reactions.ts).
nonisolated struct Reaction: RawRepresentable, Hashable, Codable {
  let rawValue: String

  init?(rawValue: String) {
    guard Tapback(rawValue: rawValue) != nil || Self.isEmoji(rawValue) else { return nil }
    self.rawValue = rawValue
  }

  init(_ tapback: Tapback) { rawValue = tapback.rawValue }

  /// The tapbacks, in the menu's order.
  static let allCases = Tapback.allCases.map(Reaction.init)

  /// The tapback it is; nil for an emoji.
  var tapback: Tapback? { Tapback(rawValue: rawValue) }

  /// One emoji, as one character drawn as one.
  static func isEmoji(_ s: String) -> Bool {
    guard s.count == 1, let first = s.unicodeScalars.first else { return false }
    return first.properties.isEmojiPresentation || (first.properties.isEmoji && s.unicodeScalars.count > 1)
  }
}

/// Each side's tapback on a line: one per side.
nonisolated struct Reactions: Hashable, Codable {
  var user: Reaction?
  var agent: Reaction?

  init(user: Reaction? = nil, agent: Reaction? = nil) {
    self.user = user
    self.agent = agent
  }

  init(_ j: JSON) {
    user = Reaction(rawValue: j["user"].str)
    agent = Reaction(rawValue: j["agent"].str)
  }

  var isEmpty: Bool { user == nil && agent == nil }
}

nonisolated enum Quiet: Hashable, Codable {
  case event
  /// A memory a turn learned here, and what it replaced: Undo forgets it and puts those back.
  case learned(id: String, restore: [String])
}

nonisolated struct BackgroundJob: Sendable, Equatable, Codable {
  let name: String
  let since: Double

  static func groups(_ state: JSON) -> [String: [BackgroundJob]] {
    var jobs: [String: [BackgroundJob]] = [:]
    var ids = Set<String>()
    for row in state["backgroundJobs"].array {
      let id = row["id"].str
      let owner = row["thread"].str
      guard owner.hasPrefix("task-"), !id.isEmpty, ids.insert(id).inserted else { continue }
      jobs[owner, default: []].append(BackgroundJob(name: row["name"].str, since: row["since"].number ?? 0))
    }
    return jobs.mapValues { group in
      group.sorted { ($0.since, $0.name) < ($1.since, $1.name) }
    }
  }
}

/// An extension's long job, as its Live Activity says: a print, a deploy.
nonisolated struct Job: Identifiable, Hashable, Codable {
  let id: String
  let space: String
  let title: String
  let line: String
  /// 0 to 1, when known.
  let progress: Double?
  let startedAt: Double
  let endsAt: Double?
  /// running, needs, failed or done.
  let state: String

  init(_ j: JSON) {
    id = j["id"].str
    space = j["space"].string ?? HOME
    title = j["title"].str
    line = j["line"].str
    progress = j["progress"].number
    startedAt = j["startedAt"].number ?? 0
    endsAt = j["endsAt"].number
    state = j["state"].string ?? "running"
  }
}

/// A subscription the agent runs on, as `account.state` last said.
nonisolated struct Account: Identifiable, Hashable, Codable {
  let host: String
  /// What it's shown as: the email its login reports, else its provider's name.
  var label: String
  let provider: String
  let up: Bool
  let problem: String
  let limitedUntil: Double
  /// Each usage window's name and share used.
  let windows: [Window]
  var id: String { host }

  struct Window: Hashable, Codable {
    let name: String
    let used: Double
  }

  /// `account.state` doesn't carry the label: `was` is the one the snapshot gave, else its
  /// provider's name, never its id.
  init(_ j: JSON, was: String? = nil) {
    host = j["host"].str
    provider = j["provider"].str
    label = j["label"].str.isEmpty ? (was ?? Account.providerName(provider)) : j["label"].str
    up = j["up"].bool == true
    problem = j["problem"].str
    limitedUntil = j["limitedUntil"].number ?? 0
    windows = j["windows"].array.map { Window(name: $0["name"].str, used: $0["used"].number ?? 0) }
  }

  static func providerName(_ provider: String) -> String {
    ["claude": "Claude", "codex": "Codex", "fx": "FX"][provider] ?? provider.capitalized
  }
}

/// A space's chat as held: its latest lines, and whether older ones are left to page in.
nonisolated struct Chat: Equatable, Codable {
  var lines: [Line] = []
  var more = false

  /// Whether a line from `seq` is among what's held: one older than it all comes with its page, and
  /// held before that, what's between would never be asked for.
  func reaches(_ seq: Int) -> Bool { !more || seq > (lines.first?.seq ?? .max) }

  /// In seq order, once.
  mutating func insert(_ line: Line) {
    var at = lines.count
    while at > 0, lines[at - 1].seq > line.seq { at -= 1 }
    if at > 0, lines[at - 1].seq == line.seq { return }
    lines.insert(line, at: at)
  }
}

/// Sent, not yet in the log: kept in the Outbox, or taken by the core (`landed`, its seq) and not yet
/// folded in.
struct Pending: Identifiable, Hashable {
  let id: String
  let space: String
  let text: String
  /// Its files: up already, or drawn from their bytes here while they go up.
  var attachments: [Attachment] = []
  /// What it replies to.
  var replyTo: [Reply] = []
  let time: Double
  var failed = false
  var landed: Int?
}

extension Pending {
  /// A message from a box, as the Outbox keeps it.
  @MainActor init?(_ e: Outbox.Entry) {
    guard e.name == "message.post", let space = e.view?["space"].string else { return nil }
    let files = e.files ?? []
    self.init(
      id: e.id, space: space, text: e.payload["text"].str,
      attachments: files.map { f in f.attachment ?? Attachment(blob: "", name: f.name, type: f.type, size: f.size, local: Blobs.sending(f)) },
      replyTo: e.payload["replyTo"].array.compactMap(Reply.init), time: e.time ?? 0, failed: e.rejected != nil)
  }
}

/// What needs the user (autonomy's action items, packages/autonomy/src/items.ts): a task (Done), a
/// question (options, a typed answer), an approval (drafts to edit, Approve sends `send` from the
/// core) or a sealed one (a secret sealed on this phone to the item's one-time key).
nonisolated struct ActionItem: Identifiable, Hashable, Codable {
  enum Kind: String, Codable { case task, question, approval, sealed }

  struct Draft: Hashable, Codable {
    let name: String
    let label: String
    let text: String
  }

  /// A file on the card: a blob in the core's store, or a link; `option` puts it beside that option.
  struct File: Hashable, Codable {
    let name: String
    let type: String
    let size: Double?
    let blob: String?
    let url: String?
    let option: Int?
  }

  /// A widget on the card, drawn live as a chat draws one; `option` puts it with that option.
  struct Widget: Hashable, Codable {
    let shown: Shown
    let option: Int?
  }

  /// A closed one's answer (autonomy's `Answer`): Approve or Decline, the option picked, the words
  /// typed, each draft as approved.
  struct Answer: Hashable, Codable {
    let approved: Bool?
    let choice: String?
    let text: String?
    let drafts: [String: String]

    init(_ j: JSON) {
      approved = j["approved"].bool
      choice = j["choice"].string
      text = j["text"].string
      drafts = j["drafts"].object.compactMapValues(\.string)
    }
  }

  /// A page that helps, opened in Safari (a passkey approval's ceremony).
  struct Link: Hashable, Codable {
    let label: String
    let url: URL
  }

  /// A key that helps, calling an app's tool from here.
  struct Assist: Hashable, Codable {
    let label: String
    let app: String
    let tool: String
    let args: JSON
  }

  let id: String
  let space: String
  let title: String
  let body: String
  let kind: Kind
  let options: [String]
  let drafts: [Draft]
  let files: [File]
  let widgets: [Widget]
  let assist: Assist?
  let links: [Link]
  /// Only the extension that raised it closes it: nothing to answer here.
  let owner: Bool
  /// It carries a live view of a Mac's screen (PortalView.swift).
  let portal: Bool
  /// A sealed item's one-time key and what it's for.
  let sealedKey: String?
  let sealedUse: String
  /// Out of the user's queue while the agent reworks it.
  let revising: Bool
  /// The user's own version of drafts, by name, saved as he edits (not an approval).
  var edits: [String: String]
  let at: Double
  /// How it closed, once it has.
  var status = "open"
  /// What the user answered, once they have.
  var answer: Answer?
  /// Whether what Approve ran went through, once it has run.
  var ranOK: Bool?
  /// Who what Approve runs sends to, when its call says (a text's `to`).
  let sendTo: String?

  init(_ j: JSON, at: Double) {
    id = j["id"].str
    space = j["space"].string ?? HOME
    title = j["title"].str
    body = j["body"].str
    options = j["options"].array.map(\.str)
    drafts = j["drafts"].array.map { Draft(name: $0["name"].str, label: $0["label"].str, text: $0["text"].str) }
    files = j["attachments"].array.map {
      File(
        name: $0["name"].str, type: $0["type"].str, size: $0["size"].number, blob: $0["blob"].string, url: $0["url"].string,
        option: $0["option"].number.map { Int($0) })
    }
    widgets = j["widgets"].array.compactMap { w in
      Shown(w).map { Widget(shown: $0, option: w["option"].number.map { Int($0) }) }
    }
    let a = j["action"]
    assist = a.isNull ? nil : Assist(label: a["label"].str, app: a["app"].str, tool: a["tool"].str, args: a["args"])
    links = j["links"].array.compactMap { l in
      URL(string: l["url"].str).flatMap { $0.scheme == "https" || $0.scheme == "http" ? Link(label: l["label"].str, url: $0) : nil }
    }
    owner = j["completion"].str == "owner"
    portal = !j["portal"].isNull
    sealedKey = j["sealed"]["key"].string
    sealedUse = j["sealed"]["use"].str
    revising = !j["revising"].isNull
    edits = j["edits"].object.compactMapValues(\.string)
    let given = Kind(rawValue: j["kind"].str)
    kind = given ?? (!j["send"].isNull || !drafts.isEmpty ? .approval : options.isEmpty ? .task : .question)
    self.at = j["seq"].number ?? at
    status = j["status"].string ?? "open"
    answer = j["answer"].isNull ? nil : Answer(j["answer"])
    ranOK = j["ran"]["ok"].bool
    sendTo = j["send"]["args"]["to"].string
  }

  /// A draft's words as the card shows them: the user's version, else the agent's.
  func shown(_ d: Draft) -> String { edits[d.name] ?? d.text }
}

/// "X by T, else wake."
nonisolated struct Expectation: Identifiable, Hashable, Codable {
  let id: String
  let space: String
  let what: String
  /// When, in ms; none for a watch.
  let by: Double?
  var lapsed = false
}

/// A widget placed in a space; a space's widgets keep this list's order. A widget may be placed
/// more than once, each placement by its id (`<app>/<name>` its first, `<app>/<name>#<n>` each
/// other) with its own input.
nonisolated struct Placement: Hashable, Codable {
  let id: String
  let app: String
  let name: String
  let space: String
  /// What its widget's tool is called with.
  var input: JSON? = nil
  /// Its surface's key: the placement's id.
  var key: String { id }
  /// Its widget's, as `/widgets` lists what extensions offer.
  var widget: String { "\(app)/\(name)" }
  /// Whether it's its widget's first, the one a command naming no placement means.
  var first: Bool { id == widget }
  /// A Mac's terminal (`desktop-<mac>/terminal`): drawn by that Mac's app alone, offered by none.
  var terminal: Bool { Placement.terminal(app: app, name: name) }
  static func terminal(app: String, name: String) -> Bool { name == "terminal" && app.hasPrefix("desktop-") }

  /// A placement as the snapshot or a `widget.*` event has it.
  init(_ p: JSON) {
    app = p["app"].str
    name = p["name"].str
    space = p["space"].str
    id = p["id"].str.isEmpty ? "\(p["app"].str)/\(p["name"].str)" : p["id"].str
    if case .object = p["input"] { input = p["input"] }
  }

  /// What names it in `widget.remove`: its widget, and its id unless it's the first.
  var named: JSON {
    var out: [String: JSON] = ["app": .string(app), "name": .string(name)]
    if !first { out["id"] = .string(id) }
    return .object(out)
  }
}

/// What the brain's find matched (packages/core/src/find.ts): a chat line, an action item or a memory.
struct Found: Identifiable, Hashable {
  /// message, item or memory.
  let kind: String
  let ref: String
  let space: String
  /// A chat line's seq.
  let seq: Int?
  /// The line of it that matched.
  let line: String
  var id: String { "\(kind):\(ref)" }

  init(_ j: JSON) {
    kind = j["kind"].str
    ref = j["id"].str
    space = j["space"].str
    seq = j["seq"].number.map { Int($0) }
    line = j["line"].str
  }
}

/// A Wallet pass the agent issued, for its space's chat.
struct IssuedPass: Identifiable, Hashable {
  let serial: String
  let title: String
  let space: String
  let seq: Int
  var id: String { serial }
}

/// The core's view for the phone (packages/core/src/light.ts) made into the brain's values, off the
/// main thread (Sync reads it there): the threads at work and each space's own, and the latest of
/// each chat. What's held is one too, to keep between runs (Last.swift).
nonisolated struct Snapshot: Sendable, Codable {
  var spaces: [String: Space] = [HOME: Brain.homeSpace]
  var prefs: [String: JSON] = [:]
  var threads: [String: ThreadRow] = [:]
  var chats: [String: Chat] = [:]
  var actions: [String: ActionItem] = [:]
  var revising: [String: ActionItem] = [:]
  var closedActions: [ActionItem] = []
  var expectations: [String: Expectation] = [:]
  var backgroundJobs: [String: [BackgroundJob]] = [:]
  var activities: [String: Job] = [:]
  var extensions: Set<String> = []
  var accounts: [String: Account] = [:]
  var widgets: [Placement] = []
  var warm: [String: Int] = [:]
  var reads: [String: Int] = [:]
  var replies: [String: Int] = [:]

  init() {}

  init(_ state: JSON) {
    for s in state["spaces"].array {
      let id = s["id"].str
      spaces[id] = Space(
        id: id, name: s["name"].str, parent: Brain.parentOf(id, s["parent"]), about: s["about"].str,
        ephemeral: s["ephemeral"].bool == true, archived: s["archived"].bool == true, ink: Brain.ink(s["ink"]),
        made: Int(s["made"].number ?? 0), cover: s["cover"].string)
    }
    prefs = state["prefs"].object
    threads = Dictionary(state["threads"].array.compactMap(ThreadRow.init).map { ($0.id, $0) }, uniquingKeysWith: { _, b in b })
    for c in state["chats"].array {
      chats[c["space"].str] = Chat(lines: c["lines"].array.map(Brain.line), more: c["more"].bool == true)
    }
    // Mentioned lines show in the chats they mention too.
    for (id, chat) in chats {
      for line in chat.lines where line.home == id {
        for m in line.mentions where chats[m]?.reaches(line.seq) == true { chats[m]?.insert(line) }
      }
    }
    for a in state["actions"].array {
      let item = ActionItem(a, at: 0)
      if item.revising { revising[item.id] = item } else { actions[item.id] = item }
    }
    closedActions = state["closedActions"].array.map { ActionItem($0, at: 0) }
    for e in state["expectations"].array {
      let id = e["id"].str
      expectations[id] = Expectation(id: id, space: e["space"].str, what: e["what"].str, by: e["by"].number, lapsed: e["lapsed"].bool == true)
    }
    backgroundJobs = BackgroundJob.groups(state)
    activities = Dictionary(state["activities"].array.map { ($0["id"].str, Job($0)) }, uniquingKeysWith: { _, b in b })
    extensions = Set(state["extensions"].array.map { $0["extension"].str }.filter { !$0.isEmpty })
    accounts = Dictionary(state["accounts"].array.map { ($0["host"].str, Account($0)) }, uniquingKeysWith: { _, b in b })
    widgets = state["widgets"].array.map(Placement.init)
    for w in state["warm"].array { Brain.warmUp(&warm, spaces, w["space"].str, Int(w["seq"].number ?? 0)) }
    for r in state["reads"].array { reads[r["space"].str] = Int(r["seq"].number ?? 0) }
    for r in state["replies"].array { replies[r["space"].str] = Int(r["seq"].number ?? 0) }
  }
}

/// Per-key change signals, for what's held by key in a dictionary that changes all the time: a
/// view that reads one thread, or one space's chat, is redrawn when that one changes, not whenever
/// any does (a turn streaming anywhere changed `threads` many times a second, and every chat on
/// the stack, Home's under the space on screen too, was drawn again each time).
@MainActor final class Keyed {
  @Observable final class Tick {
    var n = 0
  }

  private var ticks: [String: Tick] = [:]

  /// What a view reads, to be redrawn when it changes.
  func read(_ key: String) {
    if let tick = ticks[key] {
      _ = tick.n
    } else {
      let tick = Tick()
      ticks[key] = tick
      _ = tick.n
    }
  }

  func changed(_ key: String) { ticks[key]?.n += 1 }

  /// The keys `which` picks, changed.
  func changed(_ which: (String) -> Bool) { for (key, tick) in ticks where which(key) { tick.n += 1 } }
}

/// The brain as the app reads it: the snapshot's projections, then the log folded in, as the
/// desktop's store does (the desktop's `src/brain.rs`).
@MainActor @Observable
final class Brain {
  nonisolated static let homeSpace = Space(id: HOME, name: "Home", parent: nil, about: "", ephemeral: false, archived: false, ink: nil, made: 0)

  /// How far the log has been read: not drawn, so not observed (it moves with every event).
  @ObservationIgnored var seq = 0
  var link: Sync.Link = .connecting
  /// Whether there's something held: what the last run held (Last.swift), or the core's first word.
  var ready = false
  /// Whether the core has brought it up to date since the app started: until then nothing says a chat
  /// is typing.
  private(set) var current = false
  var spaces: [String: Space] = [HOME: Brain.homeSpace]
  /// Every thread, by id: read in a view through `thread(_:)`, which redraws it when that thread
  /// changes, never through the whole dictionary.
  @ObservationIgnored private(set) var threads: [String: ThreadRow] = [:]
  @ObservationIgnored private let threadSignals = Keyed()
  /// The threads whose turn runs now.
  private(set) var running: Set<String> = []
  private(set) var blocked: Set<String> = []
  /// Each thread by the seq it opened at, for the tag that names it.
  @ObservationIgnored private var openedAt: [Int: String] = [:]
  /// Each space's chat as held: read in a view through `chatHeld(_:)`, by space.
  @ObservationIgnored private(set) var chats: [String: Chat] = [:]
  @ObservationIgnored private let chatSignals = Keyed()
  /// The latest seq tagged to each space, for warmth.
  var warm: [String: Int] = [:]
  /// How far the user has read each space's chat, on any device.
  var reads: [String: Int] = [:]
  /// Each space's latest reply: unread while it's past the read mark.
  var replies: [String: Int] = [:]
  /// Messages the core took whose lines aren't in yet.
  var pending: [String: Pending] = [:]
  /// The ids of the user's messages whose lines came in.
  var arrived: Set<String> = []
  var actions: [String: ActionItem] = [:]
  /// Open, out of the queue while the agent reworks them: nothing to answer, links still find them.
  var revising: [String: ActionItem] = [:]
  /// The latest closed, newest first, to reopen.
  var closedActions: [ActionItem] = []
  var expectations: [String: Expectation] = [:]
  var widgets: [Placement] = []
  var passes: [IssuedPass] = []
  var backgroundJobs: [String: [BackgroundJob]] = [:]
  var activities: [String: Job] = [:]
  var accounts: [String: Account] = [:]
  /// The installed extensions' names, to tell a tool's app from its machine.
  var extensions: Set<String> = []
  /// The user's preferences (`pref.set`), by key.
  var prefs: [String: JSON] = [:]

  /// The stations as last made, and the spaces they were made from (Derive.swift).
  @ObservationIgnored var stationsKept: (spaces: [String: Space], map: [String: Station])?

  /// Told of each event as it's folded in: widgets, Live Activities.
  @ObservationIgnored var watchers: [(StoredEvent) -> Void] = []

  /// A thread, as a view reads it: redrawn when it changes.
  func thread(_ id: String) -> ThreadRow? {
    threadSignals.read(id)
    return threads[id]
  }

  /// A thread as a view reads its standing alone (status, title, since…): redrawn when that
  /// changes, not with each step of its turn.
  func threadHead(_ id: String) -> ThreadRow? {
    threadSignals.read("head:\(id)")
    return threads[id]
  }

  /// The text streaming into a thread's turn, which changes with every word.
  func streaming(_ id: String) -> String {
    threadSignals.read("stream:\(id)")
    return threads[id]?.streaming ?? ""
  }

  /// A space's chat as held, as a view reads it: redrawn when it changes.
  func chatHeld(_ space: String) -> Chat? {
    chatSignals.read(space)
    return chats[space]
  }

  /// Nothing held: a new pairing, or none.
  func reset() {
    pending = [:]
    hold(0, Snapshot())
    arrived = []
    passes = []
    link = .connecting
    ready = false
    current = false
  }

  // MARK: Snapshot

  /// What's held, to keep between runs.
  var held: Snapshot {
    var s = Snapshot()
    s.spaces = spaces
    s.prefs = prefs
    s.threads = threads
    s.chats = chats
    s.actions = actions
    s.revising = revising
    s.closedActions = closedActions
    s.expectations = expectations
    s.backgroundJobs = backgroundJobs
    s.activities = activities
    s.extensions = extensions
    s.accounts = accounts
    s.widgets = widgets
    s.warm = warm
    s.reads = reads
    s.replies = replies
    return s
  }

  /// The core's view, replacing what was held. It has the threads at work and the spaces' own: one
  /// opened before keeps what it holds of its transcript, to draw until it's paged in again.
  func applySnapshot(_ seq: Int, _ s: Snapshot) {
    var s = s
    for (id, was) in threads where was.loaded || was.stale {
      if let row = s.threads[id] {
        s.threads[id] = row.holding(was)
      } else {
        // Not at work any more. How it ended comes with its page.
        var row = was
        row.lapse()
        row.streaming = ""
        if row.status == "running" { row.status = "done" }
        s.threads[id] = row
      }
    }
    hold(seq, s)
    current = true
  }

  /// These values, in place of what's held.
  func hold(_ seq: Int, _ s: Snapshot) {
    // Each part set only when it differs: a snapshot again on coming back to the app (or on a
    // reconnect) is mostly what's held already, and setting a part redraws every view that reads
    // it, each chat on the stack laying out all its bubbles again with nothing changed.
    func keep<T: Equatable>(_ path: ReferenceWritableKeyPath<Brain, T>, _ value: T) {
      if self[keyPath: path] != value { self[keyPath: path] = value }
    }
    keep(\.spaces, s.spaces)
    keep(\.prefs, s.prefs)
    let changedThreads = Set(threads.keys).union(s.threads.keys).filter { threads[$0] != s.threads[$0] }
    threads = s.threads
    var opened: [Int: String] = [:]
    var held: Set<String> = []
    var now: Set<String> = []
    for (id, t) in s.threads {
      opened[t.opened] = id
      if t.blocked { held.insert(id) }
      if t.status == "running" { now.insert(id) }
    }
    keep(\.blocked, held)
    openedAt = opened
    keep(\.running, now)
    let changedChats = Set(chats.keys).union(s.chats.keys).filter { chats[$0] != s.chats[$0] }
    chats = s.chats
    keep(\.actions, s.actions)
    keep(\.revising, s.revising)
    keep(\.closedActions, s.closedActions)
    keep(\.expectations, s.expectations)
    keep(\.backgroundJobs, s.backgroundJobs)
    keep(\.activities, s.activities)
    keep(\.extensions, s.extensions)
    keep(\.accounts, s.accounts)
    keep(\.widgets, s.widgets)
    keep(\.warm, s.warm)
    keep(\.reads, s.reads)
    keep(\.replies, s.replies)
    self.seq = seq
    keep(\.pending, pending.filter { ($0.value.landed ?? .max) > seq })
    keep(\.ready, true)
    threadSignals.changed { key in
      changedThreads.contains(key.hasPrefix("head:") ? String(key.dropFirst(5)) : key.hasPrefix("stream:") ? String(key.dropFirst(7)) : key)
    }
    chatSignals.changed { changedChats.contains($0) }
  }

  /// All that was missed is in, through `seq`: the events that came with it (`apply`), then how each
  /// thread that did anything stands now, in place of its steps, and every job under way.
  func catchUp(_ seq: Int, _ rows: [ThreadRow], _ jobs: [String: [BackgroundJob]]) {
    for row in rows { stand(threads[row.id].map(row.holding) ?? row) }
    if backgroundJobs != jobs { backgroundJobs = jobs }
    self.seq = max(self.seq, seq)
    land()
    if !ready { ready = true }
    if !current { current = true }
  }

  /// A thread as the core has it now, in place of what was held of it.
  private func stand(_ row: ThreadRow) {
    let was = threads[row.id]
    guard was != row else { return }
    threads[row.id] = row
    openedAt[row.opened] = row.id
    if row.blocked != blocked.contains(row.id) {
      if row.blocked { blocked.insert(row.id) } else { blocked.remove(row.id) }
    }
    let now = row.status == "running"
    if now != running.contains(row.id) {
      if now { running.insert(row.id) } else { running.remove(row.id) }
    }
    threadSignals.changed(row.id)
    threadSignals.changed("stream:\(row.id)")
    if was?.head != row.head { threadSignals.changed("head:\(row.id)") }
  }

  /// The messages whose lines are in by now stop being shown as sent.
  private func land() {
    if pending.values.contains(where: { ($0.landed ?? .max) <= seq }) { pending = pending.filter { ($0.value.landed ?? .max) > seq } }
  }

  nonisolated static func line(_ j: JSON) -> Line {
    Line(
      seq: Int(j["seq"].number ?? 0), time: j["time"].number ?? 0, agent: j["who"].str == "agent" || j["who"].str == "peer", text: j["text"].str,
      home: j["home"].str, mentions: j["mentions"].array.map(\.str), removed: j["removed"].array.map(\.str), from: j["from"].string, quiet: quiet(j), turn: j["turn"].string,
      attachments: j["attachments"].array.compactMap(Attachment.init), slider: j["gallery"].string == "slider",
      detail: j["detail"].string.flatMap { $0.isEmpty ? nil : $0 }, edited: j["edited"].bool == true,
      was: j["was"].array.map(\.str), unsent: j["unsent"].bool == true,
      reactions: Reactions(j["reactions"]), widget: Shown(j["widget"]),
      replyTo: Reply.of(j["replyTo"], item: j["item"]),
      revision: j["revision"].number.flatMap { Int(exactly: $0) },
      backlinks: j["backlinks"].array.map {
        Backlink(id: Int($0["seq"].number ?? 0), space: $0["space"].str, parent: $0["parent"].number == 1, ref: $0)
      }, parts: j["parts"].array.compactMap(PartReaction.init),
      files: fileReactions(j["fileReactions"]), model: j["model"]["name"].string)
  }

  /// Tapbacks on a line's files, by each one's place.
  nonisolated static func fileReactions(_ j: JSON) -> [Int: Reactions] {
    var out: [Int: Reactions] = [:]
    for f in j.array {
      let r = Reactions(f)
      if let n = f["file"].number, !r.isEmpty { out[Int(n)] = r }
    }
    return out
  }

  nonisolated static func quiet(_ j: JSON) -> Quiet? {
    switch j["kind"].str {
    case "event": .event
    case "learned": .learned(id: j["memory"].str, restore: j["restore"].array.map(\.str))
    default: nil
    }
  }

  nonisolated static func item(_ j: JSON) -> Item? {
    guard let kind = Item.Kind(rawValue: j["kind"].string ?? "text") else { return nil }
    return Item(
      seq: Int(j["seq"].number ?? 0), turn: j["turn"].str, kind: kind, text: kind == .result ? j["output"].str : j["text"].str,
      name: j["name"].str, input: j["input"], error: j["error"].bool == true, call: j["id"].str, cut: j["cut"].bool == true)
  }

  // MARK: Pages

  /// A space's chat lines before `before`, its oldest held when they were asked for. If it holds
  /// others now (a snapshot came in between), they'd leave a hole no page fills: dropped, and asked
  /// for again as they're scrolled to.
  func addChatPage(_ space: String, _ page: JSON, before: Int) {
    var chat = chats[space] ?? Chat()
    guard (chat.lines.first?.seq ?? .max) == before else { return }
    for l in page["lines"].array.map(Self.line) { chat.insert(l) }
    chat.more = page["more"].bool == true
    chats[space] = chat
    chatSignals.changed(space)
  }

  /// A thread's transcript before `before`: its latest (`Int.max`), or what comes before its oldest
  /// held entry; from then on live entries add to it. One not held comes with its row. The latest
  /// takes the place of what's held from there on, and what's held before it stays, for whoever had
  /// scrolled up to it, unless something was missed in between.
  func addThreadPage(_ thread: String, _ page: JSON, before: Int) {
    let row = ThreadRow(page["row"])
    guard var t = threads[thread] ?? row else { return }
    // Older than what's held now, as a chat's page.
    if before != .max, !t.loaded || t.items.first?.seq != before { return }
    // One that had ended when the page was read may be held as it stood before that.
    if let row, row.status != "running", t.status != "running" {
      var now = row
      (now.items, now.posts, now.loaded, now.through, now.more) = (t.items, t.posts, t.loaded, t.through, t.more)
      t = now
    }
    // Its steps come cut to their lines: one that was opened stays whole.
    let whole = Dictionary(t.items.filter { !$0.cut }.map { ($0.seq, $0) }, uniquingKeysWith: { _, b in b })
    let came = page["items"].array.compactMap(Self.item).map { whole[$0.seq] ?? $0 }
    var earlier: [Item] = []
    if t.loaded {
      t.items = came.filter { $0.seq < (t.items.first?.seq ?? .max) } + t.items
    } else {
      let first = came.first?.seq ?? .max
      if first <= t.through { earlier = t.items.filter { $0.seq < first } }
      t.items = earlier + came + t.items.filter { $0.seq > (came.last?.seq ?? 0) }
    }
    if earlier.isEmpty { t.more = page["more"].bool == true }
    t.loaded = true
    t.stale = false
    if page["posts"] != .null { t.posts = Post.kept(page["posts"], t.posts) }
    stand(t)
  }

  /// Steps of a thread whole, in place of the ones cut to their lines.
  func addEntries(_ thread: String, _ page: JSON) {
    guard var t = threads[thread] else { return }
    let whole = Dictionary(page["items"].array.compactMap(Self.item).map { ($0.seq, $0) }, uniquingKeysWith: { _, b in b })
    for i in t.items.indices { if let item = whole[t.items[i].seq] { t.items[i] = item } }
    stand(t)
  }

  // MARK: The log

  func apply(_ events: [StoredEvent]) {
    changingChats {
      for e in events {
        fold(e)
        seq = e.seq
        for w in watchers { w(e) }
      }
    }
    land()
    if !ready { ready = true }
  }

  /// Changes chats, then signals each space whose chat it changed. An unchanged chat compares
  /// equal at once: its lines are the same array.
  private func changingChats(_ change: () -> Void) {
    let before = chats
    change()
    for space in Set(before.keys).union(chats.keys) where before[space] != chats[space] { chatSignals.changed(space) }
  }

  private func fold(_ e: StoredEvent) {
    let p = e.payload
    let id = p["id"].str
    switch e.type {
    case "space.created":
      spaces[id] = Space(
        id: id, name: p["name"].str, parent: Self.parentOf(id, p["parent"]), about: p["about"].str,
        ephemeral: p["ephemeral"].bool == true, archived: false, ink: nil, made: e.seq)
      chats[id] = Chat()
    case "space.inked": spaces[id]?.ink = Space.Ink(day: p["day"].str, night: p["night"].str)
    case "space.renamed": spaces[id]?.name = p["name"].str
    case "space.described": spaces[id]?.about = p["about"].str
    case "space.cover_set": spaces[id]?.cover = p["image"].string
    case "pref.set": prefs[p["key"].str] = p["value"]
    case "space.moved": spaces[id]?.parent = p["parent"].str
    case "space.archived": spaces[id]?.archived = true
    case "space.unarchived":
      spaces[id]?.archived = false
      // Its chat left the snapshot while archived: paged in again.
      if chats[id]?.lines.isEmpty != false { chats[id] = nil }
    case "space.promoted": spaces[id]?.ephemeral = false
    case "space.tagged":
      tagged(p)
    case "space.read":
      readTo(p["space"].str, Int(p["seq"].number ?? 0))
    case "message.posted":
      let home = p["space"].string ?? HOME
      let peer = e.source == "peer"
      chats[home, default: Chat(more: true)].insert(
        Line(
          seq: e.seq, time: e.time, agent: e.source == "agent" || peer, text: p["text"].str, home: home, mentions: [],
          from: peer ? p["from"].str : nil, turn: p["turn"].string, attachments: p["attachments"].array.compactMap(Attachment.init),
          slider: p["gallery"].string == "slider",
          detail: p["detail"].string.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 },
          widget: Shown(p["widget"]),
          // An ask's title, which the core gives only to its view's lines: the app's own, open or closed.
          replyTo: Reply.of(p["replyTo"], item: p["item"]).map { r in
            guard case .ask(let ask, nil, let said) = r else { return r }
            return .ask(id: ask, title: (actions[ask] ?? revising[ask])?.title ?? closedActions.first { $0.id == ask }?.title, said: said)
          }, model: p["model"]["name"].string))
      for ref in p["replyTo"].array {
        guard let target = ref["seq"].number else { continue }
        let link = Backlink(id: e.seq, space: home, parent: ref["parent"].bool == true, ref: ref)
        backlink(Int(target), link, remove: false)
      }
      warmUp(home, e.seq)
      // A peer's words are neither the space's reply nor the user's reading of it.
      if e.source == "agent" { replies[home] = e.seq } else if !peer { readTo(home, e.seq) }
      if e.source != "agent" && !peer {
        let key = String(e.id.split(separator: ":").first ?? "")
        arrived.insert(key)
        pending[key] = nil
      }
    case "message.moved":
      moved(p)
    case "message.removed":
      removed(Int(p["seq"].number ?? 0), from: p["space"].str)
    case "message.restored":
      restored(Int(p["seq"].number ?? 0), to: p["space"].str)
    case "message.reacted":
      let reaction = Reaction(rawValue: p["reaction"].str)
      if let file = p["file"].number {
        react(Int(p["seq"].number ?? 0), agent: e.source == "agent", file: Int(file), reaction)
      } else if p["quote"].isNull {
        react(Int(p["seq"].number ?? 0), agent: e.source == "agent", reaction)
      } else {
        react(Int(p["seq"].number ?? 0), agent: e.source == "agent", words: p["quote"], reaction)
      }
    case "extension.installed", "extension.updated", "spur.installed", "spur.updated":
      let name = p["extension"].string ?? p["spur"].str
      if !name.isEmpty { extensions.insert(name) }
    case "extension.removed", "spur.removed":
      extensions.remove(p["extension"].string ?? p["spur"].str)
    case "triage.sorted":
      for i in p["items"].array where i["line"].bool == true {
        let space = i["space"].str
        // A condition's line, revised in place as it continues.
        if let same = i["same"].number {
          if let at = chats[space]?.lines.firstIndex(where: { $0.seq == Int(same) }) {
            chats[space]?.lines[at].text = i["note"].str
          }
          continue
        }
        chats[space, default: Chat(more: true)].insert(
          Line(
            seq: Int(i["seq"].number ?? 0), time: i["time"].number ?? 0, agent: true, text: i["note"].str, home: space,
            mentions: [], quiet: .event))
      }
    case "message.edited":
      edited(e)
    case "message.revised":
      revised(e)
    case "message.unsent":
      unsent(Int(p["seq"].number ?? 0), true)
    case "item.edited":
      let edits = p["drafts"].object.compactMapValues(\.string)
      if actions[id] != nil { actions[id]?.edits.merge(edits) { $1 } }
      if revising[id] != nil { revising[id]?.edits.merge(edits) { $1 } }
    case "item.opened", "item.revised", "item.reopened":
      let item = ActionItem(p, at: e.time)
      actions[id] = item.revising ? nil : item
      revising[id] = item.revising ? item : nil
      closedActions.removeAll { $0.id == id }
    case "item.closed", "item.answered":
      if var a = actions.removeValue(forKey: id) ?? revising.removeValue(forKey: id) {
        a.status = e.type == "item.answered" ? "answered" : p["status"].str
        if e.type == "item.answered" { a.answer = ActionItem.Answer(p) }
        closedActions.insert(a, at: 0)
        closedActions = Array(closedActions.prefix(30))
      }
    case "item.ran":
      if let at = closedActions.firstIndex(where: { $0.id == id }) { closedActions[at].ranOK = p["ok"].bool == true }
    case "expectation.set":
      expectations[id] = Expectation(id: id, space: p["space"].str, what: p["what"].str, by: p["by"].number)
    case "expectation.met", "expectation.dropped": expectations[id] = nil
    case "expectation.lapsed", "expectation.broken": expectations[id]?.lapsed = true
    case "widget.placed", "widget.moved":
      place(Placement(p), Int(p["index"].number ?? 0))
    case "widget.removed":
      let gone = Placement(p).id
      widgets.removeAll { $0.id == gone }
    case "thread.blocked", "task.dropped":
      let dropped = e.type == "task.dropped"
      let owner = p[dropped ? "task" : "thread"].str
      let held = !dropped && !p["reason"].str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      threads[owner]?.blocked = held
      if held { blocked.insert(owner) } else { blocked.remove(owner) }
      threadSignals.changed(owner)
      threadSignals.changed("head:\(owner)")
    case "background.changed":
      // With the threads they're of: one whose turn ended a while ago isn't held.
      for row in p["threads"].array.compactMap(ThreadRow.init) where threads[row.id] == nil { stand(row) }
      backgroundJobs = BackgroundJob.groups(p)
    case "iphone.activity":
      activities[id] = p["phase"].str == "end" ? nil : Job(p)
    case "account.state":
      accounts[p["host"].str] = Account(p, was: accounts[p["host"].str]?.label)
    case "account.removed":
      accounts[p["host"].str] = nil
    // A login found to be another's account is that account's now; each is shown by its email.
    case "model.catalog":
      for a in p["accounts"].array {
        for from in a["same"].array { accounts[from.str] = nil }
        if !a["email"].str.isEmpty { accounts[a["host"].str]?.label = a["email"].str }
      }
    case "memory.written", "setting.set":
      let space = p["space"].str
      guard !space.isEmpty, !p["decision"].str.isEmpty || e.type == "setting.set" else { return }
      chats[space, default: Chat(more: true)].insert(
        Line(
          seq: e.seq, time: e.time, agent: true, text: p["description"].str, home: space, mentions: [],
          quiet: .learned(id: id, restore: p["replaces"].array.map(\.str))))
    case "memory.forgotten":
      let learned = { (l: Line) -> Bool in
        if case .learned(let memory, _) = l.quiet { return memory == id }
        return false
      }
      for (space, chat) in chats where chat.lines.contains(where: learned) {
        chats[space]?.lines.removeAll(where: learned)
      }
    case "iphone.pass_issued":
      passes.append(IssuedPass(serial: p["serial"].str, title: p["title"].str, space: p["space"].str, seq: e.seq))
    default:
      if e.type.hasPrefix("thread.") || e.type.hasPrefix("turn.") { turn(e) }
    }
  }

  /// A side's tapback on line `seq`, in every chat that holds it; nil takes it off.
  func react(_ seq: Int, agent: Bool, _ reaction: Reaction?) {
    changingChats {
      for (space, chat) in chats {
        for i in chat.lines.indices where chat.lines[i].seq == seq && chat.lines[i].quiet == nil {
          if agent { chats[space]?.lines[i].reactions.agent = reaction } else { chats[space]?.lines[i].reactions.user = reaction }
        }
      }
    }
  }

  /// A side's tapback on file `file` of line `seq`, in every chat that holds it; nil takes it off.
  func react(_ seq: Int, agent: Bool, file: Int, _ reaction: Reaction?) {
    changingChats {
      for (space, chat) in chats {
        for i in chat.lines.indices where chat.lines[i].seq == seq && chat.lines[i].quiet == nil {
          var r = chat.lines[i].files[file] ?? Reactions()
          if agent { r.agent = reaction } else { r.user = reaction }
          chats[space]?.lines[i].files[file] = r.isEmpty ? nil : r
        }
      }
    }
  }

  /// A side's tapback on words of line `seq`, in every chat that holds it: one per side per stretch
  /// of words (their text and start), as the brain keeps them; nil takes it off.
  func react(_ seq: Int, agent: Bool, words: JSON, _ reaction: Reaction?) {
    changingChats {
      let text = words["text"].str
      let start = words["start"].number.map { Int($0) }
      for (space, chat) in chats {
        for i in chat.lines.indices where chat.lines[i].seq == seq && chat.lines[i].quiet == nil {
          var parts = chat.lines[i].parts
          parts.removeAll { $0.agent == agent && $0.text == text && $0.start == start }
          if let reaction { parts.append(PartReaction(agent: agent, reaction: reaction, text: text, start: start)) }
          chats[space]?.lines[i].parts = parts
        }
      }
    }
  }

  /// An exchange went to another chat: its lines leave the old one and show in the new, and its reply
  /// is that one's.
  private func moved(_ p: JSON) {
    let from = p["from"].str
    let to = p["to"].str
    let seqs = Set(p["seqs"].array.compactMap { $0.number.map { Int($0) } })
    let taken = chats[from]?.lines.filter { seqs.contains($0.seq) && $0.quiet == nil } ?? []
    chats[from]?.lines.removeAll { seqs.contains($0.seq) && $0.quiet == nil }
    let reply = { (lines: [Line]) in lines.last { $0.agent && $0.from == nil && $0.quiet == nil && $0.home == from }?.seq }
    if let last = reply(taken) {
      replies[from] = reply(chats[from]?.lines ?? [])
      replies[to] = max(replies[to] ?? 0, last)
    }
    for var l in taken where chats[to]?.reaches(l.seq) == true {
      l.home = to
      chats[to]?.insert(l)
    }
  }

  /// A thread's opening, or a chat line, tagged with its home and the spaces it mentions.
  private func tagged(_ p: JSON) {
    let at = Int(p["seq"].number ?? 0)
    let home = p["home"].str
    let tag = p["mentions"].array.map(\.str)
    if let id = openedAt[at], threads[id] != nil {
      threads[id]?.home = home
      threadSignals.changed(id)
      threadSignals.changed("head:\(id)")
    }
    for (id, chat) in chats {
      guard let i = chat.lines.firstIndex(where: { $0.seq == at }), chat.lines[i].home == id else { continue }
      var line = chat.lines[i]
      // What the user took it out of stays out, whatever the tag says.
      let mentions = tag.filter { !line.removed.contains($0) }
      line.mentions = mentions
      // A retag moves the line to its new home.
      line.home = home
      if home == id {
        chats[id]?.lines[i] = line
      } else {
        chats[id]?.lines.remove(at: i)
        if chats[home]?.reaches(at) == true { chats[home]?.insert(line) }
      }
      for m in mentions where chats[m]?.reaches(at) == true { chats[m]?.insert(line) }
    }
  }

  /// Line `seq` taken out of `space`: gone from its chat, and from the spaces it shows in.
  func removed(_ seq: Int, from space: String) {
    changingChats {
      guard let line = chats.values.lazy.compactMap({ $0.lines.first { $0.seq == seq && $0.quiet == nil } }).first,
        !line.removed.contains(space)
      else { return }
      chats[space]?.lines.removeAll { $0.seq == seq && $0.quiet == nil }
      for (id, chat) in chats {
        for i in chat.lines.indices where chat.lines[i].seq == seq && chat.lines[i].quiet == nil {
          chats[id]?.lines[i].mentions.removeAll { $0 == space }
          chats[id]?.lines[i].removed.append(space)
        }
      }
    }
  }

  /// A removal undone: line `seq` is in `space`'s chat again.
  func restored(_ seq: Int, to space: String) {
    changingChats {
      guard var line = chats.values.lazy.compactMap({ $0.lines.first { $0.seq == seq && $0.quiet == nil } }).first,
        line.removed.contains(space)
      else { return }
      line.removed.removeAll { $0 == space }
      if line.home != space && !line.mentions.contains(space) { line.mentions.append(space) }
      for (id, chat) in chats {
        for i in chat.lines.indices where chat.lines[i].seq == seq && chat.lines[i].quiet == nil {
          chats[id]?.lines[i] = line
        }
      }
      if chats[space]?.reaches(seq) == true { chats[space]?.insert(line) }
    }
  }

  /// The user's last message, changed: its new words, and the replies to the old ones gone.
  private func edited(_ e: StoredEvent) {
    let at = Int(e.payload["seq"].number ?? 0)
    guard let line = chats.values.lazy.compactMap({ $0.lines.first { $0.seq == at } }).first else { return }
    for space in line.spaces {
      chats[space]?.lines.removeAll { $0.agent && $0.from == nil && $0.quiet == nil && $0.home == line.home && $0.seq > at && $0.seq < e.seq }
      if let i = chats[space]?.lines.firstIndex(where: { $0.seq == at }) {
        chats[space]?.lines[i].text = e.payload["text"].str
        let links = chats[space]?.lines[i].backlinks ?? []
        for j in links.indices where links[j].passage != nil {
          chats[space]?.lines[i].backlinks[j].stale = true
        }
        chats[space]?.lines[i].revision = e.seq
        chats[space]?.lines[i].edited = true
        chats[space]?.lines[i].was.append(e.payload["was"].str)
      }
    }
  }

  /// A task's feed on or off, as the user set it, ahead of the brain's word.
  func setUpdates(_ thread: String, _ on: Bool) {
    threads[thread]?.updates = on
    threadSignals.changed(thread)
    threadSignals.changed("head:\(thread)")
  }

  /// A message unsent, or (`false`) an unsend the brain refused: its line in every chat holding it.
  private func backlink(_ target: Int, _ link: Backlink, remove: Bool) {
    for space in Array(chats.keys) {
      guard let index = chats[space]?.lines.firstIndex(where: { $0.seq == target }) else { continue }
      var links = chats[space]?.lines[index].backlinks ?? []
      if remove {
        links.removeAll { $0.id == link.id }
      } else if let old = links.firstIndex(where: { $0.id == link.id }) {
        if link.parent { links[old] = link }
      } else {
        links.append(link)
      }
      chats[space]?.lines[index].backlinks = links
    }
  }

  func unsent(_ seq: Int, _ on: Bool) {
    changingChats {
      guard let line = chats.values.lazy.compactMap({ $0.lines.first { $0.seq == seq } }).first else { return }
      for ref in line.replyTo {
        guard let target = ref.json["seq"].number else { continue }
        backlink(Int(target), Backlink(id: seq, space: line.home, parent: ref.anchor?.parent == true, ref: ref.json), remove: on)
      }
      for space in line.spaces {
        if let i = chats[space]?.lines.firstIndex(where: { $0.seq == seq }) {
          chats[space]?.lines[i].unsent = on
        }
      }
    }
  }

  /// A reply of the agent's, revised in place: its new words, marked edited; nothing else changes.
  /// The line is found first, as `edited` finds it: changing `chats` while iterating it is an
  /// access conflict that Swift stops the app for.
  private func revised(_ e: StoredEvent) {
    let at = Int(e.payload["seq"].number ?? 0)
    guard let line = chats.values.lazy.compactMap({ $0.lines.first { $0.seq == at } }).first else { return }
    for space in line.spaces {
      if let i = chats[space]?.lines.firstIndex(where: { $0.seq == at }) {
        chats[space]?.lines[i].text = e.payload["text"].str
        let links = chats[space]?.lines[i].backlinks ?? []
        for j in links.indices where links[j].passage != nil {
          chats[space]?.lines[i].backlinks[j].stale = true
        }
        chats[space]?.lines[i].revision = e.seq
        chats[space]?.lines[i].edited = true
        chats[space]?.lines[i].was.append(e.payload["was"].str)
      }
    }
  }

  /// A transcript entry lands while the thread is open, or is running (for its live step).
  private func addItem(_ e: StoredEvent, _ kind: Item.Kind, _ text: String, name: String = "", input: JSON = .null, error: Bool = false) {
    let id = e.payload["thread"].str
    // One in already came with a page read after it.
    guard let t = threads[id], t.loaded || t.turn == e.payload["turn"].str, (t.items.last?.seq ?? 0) < e.seq else { return }
    threads[id]?.items.append(
      Item(
        seq: e.seq, turn: e.payload["turn"].str, kind: kind, text: text, name: name, input: input, error: error,
        call: e.payload["id"].str, cut: e.payload["cut"].bool == true))
  }

  private func turn(_ e: StoredEvent) {
    let p = e.payload
    let t = p["thread"].str
    let quiet = threads[t]?.streaming.isEmpty ?? true
    let head = threads[t]?.head
    defer { turned(t, delta: e.type == "turn.delta", wasQuiet: quiet, head: head) }
    switch e.type {
    case "thread.opened":
      openedAt[e.seq] = t
      threads[t] = ThreadRow(
        id: t, parent: p["parent"].string, title: p["title"].str, status: "idle", turn: nil, opened: e.seq,
        home: p["home"].string, since: e.time, result: "", effort: p["permissions"]["effort"].str, loaded: true, more: false)
    case "turn.started":
      // One whose last turn ended a while ago isn't held: its row comes with the turn.
      if threads[t] == nil, let row = ThreadRow(p["row"]) {
        threads[t] = row
        openedAt[row.opened] = t
      }
      threads[t]?.status = "running"
      threads[t]?.turn = p["turn"].str
      threads[t]?.since = e.time
      threads[t]?.streaming = ""
      threads[t]?.result = ""
      threads[t]?.stage = ""
      // Each value made first: `threads[t]?.x = …threads…` is an access conflict Swift stops the app for.
      let woken = p["text"].str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      threads[t]?.woken = woken
      threads[t]?.sensed = woken && p["sensed"].bool == true
      threads[t]?.suggestion = ""
      // Never opened: only the latest turn is kept.
      if threads[t]?.loaded == false, threads[t]?.stale == false { threads[t]?.items = [] }
      addItem(e, .user, p["text"].str)
    case "thread.halted":
      // Stopped with no turn running (paused, or cut to carry on): it ends as the user's Stop.
      guard var row = threads[t], ["running", "interrupted", "limited"].contains(row.status) else { return }
      row.status = "interrupted"
      row.result = "Stopped"
      row.since = e.time
      row.streaming = ""
      threads[t] = row
    case "thread.staged":
      threads[t]?.stage = p["stage"].str.trimmingCharacters(in: .whitespacesAndNewlines)
    case "thread.updates":
      threads[t]?.updates = p["on"].bool == true
    case "thread.posted":
      // On an opened task's feed, newest first.
      guard var row = threads[t], row.loaded, !row.posts.contains(where: { $0.seq == e.seq }) else { return }
      row.posts.insert(Post(p, seq: e.seq, time: e.time), at: 0)
      threads[t] = row
    case "thread.settled":
      guard var row = threads[t], row.status == "waiting", row.turn == p["turn"].str else { return }
      row.status = "done"
      if row.parent == nil { row.result = "" }
      threads[t] = row
    case "turn.suggested":
      guard var row = threads[t], row.turn == p["turn"].str else { return }
      row.suggestion = p["text"].str
      threads[t] = row
    case "turn.delta":
      threads[t]?.streaming += p["text"].str
    case "turn.text":
      threads[t]?.streaming = ""
      addItem(e, .text, p["text"].str)
    case "turn.tool":
      addItem(e, .tool, "", name: p["name"].str, input: p["input"])
    case "turn.result":
      addItem(e, .result, p["output"].str, error: p["error"].bool == true)
    case "turn.injected":
      if p["kind"].str == "steer", threads[t]?.turn == p["turn"].str {
        threads[t]?.woken = false
        threads[t]?.sensed = false
      } else if p["sensed"].bool == true, threads[t]?.turn == p["turn"].str {
        let woken = threads[t]?.woken == true
        threads[t]?.sensed = woken
      }
      addItem(e, p["kind"].str == "wake" ? .wake : .steer, p["text"].str)
    case "turn.ended":
      // Changed as a copy, stored once: `threads[t]?.x = …threads…` reads `threads` while it's
      // being written, which Swift's exclusivity check stops the app for.
      guard var row = threads[t], row.turn == p["turn"].str else { return }
      let s = p["status"].str
      // Done while its work goes on elsewhere (a watch, a script), it waits until `thread.settled`.
      // Paused for an update, it's running still, as the core reads it: the next core carries it on.
      if p["result"].str == "Paused for an update" {
        row.status = "running"
      } else if ["failed", "limited", "interrupted"].contains(s) {
        row.status = s
      } else {
        row.status = p["going"].bool == true ? "waiting" : "done"
      }
      // A task's report is kept for its card in chat; a space's reply is in its chat already.
      row.result = row.status == "done" && row.parent == nil ? "" : p["result"].str
      row.since = e.time
      row.streaming = ""
      threads[t] = row
    default:
      break
    }
  }

  /// After a thread's event, what reads it is redrawn: a delta redraws only what shows its words
  /// (unless it's the first, which shows the thread writing). The running set follows its status.
  private func turned(_ t: String, delta: Bool, wasQuiet: Bool, head: ThreadHead?) {
    if delta && !wasQuiet {
      threadSignals.changed("stream:\(t)")
    } else {
      threadSignals.changed(t)
      threadSignals.changed("stream:\(t)")
      if threads[t]?.head != head { threadSignals.changed("head:\(t)") }
    }
    let now = threads[t]?.status == "running"
    if now != running.contains(t) {
      if now { running.insert(t) } else { running.remove(t) }
    }
  }

  /// Takes it out of wherever it was, then puts it `index`th among its space's widgets.
  private func place(_ w: Placement, _ index: Int) {
    widgets.removeAll { $0.id == w.id }
    let there = widgets.indices.filter { widgets[$0].space == w.space }
    var to = widgets.count
    if index >= 0, index < there.count {
      to = there[index]
    } else if let last = there.last {
      to = last + 1
    }
    widgets.insert(w, at: to)
  }

  /// Read through `seq`: the read mark only moves forward.
  func readTo(_ space: String, _ seq: Int) {
    if seq > (reads[space] ?? 0) { reads[space] = seq }
  }

  /// The latest reply in the space's own chat, if the user hasn't read that far.
  func unreadAt(_ space: String) -> Int? {
    let reply = replies[space] ?? 0
    return reply > (reads[space] ?? 0) ? reply : nil
  }

  private func warmUp(_ space: String, _ seq: Int) {
    Self.warmUp(&warm, spaces, space, seq)
  }

  /// A space and those above it are as warm as `seq`.
  nonisolated static func warmUp(_ warm: inout [String: Int], _ spaces: [String: Space], _ space: String, _ seq: Int) {
    var at: String? = space
    var seen: Set<String> = []
    while let id = at, let s = spaces[id], seen.insert(id).inserted {
      if seq > (warm[id] ?? 0) { warm[id] = seq }
      at = s.parent
    }
  }

  /// Home has none; any other space without one sits in Home.
  nonisolated static func parentOf(_ id: String, _ raw: JSON) -> String? {
    if id == HOME { return nil }
    return raw.str.isEmpty ? HOME : raw.str
  }

  nonisolated static func ink(_ raw: JSON) -> Space.Ink? {
    guard let day = raw["day"].string, let night = raw["night"].string else { return nil }
    return Space.Ink(day: day, night: night)
  }
}
