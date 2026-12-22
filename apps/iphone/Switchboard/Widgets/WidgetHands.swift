#if DEBUG
  import SwiftUI
  import os

  /// The system's slider bare, under a clear mask and faint: which of them a finger still moves.
  private struct SliderProbe: View {
    let moved: (String) -> Void
    @State private var at = [0.5, 0.5, 0.5]

    var body: some View {
      VStack(spacing: 30) {
        slider(0, "bare")
        slider(1, "masked").mask(Color.clear)
        slider(2, "faint").unpainted()
      }
      .padding(20)
    }

    private func slider(_ i: Int, _ name: String) -> some View {
      Slider(value: $at[i]) { now in if !now { moved("\(name) moved") } }.accessibilityIdentifier(name)
    }
  }

  /// Leaves word for the Mac this simulator is on, in a file it watches for, once the main thread has done nothing
  /// for a second and a half, so the Mac samples it while it's at that. Says too whether tasks still ran.
  nonisolated private enum Stalls {
    private static let beats = OSAllocatedUnfairLock(initialState: (main: Date(), task: Date()))
    private static let began: Void = {
      let main = Timer(timeInterval: 0.1, repeats: true) { _ in beats.withLock { $0.main = Date() } }
      RunLoop.main.add(main, forMode: .common)
      Task.detached {
        while true {
          beats.withLock { $0.task = Date() }
          try? await Task.sleep(for: .milliseconds(100))
        }
      }
      Thread.detachNewThread {
        var told = false
        while true {
          Thread.sleep(forTimeInterval: 0.1)
          let (main, task) = beats.withLock { (-$0.main.timeIntervalSinceNow, -$0.task.timeIntervalSinceNow) }
          if max(main, task) > 1.5, !told {
            try? String(format: "main thread stopped %.2f s, tasks %.2f s", main, task).write(toFile: "/tmp/switch-stalled", atomically: true, encoding: .utf8)
          }
          told = max(main, task) > 1.5
        }
      }
    }()
    static func watch() { began }
  }

  /// A tree of the engine's on screen with no engine behind it, and every event its hands send listed
  /// over it: what the UI tests touch. `WIDGET_HANDS` in the environment is the tree's JSON, or
  /// `sample` for the shared one of every part; a list is the core's messages, with the engine behind them,
  /// or today's parts' when they've no catalog of Jot's.
  struct WidgetHands: View {
    static let tree = ProcessInfo.processInfo.environment["WIDGET_HANDS"]
    private static let old = tree?.hasPrefix("[") == true && tree?.contains("jotui.") == false
    private static let whole = ProcessInfo.processInfo.environment["WIDGET_WHOLE"] != nil
    /// A core that answers: what `WIDGET_CORE` has under the longest start of the path asked for.
    private static let core = ProcessInfo.processInfo.environment["WIDGET_CORE"].flatMap { JSON.parse($0) }
    @State private var widget: DrawnWidget?
    @State private var heard: [String] = []
    private static let began = Date()
    private static var now: String { String(format: "@%.2f", Date().timeIntervalSince(began)) }
    /// A field that's none of the widget's: a chat's box.
    @State private var outside = ""

    /// The app's own widgets, asked of that core.
    private func answer(_ core: JSON) async {
      let widgets = Phone.shared.widgets
      widgets.attach(
        brain: Brain(),
        get: { path in
          heard.append("asked \(path) \(Self.now)")
          return core.object.filter { path.hasPrefix($0.key) }.max { $0.key.count < $1.key.count }?.value.data
        },
        post: { path, body in
          heard.append("told \(path) \(String(decoding: body, as: UTF8.self)) \(Self.now)")
          return Data(#"{"content":[]}"#.utf8)
        }, watch: { _ in })
      await widgets.list()
    }

    /// Who has the keys, and which popups are open: what a picture of a failure can't say.
    private var state: String {
      let window = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
      let keys = window.flatMap { Ears.Ear.first(in: $0) }.map { String("\(type(of: $0))".prefix(40)) } ?? "nobody"
      func open(_ node: JotNode) -> [String] {
        var ids = node.kids.flatMap(open)
        if case .popup(let popup) = node.own.part, popup.open { ids.append("\(node.id) of \(node.kids.count)") }
        return ids
      }
      return "keys: \(keys); open: \(widget?.root.map(open)?.joined(separator: ", ") ?? "")"
    }

    var body: some View {
      VStack(alignment: .leading, spacing: 0) {
        Text(heard.suffix(400).joined(separator: "\n"))
          .font(.system(size: 9)).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading).frame(height: 60).clipped()
          .accessibilityIdentifier("heard")
          .accessibilityLabel(heard.suffix(400).joined(separator: "\n"))
        TextField("outside", text: $outside).accessibilityIdentifier("outside").frame(height: 30)
        Button("Clear") { heard = [] }.accessibilityIdentifier("clear").frame(height: 30)
        ScrollView {
          VStack(spacing: 0) {
            if Self.tree == "probe" { SliderProbe { heard.append("\($0) \(Self.now)") } }
            if Self.old { OldPicture(messages: JSON.parse(Data((Self.tree ?? "").utf8))?.array ?? [], column: true) }
            if let widget { JotSurface(widget: widget, spot: Self.whole ? .window : .chat) }
            // A chat's worth under it, so the page scrolls.
            Color.clear.frame(height: 900)
            Text("End").accessibilityIdentifier("end")
          }
        }
      }
      .background(SIS.paper)
      .preferredColorScheme(.dark)
      .task {
        // Says when nothing ran for a while: a slow machine, not a finger that wasn't felt.
        var last = Date()
        var was = ""
        while !Task.isCancelled {
          let now = state
          if now != was { heard.append("(\(now)) \(Self.now)") }
          was = now
          try? await Task.sleep(for: .milliseconds(100))
          let gap = Date().timeIntervalSince(last)
          if gap > 0.6 { heard.append(String(format: "(stalled %.2f) ", gap) + Self.now) }
          last = Date()
        }
      }
      .onAppear {
        Stalls.watch()
        Ears.Ear.pressed = { heard.append("(ear: \($0)) \(Self.now)") }
        guard widget == nil, Self.tree != "probe", !Self.old else { return }
        if let tree = Self.tree, tree.hasPrefix("[") {
          let made = DrawnWidget(key: "hands/widget", env: Jot.Env(me: "hands"))
          made.heard = { view, event in heard.append("\(view) \(event.json.text) \(Self.now)") }
          made.load(Data(tree.utf8))
          if let core = Self.core {
            Task {
              await answer(core)
              widget = made
            }
          } else {
            widget = made
          }
          return
        }
        do {
          let tree = Self.tree == "sample" ? try JotEngine.sample(opened: false) : try JSONDecoder().decode(Jot.View.self, from: Data((Self.tree ?? "").utf8))
          let made = DrawnWidget(sample: tree)
          made.heard = { view, event in heard.append("\(view) \(event.json.text) \(Self.now)") }
          widget = made
        } catch { heard.append("unreadable: \(error)") }
      }
    }
  }
#endif
