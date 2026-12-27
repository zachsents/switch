import PassKit
import SwiftUI

/// A space's chat: its master thread, kept to its latest, and the message box as the whole bottom cell.
/// It follows the latest while it's at the bottom: new lines and a send keep it there.
/// Scrolled up, it stays put until it's back at the bottom or the user sends; older lines paging in
/// above keep what's in view where it is; a find match is brought into view, and stops the following.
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
  @State private var position = ScrollPosition(edge: .bottom)
  /// Kept at the latest.
  @State private var following = true
  @State private var positioned = false
  /// The user is moving it.
  @State private var touched = false
  @State private var atBottom = true
  /// The find match last brought into view, held there while the lines around it settle, until
  /// the user moves.
  @State private var shown: Int?
  @State private var pinned = false
  /// The line an emoji reaction is being chosen for, on the emoji keyboard.
  /// The line (and the file of it) an emoji is being chosen for.
  @State private var emojiFor: (seq: Int, file: Int?)?
  /// The unsent lines opened to their words, and the edited ones to their earlier words.
  @State private var opened: Set<Int> = []
  /// How many of its latest lines it draws, while it's kept at them: opening a space made every
  /// bubble's views at once (its on-device stall stacks are all bubbles being made and measured), so
  /// it opens on the latest few and takes the ones above in as its top comes near what's in view.
  @State private var window = Self.opening
  /// Scrolled up, the oldest it draws: a line that landed pushed one out at the top, and moved what's
  /// in view.
  @State private var oldest: Int?
  /// How many of `ahead` it has drawn above what's in view. By where its top is, not by the lazy stack
  /// making it: that did so when it liked, and a chat stayed at its first few lines.
  @State private var room = 0
  /// In screens. Short of the first its top's in view. Under a finger it takes more in below the second, so
  /// it isn't stopped at the top of what's drawn; at rest below the third, so a finger seldom meets lines
  /// coming in (each time costs it a frame).
  private static let ahead: [CGFloat] = [0, 1.5, 4]
  /// Over its oldest line and its page's top while it's scrolled up, so never seen. SwiftUI keeps what's
  /// in view where it is as lines come in above it, unless its stack's very top is in view: with this it
  /// never is. A header, and pinned, so it's always made: a row's height is a guess till then.
  private static let above: CGFloat = 200
  @State private var scroller = Scroller()
  /// Unscrolled, it takes the lines above in a few at a time, a frame of their own each: on the
  /// phone, the first open of a launch spent a 217 ms frame on 16 at once, 120 ms in.
  private static let few = 4
  /// Scrolled, fewer: each frame's room is what a moving finger sees.
  private static let scrolled = 2
  /// What the frame that opens it draws: the page and its message box, no lines. The latest few come
  /// in the next, the newest at the bottom, then the rest of a screenful, while the page still slides
  /// in: each in a frame of its own (`Frames`).
  private static let opening = 0
  /// A screenful: the lines above it a beat later.
  private static let first = 8

  /// What it takes more in on: how many it draws, the oldest of them, whether it holds more, how many
  /// of `ahead` are drawn, and whether it's kept at its latest.
  private struct Growth: Equatable {
    let window: Int
    let from: String?
    let more: Bool
    let room: Int
    let following: Bool
  }

  /// Whether more may come in now. Not while it's kept to its end and away from it, or a finger's just
  /// taking it from there: they'd take it back, or move what's in view. Asked as it's about to, not in the
  /// body: a finger's coming and going would have it drawn again.
  private var wanted: Bool { room < Self.ahead.count - (touched ? 1 : 0) && (!following || atBottom && !touched) }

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

  /// Where a find match sits: halfway down, on the column's leading edge (centred would move it
  /// sideways).
  private static let match = UnitPoint(x: 0, y: 0.5)

  /// The first of its lines it may draw: not the oldest it holds, while there are older ones, unless it's
  /// the one find opened. Whether the time stands over that one, and which asks come before it, turns on
  /// the line before it.
  private func top(_ lines: [Brain.ChatLine]) -> Int {
    root == nil && lines.count > Self.first && brain.chatHeld(id)?.more == true && lines.first?.line.seq != phone.chatAt[id] ? 1 : 0
  }

  /// Where in its lines what it draws begins.
  private func start(_ lines: [Brain.ChatLine]) -> Int {
    max(top(lines), oldest.flatMap { o in lines.firstIndex { $0.line.seq >= o } } ?? lines.count - window)
  }

  /// Kept to its latest, or left where the user scrolled it.
  private func follow(_ now: Bool, _ lines: [Brain.ChatLine]) {
    guard now != following else { return }
    let from = start(lines)
    if now { window = max(window, lines.count - from) }
    oldest = now ? nil : lines.dropFirst(from).first?.line.seq
    following = now
    // Whatever moved it: SwiftUI took it back to its end at the next change of size.
    if !now { position.isPositionedByUser = true }
  }

  private func toLatest(_ lines: [Brain.ChatLine]) {
    follow(true, lines)
    pinned = false
    position.scrollTo(edge: .bottom)
  }

  /// To the line find opened, or a notification, once it's held: older chat's paged in till it is. The
  /// newest is at its end, as any chat opens.
  private func settle(_ lines: [Brain.ChatLine]) {
    guard root == nil, let at = phone.chatAt[id], at != shown else { return }
    guard let n = lines.firstIndex(where: { $0.line.seq == at && $0.pending == nil }) else {
      if at < lines.first?.line.seq ?? 0 { phone.olderChat(id) }
      return
    }
    shown = at
    if n == lines.lastIndex(where: { $0.pending == nil }) { return toLatest(lines) }
    follow(false, lines)
    oldest = lines[min(start(lines), max(0, n - Self.few))].line.seq
    pinned = true
    position.scrollTo(id: String(at), anchor: Self.match)
  }

  /// More of what it holds comes in above what it draws.
  private func grow(_ lines: [Brain.ChatLine], by: Int) {
    if following { window += by } else { oldest = lines.dropFirst(max(top(lines), start(lines) - by)).first?.line.seq }
  }

  var body: some View { Perf.timed("ChatPane") { timedBody } }

  @ViewBuilder private var timedBody: some View {
    let channel = brain.chat(id)
    let lines = root?.sourceSeq.map { seq in
      channel.filter { row in
        row.line.seq == seq || row.line.replyTo.contains { $0.anchor?.parent == true && $0.sourceSeq == seq }
      }
    } ?? channel
    let from = start(lines)
    let more = from > top(lines)
    let drawn = from > 0 ? Array(lines[from...]) : lines
    let last = lines.last(where: { !$0.line.agent && $0.pending == nil && $0.line.quiet == nil && $0.line.home == id })
    let passes = brain.passes.filter { root == nil && $0.space == id }
    let mine = id == HOME ? SIS.own : brain.station(id).ink
    // Only the find bar's current match is marked.
    let ringed = phone.findingIn == id ? phone.chatAt[id] : nil
    // None while it's kept at its end, which it came to rest short of with it.
    let above = following ? 0 : Self.above
    let opening = following && window == Self.opening
    let runs = Runs.of(lines)
    let title = brain.spaces[id]?.name ?? ""
    // Its asks, each where it was raised.
    let asks = AskInChat.placed(lines, root != nil ? [] : brain.actions.values.filter { $0.space == id } + brain.closedActions.filter { $0.space == id })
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
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0, pinnedViews: .sectionHeaders) {
          Section {
            ForEach(drawn) { l in
              let lead = runs.leads[l.id] ?? .apart
              VStack(alignment: .leading, spacing: 0) {
                ForEach(asks.before[l.id] ?? []) { a in AskInChat(phone: phone, item: a).padding(.bottom, 12) }
                if case .gap(let time) = lead { GapTime(time: time) }
                entry(l, mine: mine, ringed: ringed, lead: lead, tail: runs.ends.contains(l.id), title: title, edit: root == nil && l.id == last?.id,
                  undelivered: l.id == last?.id ? brain.undelivered(id) : nil)
              }
              // Every row the column's full width, so none moves it sideways.
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.top, lead == .run ? 2 : lead == .apart ? 12 : 0)
            }
          } header: {
            if above > 0 { Color.clear.frame(height: above).allowsHitTesting(false) }
          }
          if !opening {
            ForEach(asks.after) { a in AskInChat(phone: phone, item: a).padding(.top, 12) }
            ForEach(passes) { p in PassRow(phone: phone, pass: p).padding(.top, 12) }
          }
          // Typing until its reply lands.
          if !opening, root == nil, let since = brain.typingSince(id), !lines.contains(where: { $0.line.agent && $0.line.from == nil && $0.line.time >= since }) {
            Typing().padding(.top, 12)
          }
        }
        .scrollTargetLayout()
        .padding(.horizontal, SIS.inset)
        .padding(.top, 4 - above)
        .padding(.bottom, 12)
        .scrolled(by: scroller)
      }
      .scrollPosition($position)
      // Leading, not centred: a change of width never moves it sideways. Following, a change of size
      // keeps the bottom where it is; scrolled up, the top, so what comes in below (a line, a reaction,
      // an edit) moves nothing.
      .defaultScrollAnchor(.bottomLeading)
      .defaultScrollAnchor(following ? .bottomLeading : .topLeading, for: .sizeChanges)
      .scrollDismissesKeyboard(.interactively)
      .onScrollPhaseChange { _, now in
        let moving = now == .tracking || now == .interacting || now == .decelerating
        Perf.shared.scrolling(moving)
        if touched, !moving { follow(atBottom, lines) }
        if moving { pinned = false }
        touched = moving
      }
      .onScrollGeometryChange(for: Bool.self) { g in
        g.visibleRect.maxY >= g.contentSize.height - 24
      } action: { _, bottom in
        atBottom = bottom
        // Or on its way up from a tap on the status bar.
        if touched || scroller.flying { follow(bottom, lines) }
      }
      .onScrollGeometryChange(for: Int.self) { g in
        Self.ahead.count { g.visibleRect.minY >= g.containerSize.height * $0 }
      } action: { _, now in
        room = now
        // Sent to its top by a tap on the status bar, which no phase tells of.
        if pinned, scroller.flying { (pinned, position.isPositionedByUser) = (false, true) }
      }
      .onScrollGeometryChange(for: [CGFloat].self) { g in
        [g.contentSize.height, g.containerSize.height]
      } action: { _, _ in
        if touched { return }
        if following {
          position.scrollTo(edge: .bottom)
        } else if pinned, let shown {
          position.scrollTo(id: String(shown), anchor: Self.match)
        }
      }
      .task(id: Growth(window: window, from: drawn.first?.id, more: more, room: room, following: following)) {
        await Frames.pass()
        if Task.isCancelled { return }
        if following ? window < Self.first : more && drawn.count < Self.first { return grow(lines, by: Self.few) }
        // Once the push has settled, then a few more each beat while there's room for them.
        if !drawn.isEmpty { try? await Task.sleep(for: .milliseconds(drawn.count <= Self.first ? 420 : 30)) }
        var again = 1000
        while !Task.isCancelled, room < Self.ahead.count {
          var wait = 30
          if wanted, !more {
            // All it holds is drawn: the core's older ones, asked for again if it refused, less and less
            // often. Kept at its end, as most are, only with little above.
            guard root == nil, brain.chatHeld(id)?.more != false, !following || room < Self.ahead.count - 1 else { return }
            phone.olderChat(id)
            (wait, again) = (again, min(again * 2, 30_000))
          } else if wanted, !scroller.flying, !scroller.pulled {
            // Pulled down past its top, or on its way up there from a tap on the status bar, it isn't kept
            // where it is.
            return grow(lines, by: touched ? Self.scrolled : Self.few)
          }
          try? await Task.sleep(for: .milliseconds(wait))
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
      .onChange(of: phone.chatAt[id]) { _, at in
        shown = nil
        // On its way: at its end till it's in.
        if root == nil, let at, at > lines.last(where: { $0.pending == nil })?.line.seq ?? 0 { toLatest(lines) }
        settle(lines)
      }
      .onAppear {
        Perf.shared.lines = lines.count
        // The rest of what it holds, read ahead off the main thread before it's scrolled up to:
        // bubbles that parsed their words as they came in stalled the scroll (on the phone, 100 to
        // 125 ms frames a second apart).
        brain.readAhead(lines.map(\.line))
        if root == nil, phone.chatAt[id] != nil {
          settle(lines)
        } else if !positioned {
          toLatest(lines)
        }
        positioned = true
      }
      Box(
        placeholder: root != nil ? "Reply…" : id == HOME ? "Message" : "Message \(title)", place: place, error: editError,
        attaches: true, editing: editing?.text, suggestion: root == nil ? suggestion : nil, onCancel: { editing = nil }
      ) { words, files, replies in
        editError = nil
        toLatest(lines)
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
    .sheet(item: $reading) { ReadingSheet(reading: $0) }
    .onAppear { if root == nil, discussion == nil, phase == .active, following, !pinned, phone.chatAt[id] == nil { phone.read(id) } }
    .onChange(of: brain.unreadAt(id)) { if root == nil, discussion == nil, phase == .active, following, !pinned, phone.chatAt[id] == nil { phone.read(id) } }
    .onChange(of: following) { _, now in
      if now, root == nil, discussion == nil, phase == .active, !pinned { phone.read(id) }
    }
    .onChange(of: phase) { if root == nil, discussion == nil, phase == .active, following, !pinned, phone.chatAt[id] == nil { phone.read(id) } }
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

  /// One line of the chat: a blip, or what was said with its files.
  @ViewBuilder
  private func entry(_ l: Brain.ChatLine, mine: Color, ringed: Int?, lead: Runs.Lead, tail: Bool, title: String, edit: Bool, undelivered: String?) -> some View {
    if let quiet = l.line.quiet {
      QuietLine(phone: phone, line: l.line, quiet: quiet, here: id)
    } else if let shown = l.line.widget {
      ChatWidget(phone: phone, shown: shown, seq: l.line.seq)
    } else if l.line.unsent && !opened.contains(l.line.seq) {
      unsentLine(l.line)
    } else {
      let held = l.pending == nil && !l.line.unsent
      let open = opened.contains(l.line.seq)
      if l.line.unsent { unsentLine(l.line) }
      // Edited, opened: its earlier words over it, oldest first, dimmed.
      if l.line.edited && open && !l.line.unsent {
        ForEach(Array(l.line.was.enumerated()), id: \.offset) { _, was in
          Said(agent: l.line.agent, ink: mine, dim: true, text: was, tail: false).padding(.bottom, 2)
        }
      }
      if !l.line.general.isEmpty || !l.line.replyTo.isEmpty {
        // A peer's name over the first of its run, as a group chat names a sender.
        if let from = l.line.from, lead != .run {
          Text(from)
            .font(SIS.text(12))
            .foregroundStyle(SIS.ink2)
            .lineLimit(1)
            .padding(.horizontal, 12)
            .padding(.bottom, 2)
        }
        Said(
          agent: l.line.agent, ink: mine, dim: !held, ringed: held && l.line.seq == ringed, text: l.line.general,
          detail: l.line.detail, tail: tail, time: held ? l.line.time : nil, model: l.line.model, reactions: l.line.reactions,
          // An ask shows once it's known: an old reply's item id that names none shows nothing.
          insets: l.line.replyTo.filter { root == nil || $0.anchor?.parent != true || !$0.said.isEmpty }.map(inset).filter { if case .ask = $0.reply { !$0.name.isEmpty } else { true } }, marks: WordMark.of(l.line, ink: mine),
          onInset: { go($0) },
          onReact: held ? { r in phone.react(l.line.seq, r, was: l.line.reactions.user) } : nil,
          onWords: held && l.line.agent ? { [seq = l.line.seq] words, r, was in phone.react(seq, r, was: was, words: words) } : nil,
          onEmoji: held ? { emojiFor = (seq: l.line.seq, file: nil) } : nil,
          onEdit: edit && Self.fresh(l.line) ? { editing = (l.line.seq, l.line.text) } : nil,
          onUnsend: held && Self.fresh(l.line) ? { phone.unsend(l.line.seq) } : nil,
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
          reading = Reading(title: title, text: text)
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
    if let thread = undelivered {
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
