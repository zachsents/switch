import PassKit
import SwiftUI

/// A space's chat: its master thread, kept to its latest, and the message box as the whole bottom cell.
/// It follows the latest while it's at the bottom: new lines and a send keep it there. Scrolled up, or at a
/// line find opened, it stays put until it's back at the bottom or the user sends (`Scroller`).
struct ChatPane: View {
  let phone: Phone
  let id: String
  var root: Reply? = nil
  @State private var discussion: Reply?
  private var place: String { root?.sourceSeq.map { "post:\(id):\($0)" } ?? "space:\(id)" }
  @State private var reading: Reading?
  @Environment(\.scenePhase) private var phase
  @Environment(\.undoManager) private var undo
  /// The message being edited in the box, and its words.
  @State private var editing: (seq: Int, text: String)?
  @State private var editError: String?
  @State private var scroller = Scroller<String>()
  /// The line find opened, or a notification, once it's gone to.
  @State private var shown: Int?
  /// The line an emoji reaction is being chosen for, on the emoji keyboard.
  /// The line (and the file of it) an emoji is being chosen for.
  @State private var emojiFor: (seq: Int, file: Int?)?
  /// The unsent lines opened to their words, and the edited ones to their earlier words.
  @State private var opened: Set<Int> = []

  /// A line, and all of what it's drawn by that's the page's to say.
  private struct Row: Identifiable, Equatable {
    let l: Brain.ChatLine
    /// Raised before it.
    let asks: [ActionItem]
    let lead: Runs.Lead
    /// The last of its run.
    let tail: Bool
    /// The find bar's current match.
    let ringed: Bool
    /// An unsent one shows its words, an edited one its earlier ones.
    let opened: Bool
    /// Still in its ten minutes, and whether it's the user's last.
    let fresh: Bool
    let last: Bool
    let undelivered: String?
    var id: String { l.id }

    /// About how tall it'll be, till it's been drawn.
    var about: CGFloat {
      let line = l.line
      if line.quiet != nil || line.unsent && !opened { return 40 }
      let words = line.widget != nil ? 10 : line.text.isEmpty ? 0 : min(line.agent ? 24 : 6, line.text.utf8.count / 38 + 1)
      return CGFloat(26 + words * 20 + (line.attachments.isEmpty ? 0 : 200) + asks.count * 60 + (lead == .run ? 0 : 10))
    }
  }

  /// How long after it's sent a message of the user's can be edited or unsent (the core's `CHANGE_MS`).
  private static let changeMs: Double = 10 * 60_000

  /// Whether a line of the user's is still in its ten minutes.
  private static func fresh(_ l: Line) -> Bool {
    !l.agent && !l.unsent && Date().timeIntervalSince1970 * 1000 - l.time <= changeMs
  }

  private func toggle(_ seq: Int) {
    if opened.contains(seq) { opened.remove(seq) } else { opened.insert(seq) }
  }

  /// "You unsent a message", on its side: a tap shows its words under it, or puts them away.
  private func unsentLine(_ line: Line) -> some View {
    let who = line.agent ? (line.from ?? "Switch") : "You"
    return Button {
      toggle(line.seq)
    } label: {
      Text("\(who) unsent a message")
        .font(SIS.text(12))
        .foregroundStyle(SIS.ink2)
        .padding(.horizontal, 4)
        .contentShape(.rect)
    }
    .buttonStyle(.plain)
    .frame(maxWidth: .infinity)
    .padding(.vertical, 4)
  }

  private var brain: Brain { phone.brain }

  /// What the user might say next in this chat, while its last turn stands done.
  private var suggestion: String? {
    guard let t = brain.threadHead("space:\(id)"), ["done", "waiting"].contains(t.status) else { return nil }
    let s = t.suggestion.trimmingCharacters(in: .whitespacesAndNewlines)
    return s.isEmpty ? nil : s
  }

