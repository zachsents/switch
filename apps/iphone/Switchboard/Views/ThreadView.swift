import SwiftUI

/// A piece of work opened: its transcript, live, and the box steers it while it runs. A run of
/// tool calls folds into one line of steps, opened with a tap. A task keeping a feed of updates
/// opens on it (TaskFeed.swift), its steps a tab away.
struct ThreadView: View {
  let phone: Phone
  let id: String
  @State private var error: String?
  @State private var steps = false

  private var brain: Brain { phone.brain }

  var body: some View {
    let t = brain.thread(id)
    let space = t.map(brain.spaceOf) ?? HOME
    let ink = space == HOME ? SIS.own : brain.station(space).ink
    let running = t?.status == "running"
    let posts = t?.updates == true ? t?.posts ?? [] : []
    VStack(spacing: 0) {
      Down(phone: phone)
      if !posts.isEmpty {
        Tabs(steps: $steps)
      }
      if !posts.isEmpty && !steps {
        TaskFeed(phone: phone, posts: posts)
      } else {
        Transcript(phone: phone, id: id, ink: ink)
      }
      if running {
        Box(placeholder: "Steer", place: "thread:\(id)", error: error) { words, _, _ in
          error = nil
          Task {
            do {
              try await phone.steer(id, words)
            } catch {
              self.error = error.localizedDescription
            }
          }
        }
      }
    }
    .background(SIS.paper)
    .navigationTitle(t?.title ?? "")
    .navigationBarTitleDisplayMode(.inline)
    .toolbarBackground(SIS.band, for: .navigationBar)
    .toolbarBackground(.visible, for: .navigationBar)
    .toolbarColorScheme(.dark, for: .navigationBar)
    .toolbar {
      ToolbarItem(placement: .principal) {
        HStack(spacing: 8) {
          let st = brain.station(space)
          Ring(code: st.code, ink: space == HOME ? SIS.bandInk : st.ink, size: 20, fill: SIS.band, type: SIS.bandInk, home: space == HOME)
          Text(t?.title ?? "").font(SIS.text(15, weight: .semibold)).foregroundStyle(SIS.bandInk).lineLimit(1)
          if running { Runner(size: 14) }
        }
      }
      ToolbarItem(placement: .topBarTrailing) {
        Button {
          phone.finding = true
        } label: {
          Image(systemName: "magnifyingglass")
        }
        .accessibilityLabel("Find")
      }
      if let t, t.parent != nil {
        ToolbarItem(placement: .topBarTrailing) {
          Menu {
            Toggle("Updates", isOn: Binding(get: { t.updates }, set: { phone.setUpdates(t.id, $0) }))
          } label: {
            Image(systemName: "ellipsis")
          }
          .accessibilityLabel("More")
        }
      }
    }
    .modifier(Seen(phone: phone, surface: "thread", item: id))
    .onAppear { phone.latestItems(id) }
  }
}

/// What was said and done in a piece of work, kept to its latest as a chat is (ChatPane). It draws its
/// latest blocks, as many as reach half a screen above what's in view, and more as it's scrolled up to
/// them. A plain stack, each block at its own height: a lazy one goes by a guess at those it hasn't
/// made, and as a page came in it could be left past its end, on nothing.
private struct Transcript: View {
  let phone: Phone
  let id: String
  let ink: Color
  /// Kept at its end, till it's scrolled away from there.
  @State private var following = true
  /// The user is moving it.
  @State private var touched = false
  @State private var atEnd = true
  /// How many of its latest blocks it draws, and the last there was as it was scrolled away from:
  /// those that come after it are drawn besides, in place of none.
  @State private var window = 0
  @State private var left: Int?
  /// Half a screen or less is left above what's in view.
  @State private var nearTop = true
  /// The first drawn when more were let in above it, until they're in: what's in view stays where it
  /// is meanwhile.
  @State private var growing: Int?

  /// Let in at a time, a frame of their own each.
  private static let few = 4

  /// What letting more in waits on: how many it draws, whether they're wanted, and what it holds.
  private struct Growth: Equatable {
    let window: Int
    let nearTop: Bool
    let held: Bool
    let oldest: Int?
  }

