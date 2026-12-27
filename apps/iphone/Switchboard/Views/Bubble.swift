import SwiftUI

/// One said thing, as iMessage: the user's in a bubble of the space's ink on the right, the agent's
/// in gray on the left, the last of a run with its tail. What it replies to is inset at its top,
/// each with the user's words to it under it, then the rest of what they said;
/// its tapbacks sit on its top corner, those on its words at their end; its time, the
/// tapbacks, Reply, Copy and Edit are in its long-press menu, with the model that wrote it. Swiped
/// to the right, past the arrow, it's a reply too. Desktop's ui/chat.tsx.
struct Said: View {
  let agent: Bool
  let ink: Color
  var dim = false
  /// The find bar's current match: ringed.
  var ringed = false
  let text: String
  /// A reply's long version, opened from More.
  var detail: String?
  /// The last of its run: it has the tail.
  var tail = true
  /// When it was said, for its menu.
  var time: Double?
  /// The display name of the model that wrote it, beside its time in its menu.
  var model: String?
  var reactions = Reactions()
  /// What it replies to, each going to its source.
  var insets: [ReplyInset] = []
  /// Tapbacks on its words.
  var marks: [WordMark] = []
  var onInset: ((Reply) -> Void)?
  /// Set once it's in the log: the tapbacks in its menu.
  var onReact: ((Reaction) -> Void)?
  /// Set with it on the agent's: a tapback on one of its paragraphs, by its words (`was`, theirs there).
  var onWords: ((String, Reaction, Reaction?) -> Void)?
  /// Set with it: any emoji, from the emoji keyboard.
  var onEmoji: (() -> Void)?
  /// The user's last message: Edit puts it back in the box.
  var onEdit: (() -> Void)?
  /// The user's own message, within its ten minutes: Undo Send.
  var onUnsend: (() -> Void)?
  /// Set once it's in the log: a reply to it whole, in the box.
  var onReply: (() -> Void)?
  var onThread: ((String?) -> Void)?
  var onQuote: ((String) -> Void)?
  /// The spaces it shows in, when more than one: each a Remove from it.
  var removals: [(id: String, name: String)] = []
  var onRemove: ((String) -> Void)?
  /// Opens the whole of a long line, with its detail.
  var onRead: ((String) -> Void)?

  /// How far it's swiped toward a reply.
  @State private var pull: CGFloat = 0

  static let radius: CGFloat = 18
  /// How far a swipe goes to be a reply.
  private static let reach: CGFloat = 56

  private var fill: Color { agent ? SIS.bubble : ink }

  /// Its words whole: the text, then its detail.
  private var whole: String {
    guard let detail, !detail.isEmpty else { return text }
    return "\(text)\n\n\(detail)"
  }

  var body: some View { Perf.timed("Said") { timedBody } }

  private var quoteRuns: [String]? {
    guard insets.contains(where: { $0.reply.anchor?.at != nil }) else { return nil }
    var last = 0
    var runs: [String] = []
    for inset in insets {
      let next = inset.reply.anchor?.at ?? last
      guard next >= last, next <= text.utf16.count,
        let range = Range(NSRange(location: last, length: next - last), in: text)
      else { return nil }
      runs.append(String(text[range]))
      last = next
    }
    runs.append(String(text[String.Index(utf16Offset: last, in: text)...]))
    return runs
  }