  /// To the line find opened, or a notification, once it's held: older chat's paged in till it is.
  private func settle(_ lines: [Brain.ChatLine]) {
    guard root == nil, let at = phone.chatAt[id], at != shown else { return }
    guard lines.contains(where: { $0.line.seq == at && $0.pending == nil }) else {
      if at < lines.first?.line.seq ?? 0 { phone.olderChat(id) }
      return
    }
    shown = at
    // The newest is at its end, as any chat opens.
    if lines.last(where: { $0.pending == nil })?.line.seq == at { scroller.toEnd() } else { scroller.to(String(at)) }
    read()
  }

  /// Whether the core's to be asked for more of it: little's left above what's in view, or it holds none of it (an
  /// archived space's).
  private func wants(_ lines: [Brain.ChatLine]) -> Bool {
    root == nil && brain.chatHeld(id)?.more != false && (lines.isEmpty ? brain.ready : scroller.nearTop)
  }

  /// In front, at its latest: read, unless a line further up's been asked for and isn't in yet.
  private func read() {
    guard root == nil, discussion == nil, phase == .active, scroller.atEnd, phone.chatAt[id].map({ $0 == shown }) ?? true else { return }
    phone.read(id)
  }

  var body: some View { Perf.timed("ChatPane") { timedBody } }

