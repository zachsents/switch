#if DEBUG
  import SwiftUI

  /// A tree of the engine's on screen with no engine behind it, and every event its hands send listed
  /// over it: what the UI tests touch. `WIDGET_HANDS` in the environment is the tree's JSON, or
  /// `sample` for the shared one of every part; a list is the core's messages, with the engine behind them.
  struct WidgetHands: View {
    static let tree = ProcessInfo.processInfo.environment["WIDGET_HANDS"]
    private static let whole = ProcessInfo.processInfo.environment["WIDGET_WHOLE"] != nil
    @State private var widget: DrawnWidget?
    @State private var heard: [String] = []
    /// A field that's none of the widget's: a chat's box.
    @State private var outside = ""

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
            if let widget { JotSurface(widget: widget, spot: Self.whole ? .window : .chat) }
            // A chat's worth under it, so the page scrolls.
            Color.clear.frame(height: 900)
            Text("End").accessibilityIdentifier("end")
          }
        }
      }
      .background(SIS.paper)
      .preferredColorScheme(.dark)
      .onAppear {
        guard widget == nil else { return }
        if let tree = Self.tree, tree.hasPrefix("[") {
          let made = DrawnWidget(key: "hands/widget", env: Jot.Env(me: "hands"))
          made.load(Data(tree.utf8))
          widget = made
          return
        }
        do {
          let tree = Self.tree == "sample" ? try JotEngine.sample(opened: false) : try JSONDecoder().decode(Jot.View.self, from: Data((Self.tree ?? "").utf8))
          let made = DrawnWidget(sample: tree)
          made.heard = { view, event in heard.append("\(view) \(event.json.text)") }
          widget = made
        } catch { heard.append("unreadable: \(error)") }
      }
    }
  }
#endif