  @ViewBuilder private var timedBody: some View {
    let runs = quoteRuns
    let tailText = runs?.last ?? text
    InsetStack {
      ForEach(insets.indices, id: \.self) { i in
        let inset = insets[i]
        if let runs, !runs[i].isEmpty {
          words(runs[i], last: false).padding(.bottom, 6)
        }
        InsetRow(inset: inset, right: !agent) { onInset?(inset.reply) }
          .layoutValue(key: Stretched.self, value: true)
          .padding(.horizontal, -6)
          .padding(.top, 2)
          .padding(.bottom, !inset.reply.said.isEmpty ? 2 : inset.reply != insets.last?.reply ? 4 : text.isEmpty ? 0 : 6)
        if !inset.reply.said.isEmpty {
          Text(inset.reply.said)
            .font(SIS.text(15))
            .foregroundStyle(agent ? SIS.ink : .white)
            .padding(.bottom, 6)
        }
      }
      if !tailText.isEmpty { words(tailText, last: true) }
    }
      .padding(.horizontal, 12)
      .padding(.vertical, 7)
      .background(fill, in: RoundedRectangle(cornerRadius: Self.radius, style: .continuous))
      .background(alignment: agent ? .bottomLeading : .bottomTrailing) {
        if tail {
          Tail().fill(fill).frame(width: 24, height: 18).scaleEffect(x: agent ? -1 : 1).offset(x: agent ? -6 : 6)
        }
      }
      .overlay {
        if ringed {
          RoundedRectangle(cornerRadius: Self.radius + 3, style: .continuous).stroke(SIS.ink, lineWidth: 2).padding(-3)
        }
      }
      .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: Self.radius, style: .continuous))
      .contextMenu { menu }
      .overlay(alignment: agent ? .topTrailing : .topLeading) {
        if !reactions.isEmpty {
          Badges(reactions: reactions, agent: agent, ink: ink).offset(x: agent ? 14 : -14, y: -19)
        }
      }
      .opacity(dim ? 0.5 : 1)
      .padding(.top, reactions.isEmpty ? 0 : 14)
      .offset(x: pull)
      .background(alignment: .leading) {
        if pull > 0 {
          Image(systemName: "arrowshape.turn.up.left.fill")
            .font(SIS.text(15))
            .foregroundStyle(pull >= Self.reach ? SIS.ink : SIS.ink3)
            .opacity(min(1, pull / Self.reach))
            .offset(x: min(pull, Self.reach) - 28)
        }
      }
      .gesture(JotPan(axis: .across, tall: 0, across: 2, yields: true, on: onReply != nil) { phase, _, by, _ in swiped(phase, by.x) })
      .sensoryFeedback(.impact(weight: .light), trigger: pull >= Self.reach) { _, now in now }
      .frame(maxWidth: .infinity, alignment: agent ? .leading : .trailing)
      .padding(agent ? .trailing : .leading, 64)
  }

  /// Sideways to the right, past `reach`: a reply. Up and down is the chat's scroll, from the first: a drag
  /// of SwiftUI's begins whichever way it goes, and a flick begun on a bubble never scrolled.
  private func swiped(_ phase: Jot.Phase, _ x: CGFloat) {
    guard phase == .end || phase == .cancel else {
      // Past the reach it pulls harder.
      return pull = x <= Self.reach ? max(0, x) : Self.reach + (x - Self.reach) / 4
    }
    if phase == .end, pull >= Self.reach { onReply?() }
    withAnimation(.spring(duration: 0.25)) { pull = 0 }
  }

  @ViewBuilder private func words(_ segment: String, last: Bool) -> some View {
    if agent {
      AgentWords(text: segment, marks: marks, more: last && detail?.isEmpty == false, paragraph: paragraph) { onRead?(whole) }
    } else {
      UserWords(text: segment, marks: marks) { onRead?(text) }
    }
  }

  /// A paragraph's long-press menu: the tapbacks on its words alone, theirs there chosen, and Copy.
  private var paragraph: ((String) -> AnyView)? {
    guard let onWords else { return nil }
    let marks = marks
    let ink = ink
    return { words in
      let was = marks.last { $0.mine && $0.text == words }?.reaction
      return AnyView(
        Group {
          TapbackMenu(mine: was, ink: ink) { r in onWords(words, r, was) }
          if let onQuote, !words.isEmpty, text.components(separatedBy: words).count == 2 {
            Button("Quote", systemImage: "quote.opening") { onQuote(words) }
          }
          if let onThread, !words.isEmpty, text.components(separatedBy: words).count == 2 {
            Button("Thread", systemImage: "text.bubble") { onThread(words) }
          }
          Button {
            UIPasteboard.general.string = words
          } label: {
            Label("Copy", systemImage: "doc.on.doc")
          }
          ShareLink(item: words)
        })
    }
  }

  @ViewBuilder private var menu: some View {
    if let onReact { TapbackMenu(mine: reactions.user, ink: ink, onReact: onReact, onEmoji: onEmoji) }
    if let time {
      Section([Self.when(time), model].compactMap { $0 }.joined(separator: " · ")) { keys }
    } else {
      keys
    }
  }

  @ViewBuilder private var keys: some View {
    if let onThread { Button("Thread", systemImage: "text.bubble") { onThread(nil) } }
    if let onReply { Button("Reply", systemImage: "arrowshape.turn.up.left", action: onReply) }
    Button {
      UIPasteboard.general.string = whole
    } label: {
      Label("Copy", systemImage: "doc.on.doc")
    }
    if let onEdit { Button("Edit", systemImage: "pencil", action: onEdit) }
    if let onUnsend { Button("Undo Send", systemImage: "arrow.uturn.backward", action: onUnsend) }
    if let onRemove, !removals.isEmpty {
      Section {
        ForEach(removals, id: \.id) { space in
          Button("Remove from \(space.name)", systemImage: "minus.circle") { onRemove(space.id) }
        }
      }
    }
  }

  /// When it was said, in its menu: "Today 9:12 PM".
  static func when(_ ms: Double) -> String { GapTime.label(ms) }
}