  @ViewBuilder private var timedBody: some View {
    let channel = brain.chat(id)
    let lines = root?.sourceSeq.map { seq in
      channel.filter { row in
        row.line.seq == seq || row.line.replyTo.contains { $0.anchor?.parent == true && $0.sourceSeq == seq }
      }
    } ?? channel
    let last = lines.last(where: { !$0.line.agent && $0.pending == nil && $0.line.quiet == nil && $0.line.home == id })
    let passes = brain.passes.filter { root == nil && $0.space == id }
    // Only the find bar's current match is marked.
    let ringed = phone.findingIn == id ? phone.chatAt[id] : nil
    let runs = Runs.of(lines)
    // Its asks, each where it was raised.
    let asks = AskInChat.placed(lines, root != nil ? [] : brain.actions.values.filter { $0.space == id } + brain.closedActions.filter { $0.space == id })
    // The oldest it holds waits for the one before it, unless it's the one find opened: whether the time stands
    // over it, and which asks come before it, turns on that one.
    let waits = root == nil && lines.count > 1 && brain.chatHeld(id)?.more == true && lines.first?.line.seq != phone.chatAt[id]
    let rows = lines.dropFirst(waits ? 1 : 0).map { l in
      Row(
        l: l, asks: asks.before[l.id] ?? [], lead: runs.leads[l.id] ?? .apart, tail: runs.ends.contains(l.id),
        ringed: l.pending == nil && l.line.seq == ringed, opened: opened.contains(l.line.seq), fresh: l.pending == nil && Self.fresh(l.line),
        last: l.id == last?.id, undelivered: l.id == last?.id ? brain.undelivered(id) : nil)
    }
    VStack(spacing: 0) {
      if root == nil, phone.findingIn == id { ChatFind(phone: phone, space: id) }
      // Made only while an emoji's being chosen: a text field made with the chat held its opening.
      if emojiFor != nil {
        EmojiField(open: Binding(get: { emojiFor != nil }, set: { if !$0 { emojiFor = nil } })) { r in
          if let t = emojiFor {
            let line = brain.chat(id).first { $0.line.seq == t.seq }?.line
            phone.react(t.seq, r, was: t.file.map { line?.files[$0]?.user } ?? line?.reactions.user, file: t.file)
          }
        }
        .frame(width: 0, height: 0)
        .opacity(0)
      }
      Reel(rows: rows, scroller: scroller, margins: EdgeInsets(top: 4, leading: SIS.inset, bottom: 12, trailing: SIS.inset), about: \.about) { r in
        said(r)
      } foot: {
        ForEach(asks.after) { a in AskInChat(phone: phone, item: a).padding(.top, 12) }
        ForEach(passes) { p in PassRow(phone: phone, pass: p).padding(.top, 12) }
        // Typing until its reply lands.
        if root == nil, let since = brain.typingSince(id), !lines.contains(where: { $0.line.agent && $0.line.from == nil && $0.line.time >= since }) {
          Typing().padding(.top, 12)
        }
      }
      .scrollDismissesKeyboard(.interactively)
      .onScrollPhaseChange { _, now in Perf.shared.scrolling(now == .tracking || now == .interacting || now == .decelerating) }
      // Older ones, before they're scrolled up to; refused, asked for again, less and less often.
      .task(id: wants(lines) ? lines.first?.id ?? "" : nil) {
        var wait = 1
        while !Task.isCancelled, wants(brain.chat(id)) {
          phone.olderChat(id)
          try? await Task.sleep(for: .seconds(wait))
          wait = min(wait * 2, 30)
        }
      }
      // By its ends too: fifty lines are replaced by fifty others after days away.
      .onChange(of: [lines.first?.id, lines.last?.id, String(lines.count)]) {
        Perf.shared.lines = lines.count
        // Lines that came in after it opened (the chat itself, or a page of older ones), before
        // they're scrolled up to: read only on opening, a chat not in yet had none read ahead, and
        // its scroll parsed them all (on the phone, 150 to 259 ms at a time).
        brain.readAhead(lines.map(\.line))
        settle(lines)
      }
      .onChange(of: phone.chatAt[id]) {
        shown = nil
        settle(lines)
      }
      .onAppear {
        Perf.shared.lines = lines.count
        // The rest of what it holds, read ahead off the main thread before it's scrolled up to:
        // bubbles that parsed their words as they came in stalled the scroll (on the phone, 100 to
        // 125 ms frames a second apart).
        brain.readAhead(lines.map(\.line))
        settle(lines)
      }
      Box(
        placeholder: root != nil ? "Reply…" : id == HOME ? "Message" : "Message \(brain.spaces[id]?.name ?? "")", place: place, error: editError,
        attaches: true, editing: editing?.text, suggestion: root == nil ? suggestion : nil, onCancel: { editing = nil }
      ) { words, files, replies in
        editError = nil
        scroller.toEnd()
        guard let was = editing else {
          if let root {
            phone.post(id, words, files, [root] + replies)
          } else {
            phone.chatAt[id] = nil
            phone.post(id, words, files, replies)
          }
          return
        }
        editing = nil
        Task {
          do {
            try await phone.edit(was.seq, words.text)
          } catch {
            editError = error.localizedDescription
          }
        }
      }
    }
    .background(SIS.paper)
    .navigationDestination(item: $discussion) { source in
      ChatPane(phone: phone, id: id, root: source)
        .navigationTitle("Thread")
        .navigationBarTitleDisplayMode(.inline)
    }
    .sheet(item: $reading) { ReadingSheet(reading: $0).sheetNamed("reading") }
    .onAppear { read() }
    .onChange(of: brain.unreadAt(id)) { read() }
    .onChange(of: scroller.atEnd) { read() }
    .onChange(of: phase) { read() }
    .onDisappear {
      guard root == nil, discussion == nil else { return }
      phone.chatAt[id] = nil
      if phone.findingIn == id { phone.findingIn = nil }
    }
  }

  /// A reply as its bubble shows it: an ask by its title and space, when it's known.
  private func inset(_ r: Reply) -> ReplyInset {
    guard case .ask(let ask, let title, _) = r else { return ReplyInset(reply: r) }
    let item = brain.actions[ask] ?? brain.revising[ask] ?? brain.closedActions.first { $0.id == ask }
    return ReplyInset(reply: r, name: item?.title ?? title ?? "", space: item.map { brain.spaces[$0.space]?.name ?? "" } ?? "")
  }

