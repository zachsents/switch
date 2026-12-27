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

/// What was said and done in a piece of work, kept to its latest while it's there, as a chat is.
private struct Transcript: View {
  let phone: Phone
  let id: String
  let ink: Color
  @State private var scroller = Scroller<Int>()

  /// Whether the core's to be asked for more of it: little's left above what's in view, or there's none of it to show.
  private func wants(_ all: [Block]) -> Bool {
    phone.brain.thread(id)?.more != false && (all.isEmpty ? phone.brain.ready : scroller.nearTop)
  }

  var body: some View {
    let brain = phone.brain
    let t = brain.thread(id)
    let all = Block.of(t?.items ?? [])
    // The oldest it holds waits for the ones before it: a run of steps may go on from there.
    let blocks = t?.more == true && all.count > 1 ? Array(all.dropFirst()) : all
    Reel(rows: blocks, scroller: scroller, margins: EdgeInsets(top: 4, leading: SIS.inset, bottom: 16, trailing: SIS.inset), about: \.about) { b in
      block(b).frame(maxWidth: .infinity, alignment: .leading).padding(.top, 12)
    } foot: {
      if let t { foot(t) }
    }
    .scrollDismissesKeyboard(.interactively)
    // Older ones, before they're scrolled up to; refused, asked for again, less and less often.
    .task(id: wants(all) ? all.first?.id ?? 0 : nil) {
      var wait = 1
      while !Task.isCancelled, wants(Block.of(brain.thread(id)?.items ?? [])) {
        phone.olderItems(id)
        try? await Task.sleep(for: .seconds(wait))
        wait = min(wait * 2, 30)
      }
    }
  }

  @ViewBuilder private func block(_ b: Block) -> some View {
    switch b.kind {
    case .item(let item):
      if item.kind == .text {
        Said(agent: true, ink: ink, text: item.text)
      } else if (item.kind == .user || item.kind == .steer) && !item.text.isEmpty {
        Said(agent: false, ink: ink, text: item.text)
      }
    case .steps(let tools):
      StepsView(tools: tools, results: b.results, apps: phone.brain.appNames) { phone.wholeItems(id, $0) }
    }
  }

  @ViewBuilder private func foot(_ t: ThreadRow) -> some View {
    let streaming = phone.brain.streaming(id)
    if !streaming.isEmpty { Said(agent: true, ink: ink, text: streaming).padding(.top, 12) }
    if ["failed", "limited", "interrupted"].contains(t.status) {
      HStack(spacing: 8) {
        Stop(size: 12)
        Text(t.result)
        TurnKey(phone: phone, thread: t.id, running: false)
      }
      .font(SIS.text(13))
      .foregroundStyle(SIS.ink)
      .padding(.top, 12)
    }
    if t.status == "running" {
      HStack(spacing: 8) {
        Runner(size: 12)
        Text(Step.live(t, apps: phone.brain.appNames))
        TurnKey(phone: phone, thread: t.id, running: true)
      }
      .font(SIS.text(13))
      .foregroundStyle(SIS.ink2)
      .padding(.top, 12)
    }
  }
}

/// Consecutive tool calls as one block of steps, with what came of each.
private struct Block: Identifiable, Equatable {
  enum Kind: Equatable {
    case item(Item)
    case steps([Item])
  }

  let id: Int
  var kind: Kind
  /// By their calls' ids.
  var results: [String: Item] = [:]

  /// About how tall it'll be, till it's been drawn.
  var about: CGFloat {
    switch kind {
    case .item(let item): item.text.isEmpty ? 12 : CGFloat(26 + min(24, item.text.utf8.count / 38 + 1) * 20)
    case .steps(let tools): CGFloat(34 + tools.count * 22)
    }
  }

  static func of(_ items: [Item]) -> [Block] {
    var out: [Block] = []
    let results = resultsOf(items)
    for item in items {
      if item.kind == .tool || item.kind == .result {
        // An answer's with its call, wherever that is.
        guard item.kind == .tool else { continue }
        if case .steps(var tools)? = out.last?.kind {
          tools.append(item)
          out[out.count - 1].kind = .steps(tools)
        } else {
          out.append(Block(id: item.seq, kind: .steps([item])))
        }
        out[out.count - 1].results[item.call] = results[item.call]
      } else {
        out.append(Block(id: item.seq, kind: .item(item)))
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