/// The user's words: plain, their bare addresses links (AutoLink), clamped to six lines; a tap
/// reads them whole (a link then opens from there).
private struct UserWords: View {
  let text: String
  let marks: [WordMark]
  let read: () -> Void
  @State private var full: CGFloat = 0
  @State private var shown: CGFloat = 0

  /// Its words, each address a link underlined in the words' white: kept by text, since finding
  /// the addresses (the system's data detector) cost each bubble milliseconds every time it drew.
  private var words: AttributedString {
    if let kept = Self.kept[text] { return kept }
    let string = Self.linked(text)
    Self.keep(text, string)
    return string
  }

  @MainActor private static var kept: [String: AttributedString] = [:]

  private static func keep(_ text: String, _ string: AttributedString) {
    if kept.count >= 2000 { kept.removeAll(keepingCapacity: true) }
    kept[text] = string
  }

  nonisolated private static func linked(_ text: String) -> AttributedString {
    var string = AutoLink.linked(AttributedString(text))
    for run in string.runs where run.link != nil {
      string[run.range].swiftUI.underlineStyle = Text.LineStyle(pattern: .solid, color: .white.opacity(0.7))
    }
    return string
  }

  /// Words linked ahead, off the main thread.
  static func warm(_ texts: [String]) {
    var seen = Set<String>()
    let todo = texts.filter { !$0.isEmpty && kept[$0] == nil && seen.insert($0).inserted }
    guard !todo.isEmpty else { return }
    Task.detached(priority: .userInitiated) {
      for chunk in stride(from: 0, to: todo.count, by: 12).map({ Array(todo[$0..<min($0 + 12, todo.count)]) }) {
        let made = chunk.map { ($0, UserWords.linked($0)) }
        await MainActor.run { for (text, string) in made where kept[text] == nil { keep(text, string) } }
      }
    }
  }

  /// Too short to reach six lines however narrow the bubble (about 30 characters a line): no need
  /// to lay its words out a second time, unclamped, to tell.
  private var short: Bool {
    text.count / 30 + text.reduce(0) { $1 == "\n" ? $0 + 1 : $0 } < 5
  }

  var body: some View { Perf.timed("UserWords") { timedBody } }

  @ViewBuilder private var timedBody: some View {
    let clamped = full > shown + 1
    (WordMark.texts([words], marks)[0] ?? Text(text))
      .font(SIS.text(15))
      .foregroundStyle(.white)
      .tint(.white)
      .lineLimit(6)
      .modifier(WordMark.Marked(on: !marks.isEmpty))
      .onGeometryChange(for: CGFloat.self, of: \.size.height) { shown = $0 }
      .background {
        if !short {
          Text(text).font(SIS.text(15)).fixedSize(horizontal: false, vertical: true).hidden()
            .onGeometryChange(for: CGFloat.self, of: \.size.height) { full = $0 }
        }
      }
      // Only while clamped: a tap otherwise is its links'.
      .gesture(TapGesture().onEnded(read), including: clamped ? .all : .subviews)
  }
}

/// Each space's latest lines, their words parsed and linked ahead off the main thread once a
/// snapshot is in, so opening a space draws its bubbles without parsing them first.
extension Brain {
  func readAhead() {
    var agent: [String] = []
    var user: [String] = []
    // The spaces last spoken in first, and only what opening one draws at once: past a cache's
    // worth, the first read were dropped again (on the phone, a first open still parsed its own).
    let recent = chats.filter { spaces[$0.key]?.archived != true }
      .sorted { ($0.value.lines.last?.time ?? 0) > ($1.value.lines.last?.time ?? 0) }
    for (_, chat) in recent {
      for line in chat.lines.suffix(12).reversed() where line.quiet == nil && line.widget == nil {
        if line.agent { agent.append(line.general) } else { user.append(line.general) }
      }
    }
    Markdown.warm(agent)
    UserWords.warm(user)
  }