  /// To what a reply is on: the quoted message, brought into view; an open ask, opened.
  private func go(_ r: Reply) {
    switch r {
    case .quote(let seq, _, _, _, _), .message(let seq, _, _, _):
      if let source = r.anchor?.sourceSpace, source != id {
        phone.open(source, at: seq)
      } else if phone.chatAt[id] == seq {
        shown = nil
        settle(brain.chat(id))
      } else {
        phone.chatAt[id] = seq
      }
    case .ask(let ask, _, _):
      if brain.actions[ask] != nil { phone.asking = ask }
    }
  }

  /// A line, under the asks raised before it and the time after a quiet.
  private func said(_ r: Row) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      ForEach(r.asks) { a in AskInChat(phone: phone, item: a).padding(.bottom, 12) }
      if case .gap(let time) = r.lead { GapTime(time: time) }
      entry(r)
    }
    // Every row the column's full width, so none moves it sideways.
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.top, r.lead == .run ? 2 : r.lead == .apart ? 12 : 0)
  }

  /// One line of the chat: a blip, or what was said with its files.
  @ViewBuilder
  private func entry(_ r: Row) -> some View {
    let l = r.l
    let mine = id == HOME ? SIS.own : brain.station(id).ink
    if let quiet = l.line.quiet {
      QuietLine(phone: phone, line: l.line, quiet: quiet, here: id)
    } else if let shown = l.line.widget {
      ChatWidget(phone: phone, shown: shown, seq: l.line.seq)
    } else if l.line.unsent && !r.opened {
      unsentLine(l.line)
    } else {
      let held = l.pending == nil && !l.line.unsent
      if l.line.unsent { unsentLine(l.line) }
      // Edited, opened: its earlier words over it, oldest first, dimmed.
      if l.line.edited && r.opened && !l.line.unsent {
        ForEach(Array(l.line.was.enumerated()), id: \.offset) { _, was in
          Said(agent: l.line.agent, ink: mine, dim: true, text: was, tail: false).padding(.bottom, 2)
        }
      }
      if !l.line.general.isEmpty || !l.line.replyTo.isEmpty {
        // A peer's name over the first of its run, as a group chat names a sender.
        if let from = l.line.from, r.lead != .run {
          Text(from)
            .font(SIS.text(12))
            .foregroundStyle(SIS.ink2)
            .lineLimit(1)
            .padding(.horizontal, 12)
            .padding(.bottom, 2)
        }
        Said(
          agent: l.line.agent, ink: mine, dim: !held, ringed: r.ringed, text: l.line.general,
          detail: l.line.detail, tail: r.tail, time: held ? l.line.time : nil, model: l.line.model, reactions: l.line.reactions,
          // An ask shows once it's known: an old reply's item id that names none shows nothing.
          insets: l.line.replyTo.filter { root == nil || $0.anchor?.parent != true || !$0.said.isEmpty }.map(inset).filter { if case .ask = $0.reply { !$0.name.isEmpty } else { true } }, marks: WordMark.of(l.line, ink: mine),
          onInset: { go($0) },
          onReact: held ? { r in phone.react(l.line.seq, r, was: l.line.reactions.user) } : nil,
          onWords: held && l.line.agent ? { [seq = l.line.seq] words, r, was in phone.react(seq, r, was: was, words: words) } : nil,
          onEmoji: held ? { emojiFor = (seq: l.line.seq, file: nil) } : nil,
          onEdit: root == nil && r.last && r.fresh ? { editing = (l.line.seq, l.line.text) } : nil,
          onUnsend: r.fresh ? { phone.unsend(l.line.seq) } : nil,
          onReply: held ? { Outbox.shared.reply(.whole(l.line), at: place) } : nil,
          onThread: held && l.line.home == id ? { words in
            var anchor = PostAnchor()
            anchor.parent = true
            let ref: Reply
            if let words {
              anchor.revision = l.line.revision ?? l.line.seq
              anchor.sourceSpace = l.line.home
              ref = .quote(seq: l.line.seq, text: words, start: nil, said: "", anchor: anchor)
            } else {
              ref = .message(seq: l.line.seq, text: Reply.excerpt(l.line.general), said: "", anchor: anchor)
            }
            discussion = ref
          } : nil,
          onQuote: held ? { words in
            var anchor = PostAnchor()
            anchor.revision = l.line.revision ?? l.line.seq
            anchor.at = 0
            anchor.sourceSpace = l.line.home
            let ref = Reply.quote(seq: l.line.seq, text: words, start: nil, said: "", anchor: anchor)
            Outbox.shared.reply(ref, at: place)
          } : nil,
          // This space first: the one it's most likely out of place in.
          removals: held ? phone.removable(l.line).sorted { a, _ in a.id == id } : [],
          onRemove: { [seq = l.line.seq] space in phone.remove(seq, from: space, undo: undo) }
        ) { text in
          reading = Reading(title: brain.spaces[id]?.name ?? "", text: text)
        }
      }
      if held, root == nil, !l.line.backlinks.isEmpty {
        let count = l.line.backlinks.filter(\.parent).count
        if count > 0, l.line.home == id {
          Button {
            var anchor = PostAnchor()
            anchor.parent = true
            discussion = .message(seq: l.line.seq, text: Reply.excerpt(l.line.general), said: "", anchor: anchor)
          } label: {
            Text((count == 1 ? "1 reply" : "\(count) replies") + (l.line.backlinks.contains { $0.parent && $0.stale } ? " · earlier version" : ""))
              .font(SIS.text(13)).foregroundStyle(mine)
              .padding(.horizontal, 12).frame(minHeight: 32).contentShape(.rect)
          }
          .buttonStyle(.plain)
          .frame(maxWidth: .infinity, alignment: l.line.agent ? .leading : .trailing)
        }
        ForEach(l.line.backlinks.filter { !$0.parent }) { link in
          Button {
            if link.space == id {
              phone.chatAt[id] = link.id
            } else {
              phone.open(link.space, at: link.id)
            }
          } label: {
            Text("Quoted in " + (brain.spaces[link.space]?.name ?? link.space) + (link.stale ? " · earlier version" : ""))
              .font(SIS.text(13)).foregroundStyle(SIS.ink2)
              .padding(.horizontal, 12).frame(minHeight: 32).contentShape(.rect)
          }
          .buttonStyle(.plain)
          .frame(maxWidth: .infinity, alignment: l.line.agent ? .leading : .trailing)
        }
      }
      if l.line.edited && !l.line.unsent {
        Button {
          toggle(l.line.seq)
        } label: {
          Text("Edited")
            .font(SIS.text(12))
            .foregroundStyle(SIS.ink2)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .frame(maxWidth: .infinity, alignment: l.line.agent ? .leading : .trailing)
        .padding(.top, 2)
      }
      if !l.line.attachments.isEmpty {
        let seq = l.line.seq
        Attached(
          attachments: l.line.attachments, right: !l.line.agent,
          tapbacks: held
            ? FileTapbacks(
              reactions: l.line.files, ink: mine,
              react: { file, r in phone.react(seq, r, was: l.line.files[file]?.user, file: file) },
              emoji: { file in emojiFor = (seq: seq, file: Optional(file)) }) : nil,
          slider: l.line.slider
        ).opacity(held ? 1 : 0.6).padding(.top, l.line.text.isEmpty ? 0 : l.line.attachments.count(where: { $0.kind == .image }) > 1 ? 12 : 4)
      }
    }
    if let p = l.pending, p.failed {
      // Back in the box, to change or send again.
      Button {
        if let source = p.replyTo.first(where: { $0.anchor?.parent == true }), let seq = source.sourceSeq {
          Outbox.shared.retake(p.id, into: "post:\(p.space):\(seq)")
          if root == nil { discussion = source }
        } else {
          phone.retake(p.id, space: p.space)
        }
      } label: {
        HStack(spacing: 6) {
          Stop(size: 12)
          Text("Not sent")
        }
        .font(SIS.text(12))
        .foregroundStyle(SIS.ink)
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.top, 4)
        .contentShape(.rect)
      }
      .buttonStyle(.plain)
    }
    if let thread = r.undelivered {
      Button {
        Task { try? await phone.retry(thread) }
      } label: {
        HStack(spacing: 6) {
          Text("Not Delivered")
          NotDelivered(size: 14)
        }
        .font(SIS.text(12))
        .foregroundStyle(SIS.stopped)
      }
      .buttonStyle(.plain)
      .frame(maxWidth: .infinity, alignment: .trailing)
      .padding(.top, 4)
    }
    if !l.also.isEmpty { Mentioned(phone: phone, ids: l.also, right: !l.line.agent) }
  }
}

