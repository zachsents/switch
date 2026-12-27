import SwiftUI

/// A piece of work opened: its transcript, live, and the box steers it while it runs. A run of
/// tool calls folds into one line of steps, opened with a tap. A task keeping a feed of updates
/// opens on it (TaskFeed.swift), its steps a tab away.
struct ThreadView: View {
  let phone: Phone
  let id: String
  @State private var error: String?
  @State private var steps = false
  @State private var position = ScrollPosition(edge: .bottom)
  /// Kept at its end, till it's scrolled away from there.
  @State private var following = true
  /// The user is moving it.
  @State private var touched = false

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
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 12) {
            if let t {
              if t.more || !t.loaded {
                Color.clear.frame(height: 1).onAppear { phone.olderItems(id) }
              }
              let results = resultsOf(t.items)
              ForEach(Block.of(t.items)) { b in
                switch b.kind {
                case .item(let item):
                  if item.kind == .text {
                    Said(agent: true, ink: ink, text: item.text)
                  } else if (item.kind == .user || item.kind == .steer) && !item.text.isEmpty {
                    Said(agent: false, ink: ink, text: item.text)
                  }
                case .steps(let tools):
                  StepsView(tools: tools, results: results, apps: brain.appNames) { phone.wholeItems(id, $0) }
                }
              }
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
              if running {
                HStack(spacing: 8) {
                  Runner(size: 12)
                  Text(Step.live(t, apps: brain.appNames))
                  TurnKey(phone: phone, thread: t.id, running: true)
                }
                .font(SIS.text(13))
                .foregroundStyle(SIS.ink2)
              }
            }
            Color.clear.frame(height: 1).id("end")
          }
          .padding(.horizontal, SIS.inset)
          .padding(.vertical, 16)
        }
        .scrollPosition($position)
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
        .onScrollPhaseChange { _, now in touched = now == .tracking || now == .interacting || now == .decelerating }
        .onScrollGeometryChange(for: Bool.self) { g in
          g.visibleRect.maxY >= g.contentSize.height - 24
        } action: { _, end in
          if touched { following = end }
        }
        // Its transcript may come in while the page still slides in, when the anchor alone leaves it
        // where it was: past its end, on nothing. The chat keeps to its end the same way.
        .onScrollGeometryChange(for: CGFloat.self) { g in
          g.contentSize.height
        } action: { _, _ in
          if following, !touched { position.scrollTo(edge: .bottom) }
        }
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

/// Consecutive tool calls as one block of steps; their results are found by id.
private struct Block: Identifiable {
  enum Kind {
    case item(Item)
    case steps([Item])
  }

  let id: Int
  var kind: Kind

  static func of(_ items: [Item]) -> [Block] {
    var out: [Block] = []
    for item in items {
      if item.kind == .tool || item.kind == .result {
        if case .steps(var tools)? = out.last?.kind {
          if item.kind == .tool { tools.append(item) }
          out[out.count - 1].kind = .steps(tools)
        } else {
          out.append(Block(id: item.seq, kind: .steps(item.kind == .tool ? [item] : [])))
        }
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