  /// One chat's lines read ahead, the newest first.
  func readAhead(_ lines: [Line]) {
    let shown = lines.reversed().filter { $0.quiet == nil && $0.widget == nil }
    Markdown.warm(shown.filter(\.agent).map(\.general))
    UserWords.warm(shown.filter { !$0.agent }.map(\.general))
  }
}

/// The agent's words as Markdown: its detail, or past about 24 lines, opens from More.
private struct AgentWords: View {
  let text: String
  let marks: [WordMark]
  /// It has a detail.
  let more: Bool
  var paragraph: ((String) -> AnyView)?
  let read: () -> Void
  @State private var full: CGFloat = 0

  /// About 24 lines of words.
  private var most: CGFloat { 24 * 21 * SIS.scale }

  var body: some View { Perf.timed("AgentWords") { timedBody } }

  @ViewBuilder private var timedBody: some View {
    let clamped = full > most
    VStack(alignment: .leading, spacing: 2) {
      Markdown(text, fill: false, marks: marks, paragraph: paragraph)
        .fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: CGFloat.self, of: \.size.height) { full = $0 }
        .frame(maxHeight: clamped ? most : nil, alignment: .top)
        // Clipped only when clamped, so a badge on its first line shows over the bubble's edge.
        .clipShape(Rectangle().inset(by: clamped ? 0 : -40))
      if more || clamped {
        Button("More", action: read)
          .buttonStyle(.plain)
          .font(SIS.text(13, weight: .semibold))
          .frame(minHeight: 28)
      }
    }
    .foregroundStyle(SIS.ink)
  }
}

/// The tail, on a bubble's bottom corner: it fills the corner and curls out past the edge (on the
/// right; mirrored for the left).
nonisolated private struct Tail: Shape {
  func path(in r: CGRect) -> Path {
    let x = r.width / 24
    let y = r.height / 18
    let p = { (a: CGFloat, b: CGFloat) in CGPoint(x: r.minX + a * x, y: r.minY + b * y) }
    var path = Path()
    path.move(to: p(18, 0))
    path.addCurve(to: p(24, 18), control1: p(18, 9), control2: p(19, 14))
    path.addCurve(to: p(12, 15.5), control1: p(19, 18.5), control2: p(15, 17.5))
    path.addCurve(to: p(0, 18), control1: p(10, 17), control2: p(6, 18))
    path.addLine(to: p(0, 0))
    path.closeSubpath()
    return path
  }
}

extension Tapback {
  var name: String {
    switch self {
    case .love: "Love"
    case .like: "Like"
    case .dislike: "Dislike"
    case .laugh: "Haha"
    case .emphasize: "Emphasize"
    case .question: "Question"
    case .yes: "Yes"
    case .no: "No"
    }
  }

  /// Its color, iMessage's: the system color nearest each of Messages' own glyphs.
  var color: Color {
    switch self {
    case .love: Color(.systemPink)
    case .like, .dislike: Color(.systemOrange)
    case .laugh: Color(.systemCyan)
    case .emphasize, .no: Color(.systemRed)
    case .yes: Color(.systemGreen)
    case .question: Color(.systemPurple)
    }
  }

  /// Its animation in Messages, by its frames' name; nil for yes and no, which Messages hasn't.
  nonisolated fileprivate var frames: String? {
    switch self {
    case .love: "heart"
    case .like: "thumbsup"
    case .dislike: "thumbsdown"
    case .laugh: "haha-ENG"
    case .emphasize: "exclamation"
    case .question: "question"
    case .yes, .no: nil
    }
  }
}

/// iMessage's own tapbacks, as Messages draws them now: the last frame of each one's animation in
/// ChatKit's asset catalog, read from the phone's system, never shipped with the app. Yes and no,
/// which Messages hasn't, are the app's own (TapbackYes, TapbackNo), drawn as its glyphs are in a
/// frame the size of theirs. Nil where the system has none; TapbackGlyph draws its own then.
@MainActor
enum AppleTapbacks {
  /// The share of a frame an emoji's size takes, centred: its glyphs then stand as tall as emoji do.
  static let glyph: CGFloat = 0.55
  private static var held: [Tapback: UIImage?] = [:]