/// The other spaces a line bears on, each a link.
private struct Mentioned: View {
  let phone: Phone
  let ids: [String]
  let right: Bool

  var body: some View {
    HStack(spacing: 10) {
      ForEach(ids, id: \.self) { id in
        let st = phone.brain.station(id)
        Button {
          phone.open(.space(id))
        } label: {
          HStack(spacing: 5) {
            Ring(code: st.code, ink: st.ink, size: 14, home: id == HOME)
            Text(phone.brain.spaces[id]?.name ?? "").fontWeight(.medium).foregroundStyle(SIS.ink2)
          }
          .frame(minHeight: 28)
        }
        .buttonStyle(.plain)
      }
    }
    .font(SIS.text(12))
    .frame(maxWidth: .infinity, alignment: right ? .trailing : .leading)
    .padding(.top, 2)
  }
}

/// A pass the agent issued, in its space's chat: its name and Apple's Add to Apple Wallet button.
struct PassRow: View {
  let phone: Phone
  let pass: IssuedPass
  @State private var loaded: PKPass?
  @State private var failure: String?
  @State private var added = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 10) {
        Image(systemName: "wallet.pass").foregroundStyle(SIS.ink2)
        Text(pass.title).font(SIS.text(15, weight: .medium)).foregroundStyle(SIS.ink).lineLimit(1)
      }
      if let failure {
        HStack(spacing: 6) {
          Stop(size: 12)
          Text(failure)
        }
        .font(SIS.text(12))
      } else if let loaded {
        if added || PKPassLibrary().containsPass(loaded) {
          Button("In Wallet") {
            if let url = loaded.passURL { UIApplication.shared.open(url) }
          }
          .buttonStyle(KeyStyle())
        } else {
          AddPassToWalletButton([loaded]) { added = $0 }
            .frame(width: 220, height: 44)
        }
      } else {
        ProgressView().controlSize(.small)
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(SIS.bubble, in: RoundedRectangle(cornerRadius: Said.radius, style: .continuous))
    .padding(.trailing, 64)
    .task(id: pass.serial) {
      do {
        loaded = try await PassSheet.fetch(phone, pass.serial)
      } catch {
        failure = error.localizedDescription
      }
    }
  }
}

/// A pass a notification asked to add.
struct PassSheet: View {
  struct Serial: Identifiable { let id: String }

  let phone: Phone
  let serial: String
  @State private var loaded: PKPass?
  @State private var failure: String?

  static func fetch(_ phone: Phone, _ serial: String) async throws -> PKPass {
    guard let sync = phone.sync else { throw Sync.Rejected(reason: "No core") }
    guard let data = try? await sync.get("passes/\(serial)") else { throw Sync.Rejected(reason: "No such pass") }
    return try PKPass(data: data)
  }

  var body: some View {
    VStack(spacing: 16) {
      if let loaded {
        Text(loaded.localizedDescription).font(SIS.text(17, weight: .semibold)).foregroundStyle(SIS.ink)
        AddPassToWalletButton([loaded]) { done in if done { phone.passToAdd = nil } }
          .frame(width: 240, height: 48)
      } else if let failure {
        HStack(spacing: 6) {
          Stop(size: 12)
          Text(failure)
        }
      } else {
        ProgressView()
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(SIS.paper)
    .task {
      do { loaded = try await Self.fetch(phone, serial) } catch { failure = error.localizedDescription }
    }
  }
}