  var body: some View {
    let brain = phone.brain
    let t = brain.thread(id)
    let all = Block.of(t?.items ?? [])
    let drawn = all.suffix(window + since(all))
    let held = drawn.count < all.count
    let results = resultsOf(t?.items ?? [])
    ScrollView {
      VStack(alignment: .leading, spacing: 12) {
        ForEach(drawn) { b in
          switch b.kind {
          case .words(let text, let agent): Said(agent: agent, ink: ink, text: text)
          case .steps(let tools): StepsView(tools: tools, results: results, apps: brain.appNames) { phone.wholeItems(id, $0) }
          }
        }
        if let t {
          let streaming = brain.streaming(id)
          if !streaming.isEmpty { Said(agent: true, ink: ink, text: streaming) }
          if ["failed", "limited", "interrupted"].contains(t.status) {
            HStack(spacing: 8) {
              Stop(size: 12)
              Text(t.result)
              TurnKey(phone: phone, thread: t.id, running: false)
            }
            .font(SIS.text(13))
            .foregroundStyle(SIS.ink)
          }
          if t.status == "running" {
            HStack(spacing: 8) {
              Runner(size: 12)
              Text(Step.live(t, apps: brain.appNames))
              TurnKey(phone: phone, thread: t.id, running: true)
            }
            .font(SIS.text(13))
            .foregroundStyle(SIS.ink2)
          }
        }
        Color.clear.frame(height: 1)
      }
      .padding(.horizontal, SIS.inset)
      .padding(.vertical, 16)
    }
    .defaultScrollAnchor(.bottom)
    .defaultScrollAnchor(following || growing != nil ? .bottom : .top, for: .sizeChanges)
    .scrollDismissesKeyboard(.interactively)
    .onScrollPhaseChange { _, now in
      let moving = now == .tracking || now == .interacting || now == .decelerating
      if touched, !moving { follow(atEnd, all) }
      touched = moving
    }
    .onScrollGeometryChange(for: Bool.self) { g in
      g.visibleRect.maxY >= g.contentSize.height - 16
    } action: { _, end in
      atEnd = end
      if touched { follow(end, all) }
    }
    .onScrollGeometryChange(for: Bool.self) { g in
      g.visibleRect.minY < g.containerSize.height / 2
    } action: { _, near in
      nearTop = near
    }
    .onScrollGeometryChange(for: CGFloat.self) { g in
      g.contentSize.height
    } action: { _, _ in
      if let was = growing, drawn.first?.id != was { growing = nil }
    }
    .onChange(of: [all.first?.id ?? 0, all.last?.id ?? 0]) { was, now in
      // More than a page of it was missed, and none of what was drawn is there: at its end, as it opened.
      if now[0] > was[1] { (window, following, left) = (min(window, Self.few), true, nil) }
    }
    .task(id: Growth(window: window, nearTop: nearTop, held: held, oldest: all.first?.id)) {
      guard nearTop, held || t?.more != false else { return }
      await Frames.pass()
      guard !Task.isCancelled else { return }
      if held {
        growing = drawn.first?.id
        window += touched ? Self.few / 2 : Self.few
      } else {
        phone.olderItems(id)
      }
    }
  }

  /// How many came in after it was scrolled away from its end.
  private func since(_ all: [Block]) -> Int { left.map { at in all.count { $0.id > at } } ?? 0 }

  private func follow(_ end: Bool, _ all: [Block]) {
    guard end != following else { return }
    window += since(all)
    (following, left) = (end, end ? nil : all.last?.id)
  }
}

/// What's drawn of a transcript, a part each: its words, and consecutive tool calls as one block of
/// steps (their results are found by id). A wake draws nothing, and is none.
private struct Block: Identifiable {
  enum Kind {
    case words(String, agent: Bool)
    case steps([Item])
  }

  let id: Int
  var kind: Kind

  static func of(_ items: [Item]) -> [Block] {
    var out: [Block] = []
    for item in items {
      switch item.kind {
      case .text: out.append(Block(id: item.seq, kind: .words(item.text, agent: true)))
      case .user, .steer: if !item.text.isEmpty { out.append(Block(id: item.seq, kind: .words(item.text, agent: false))) }
      case .wake: break
      case .tool, .result:
        if case .steps(var tools)? = out.last?.kind {
          if item.kind == .tool { tools.append(item) }
          out[out.count - 1].kind = .steps(tools)
        } else {
          out.append(Block(id: item.seq, kind: .steps(item.kind == .tool ? [item] : [])))
        }
      }
    }
    return out
  }
}

/// Updates or Steps, over a task's page that keeps a feed: the chosen one's words in ink on a heavy
/// rule, the other's dim.
private struct Tabs: View {
  @Binding var steps: Bool

  var body: some View {
    HStack(spacing: 0) {
      tab("Updates", on: !steps) { steps = false }
      tab("Steps", on: steps) { steps = true }
    }
    .overlay(alignment: .bottom) { Rectangle().fill(SIS.hair).frame(height: SIS.hairWidth) }
  }

  private func tab(_ label: String, on: Bool, _ pick: @escaping () -> Void) -> some View {
    Button(action: pick) {
      Text(label)
        .font(SIS.text(13, weight: .semibold))
        .foregroundStyle(on ? SIS.ink : SIS.ink3)
        .frame(maxWidth: .infinity)
        .frame(height: 36)
        .overlay(alignment: .bottom) { Rectangle().fill(on ? SIS.heavy : .clear).frame(height: SIS.heavyWidth) }
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(on ? .isSelected : [])
  }
}