  static func image(_ t: Tapback) -> UIImage? {
    if let got = held[t] { return got }
    let made = load(t)
    held[t] = made
    return made
  }

  /// Each one's last frame, found off the main thread at launch: finding it reads a dozen images
  /// from ChatKit's catalog, which on the first chat opened held its first frame back. Which frame
  /// is last is kept for the system it was found on, so a later launch reads only that one.
  static func warm() {
    let system = ProcessInfo.processInfo.operatingSystemVersionString
    let key = "tapbackFrames"
    let known = UserDefaults.standard.dictionary(forKey: key) as? [String: Int] ?? [:]
    let fresh = UserDefaults.standard.string(forKey: key + "System") == system
    Task.detached(priority: .utility) {
      var found: [Tapback: UIImage?] = [:]
      var last: [String: Int] = [:]
      for t in Tapback.allCases {
        let (image, n) = lastFrame(t, known: fresh ? known[t.rawValue] : nil)
        found[t] = image
        if let n { last[t.rawValue] = n }
      }
      let all = found
      let frames = last
      await MainActor.run {
        for (t, image) in all where held[t] == nil { held[t] = image }
        UserDefaults.standard.set(frames, forKey: key)
        UserDefaults.standard.set(system, forKey: key + "System")
      }
    }
  }

  private static func load(_ t: Tapback) -> UIImage? { lastFrame(t, known: nil).image }

  /// The animation's last frame, and which it is: its frames run from `_000` up without a gap.
  /// `known`, the one last found on this system, is tried first.
  nonisolated private static func lastFrame(_ t: Tapback, known: Int?) -> (image: UIImage?, frame: Int?) {
    switch t {
    case .yes: return (UIImage(named: "TapbackYes"), nil)
    case .no: return (UIImage(named: "TapbackNo"), nil)
    default: break
    }
    let kit = URL(fileURLWithPath: Bundle(for: UIView.self).bundlePath)
    guard let bundle = Bundle(url: kit.deletingLastPathComponent().appendingPathComponent("ChatKit.framework")), let frames = t.frames
    else { return (nil, nil) }
    let frame = { (n: Int) in UIImage(named: String(format: "%@_%03d", frames, n), in: bundle, compatibleWith: nil) }
    if let known, let image = frame(known), frame(known + 1) == nil { return (image, known) }
    guard frame(0) != nil else { return (nil, nil) }
    var (have, missing) = (0, 1)
    while frame(missing) != nil {
      have = missing
      missing *= 2
      if missing > 4096 { return (nil, nil) }
    }
    while missing - have > 1 {
      let mid = (have + missing) / 2
      if frame(mid) != nil { have = mid } else { missing = mid }
    }
    return (frame(have), have)
  }
}

extension Reaction {
  /// A tapback's name, or the emoji itself.
  var name: String { tapback?.name ?? rawValue }
}

/// A tapback's glyph, `size` points across, as tall as an emoji there: Messages' own, else drawn
/// here in its color.
struct TapbackGlyph: View {
  let reaction: Reaction
  var size: CGFloat = 14

  var body: some View { Perf.timed("TapbackGlyph") { timedBody } }

  @ViewBuilder private var timedBody: some View {
    if let t = reaction.tapback, let image = AppleTapbacks.image(t) {
      let side = size * 0.9 / AppleTapbacks.glyph
      Image(uiImage: image)
        .resizable()
        .frame(width: side, height: side)
        .frame(width: size, height: size)
    } else {
      drawn
    }
  }

  private var drawn: some View {
    Group {
      switch reaction.tapback {
      case nil: Text(reaction.rawValue).font(.system(size: size * 0.9))
      case .love: Image(systemName: "heart.fill").font(.system(size: size * 0.82, weight: .bold))
      case .like: Image(systemName: "hand.thumbsup.fill").font(.system(size: size * 0.82, weight: .bold))
      case .dislike: Image(systemName: "hand.thumbsdown.fill").font(.system(size: size * 0.82, weight: .bold))
      case .laugh:
        VStack(spacing: -size * 0.12) {
          Text("HA")
          Text("HA")
        }
        .font(.system(size: size * 0.4, weight: .black))
      case .emphasize: Text("!!").font(.system(size: size * 0.8, weight: .black)).tracking(-size * 0.06)
      case .question: Text("?").font(.system(size: size * 0.8, weight: .black))
      case .yes: Image(systemName: "checkmark").font(.system(size: size * 0.78, weight: .black))
      case .no: Image(systemName: "xmark").font(.system(size: size * 0.72, weight: .black))
      }
    }
    .foregroundStyle(reaction.tapback?.color ?? SIS.ink)
    .frame(width: size, height: size)
  }
}

/// The reactions on a bubble, on its top corner away from its side, each in the bubble's gray with
/// its glyph in color: the user's ringed in their ink, the agent's in the page.
/// The tapbacks as a long-press menu's palette, the user's own chosen, then any emoji.
struct TapbackMenu: View {
  let mine: Reaction?
  let ink: Color
  let onReact: (Reaction) -> Void
  var onEmoji: (() -> Void)?
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    // Two rows of four, spread across the menu: a palette scrolls past six, which hid yes and no.
    row(Reaction.allCases.prefix(4))
    row(Reaction.allCases.dropFirst(4))
    if let onEmoji {
      Button("Emoji", systemImage: "face.smiling", action: onEmoji)
        .menuActionDismissBehavior(.enabled)
    }
  }

  private func row(_ reactions: ArraySlice<Reaction>) -> some View {
    ControlGroup {
      ForEach(reactions, id: \.self) { r in
        Button {
          onReact(r)
        } label: {
          Label {
            Text(r.name)
          } icon: {
            Tapbacks.image(r, chosen: mine == r, ink: ink, scheme: scheme)
          }
        }
        // Each palette entry commits a single choice, including removing the current one.
        .menuActionDismissBehavior(.enabled)
      }
    }
    .controlGroupStyle(.palette)
  }
}

struct Badges: View {
  let reactions: Reactions
  /// The bubble is the agent's.
  let agent: Bool
  let ink: Color

  var body: some View { Perf.timed("Badges") { timedBody } }

  @ViewBuilder private var timedBody: some View {
    // Stacked as iMessage stacks them, the user's over the agent's, so a pair stays within a short
    // bubble.
    HStack(spacing: -8) {
      if agent {
        if let r = reactions.agent { badge(r, mine: false) }
        if let r = reactions.user { badge(r, mine: true) }
      } else {
        if let r = reactions.user { badge(r, mine: true) }
        if let r = reactions.agent { badge(r, mine: false) }
      }
    }
  }

  private func badge(_ r: Reaction, mine: Bool) -> some View {
    TapbackGlyph(reaction: r, size: 15)
      .frame(width: 28, height: 28)
      .background(SIS.bubble, in: Circle())
      .padding(2)
      .background(mine ? ink : SIS.paper, in: Circle())
      .zIndex(mine ? 1 : 0)
      .accessibilityElement()
      .accessibilityLabel(r.name)
  }
}

/// The tapbacks as the long-press menu's palette draws them, each in its color: the user's own
/// one on their ink's tint.
@MainActor
enum Tapbacks {
  private static var held: [String: UIImage] = [:]

  static func image(_ r: Reaction, chosen: Bool, ink: Color, scheme: ColorScheme) -> Image {
    let key = "\(r.rawValue):\(chosen):\(scheme):\(ink.description)"
    if let got = held[key] { return Image(uiImage: got) }
    let view = TapbackGlyph(reaction: r, size: 22)
      .frame(width: 32, height: 32)
      .background(chosen ? ink.opacity(0.25) : Color.clear, in: Circle())
      .environment(\.colorScheme, scheme)
    let renderer = ImageRenderer(content: view)
    renderer.scale = 3
    let made = renderer.uiImage?.withRenderingMode(.alwaysOriginal) ?? UIImage()
    held[key] = made
    return Image(uiImage: made)
  }
}

/// What a bubble replies to, as it shows: words of a message, or an ask by its title and space.
struct ReplyInset: Hashable {
  let reply: Reply
  var name = ""
  var space = ""
}

/// One of a bubble's replies, inset darker at its top: a quote's words (or a message's excerpt) beside a bar, or an ask's
/// hand, title and space. A tap goes to it (desktop's said-replies.tsx ReplyInsets).
private struct InsetRow: View {
  let inset: ReplyInset
  /// The bubble is the user's.
  let right: Bool
  let go: () -> Void

  var body: some View { Perf.timed("InsetRow") { timedBody } }

  @ViewBuilder private var timedBody: some View {
    Button(action: go) {
      Group {
        switch inset.reply {
        case .quote(_, let text, _, _, _), .message(_, let text, _, _):
          Text(text)
            .lineLimit(3)
            .multilineTextAlignment(.leading)
            .padding(.leading, 8)
            .overlay(alignment: .leading) {
              Rectangle().fill(right ? Color.white.opacity(0.6) : SIS.ink3).frame(width: 2)
            }
        case .ask:
          HStack(spacing: 6) {
            Hand(size: 12)
            Text(inset.name).lineLimit(1)
            if !inset.space.isEmpty { Text(inset.space).lineLimit(1).opacity(0.7).layoutPriority(-1) }
          }
        }
      }
      .font(SIS.text(13))
      .foregroundStyle(right ? Color.white.opacity(0.9) : SIS.ink2)
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(right ? Color.black.opacity(0.2) : SIS.ink.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
    .buttonStyle(.plain)
  }
}

/// A row that stretches to the bubble's width rather than setting it.
nonisolated private struct Stretched: LayoutValueKey {
  static let defaultValue = false
}

/// A bubble's insets above its words, the bubble as wide as the widest of them (each inset at its
/// natural width) and the insets stretched across it.
private struct InsetStack: Layout {
  /// Each measure, kept for as long as the subviews are the same (SwiftUI makes a new cache when
  /// they change): a bubble was measured three times a pass, its words laid out each time.
  struct Cache {
    var widest: [CGFloat?: CGFloat] = [:]
    var heights: [CGFloat: [CGFloat]] = [:]
  }

  func makeCache(subviews: Subviews) -> Cache { Cache() }

  func updateCache(_ cache: inout Cache, subviews: Subviews) { cache = Cache() }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
    Perf.timed("InsetStack.size") { measure(proposal, subviews, &cache) }
  }

  private func measure(_ proposal: ProposedViewSize, _ subviews: Subviews, _ cache: inout Cache) -> CGSize {
    // Words alone, no insets: measured once, its width and height together (the two passes below
    // laid a bubble's words out twice, the larger share of a scroll's stalled frames).
    if subviews.count == 1, !subviews[0][Stretched.self] {
      if let kept = cache.widest[proposal.width], let height = cache.heights[kept]?.first { return CGSize(width: kept, height: height) }
      let size = subviews[0].sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
      cache.widest[proposal.width] = size.width
      cache.heights[size.width] = [size.height]
      return size
    }
    let width = widest(proposal, subviews, &cache)
    let height = heights(width, subviews, &cache).reduce(0, +)
    return CGSize(width: width, height: height)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
    var y = bounds.minY
    for (s, height) in zip(subviews, heights(bounds.width, subviews, &cache)) {
      s.place(at: CGPoint(x: bounds.minX, y: y), proposal: ProposedViewSize(width: bounds.width, height: height))
      y += height
    }
  }

  private func heights(_ width: CGFloat, _ subviews: Subviews, _ cache: inout Cache) -> [CGFloat] {
    if let kept = cache.heights[width] { return kept }
    let made = subviews.map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)).height }
    cache.heights[width] = made
    return made
  }

  private func widest(_ proposal: ProposedViewSize, _ subviews: Subviews, _ cache: inout Cache) -> CGFloat {
    if let kept = cache.widest[proposal.width] { return kept }
    let most = proposal.width ?? .infinity
    let made =
      subviews.map { s in
        s[Stretched.self]
          ? min(s.sizeThatFits(.unspecified).width, most)
          : s.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil)).width
      }.max() ?? 0
    cache.widest[proposal.width] = made
    return made
  }
}

/// The agent at work on its answer, as iMessage's typing bubble: three dots, lit in turn.
struct Typing: View {
  var body: some View {
    TimelineView(.periodic(from: .now, by: 0.4)) { t in
      let lit = Int(t.date.timeIntervalSinceReferenceDate / 0.4) % 3
      HStack(spacing: 4) {
        ForEach(0..<3, id: \.self) { i in
          Circle().fill(i == lit ? SIS.ink2 : SIS.ink3).frame(width: 8, height: 8)
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 12)
      .background(SIS.bubble, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
      .background(alignment: .bottomLeading) {
        Tail().fill(SIS.bubble).frame(width: 24, height: 18).scaleEffect(x: -1).offset(x: -6)
      }
    }
    .accessibilityLabel("Typing")
  }
}
