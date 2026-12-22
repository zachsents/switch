import A2UICore
import A2UISwiftUI
import SwiftUI

/// A space's widgets, down the board: each fills its cell, rules between. An MCP App whose widget
/// keeps a ratio fills its cell's width at it; any other sits square.
struct WidgetsView: View {
  let phone: Phone
  let placed: [Placement]
  var first = false

  var body: some View {
    let host = phone.widgets
    let shown = placed.compactMap { w in host.surface(w).map { (w, $0) } }
    if !shown.isEmpty {
      VStack(spacing: 0) {
        if !first { Rectangle().fill(SIS.heavy).frame(height: SIS.heavyWidth) }
        ForEach(Array(shown.enumerated()), id: \.element.0.key) { i, item in
          Group {
            switch item.1 {
            case .messages(let surface): WidgetCell(surface: surface, catalogs: host.catalogs, ratio: host.offered[item.0.widget]?.ratio, ruled: i > 0)
            case .drawn(let widget): DrawnCell(widget: widget, ruled: i > 0)
            }
          }
          .modifier(Seen(phone: phone, surface: "widget", item: item.0.key))
        }
      }
    }
  }
}

/// A widget in the column. What draws only headings and captions (an empty state) is nothing to
/// show: it's out of the column until it has something (desktop's widget-cell.tsx).
private struct WidgetCell: View {
  @ObservedObject var surface: SurfaceViewModel
  let catalogs: [Catalog<ComponentImplementation>]
  let ratio: Double?
  /// A rule above it, when it shows.
  let ruled: Bool
  @State private var shows = false

  var body: some View {
    VStack(spacing: 0) {
      if ruled && shows { Rule() }
      Surface(viewModel: surface, catalogs: catalogs)
        .environment(\.mcpRatio, ratio)
        .environment(\.mcpData, surface.dataModel)
        .environment(\.widgetColumn, true)
        .environment(\.widgetSurface, surface.surfaceID)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onPreferenceChange(ShowsSomething.self) { shows = $0 }
        .frame(height: shows ? nil : 0, alignment: .top)
        .clipped()
    }
  }
}

/// A widget in Jot in the column: it says itself when there's nothing in it to show.
private struct DrawnCell: View {
  let widget: DrawnWidget
  let ruled: Bool

  var body: some View {
    VStack(spacing: 0) {
      if ruled && !widget.empty { Rule() }
      JotSurface(widget: widget, spot: .column)
    }
  }
}

/// Whether a widget drew something to show: words besides headings and captions, a picture, a
/// chart, a control or an app.
nonisolated struct ShowsSomething: PreferenceKey {
  static let defaultValue = false
  static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

extension View {
  /// Says it's something to show, in a widget.
  func shows() -> some View { preference(key: ShowsSomething.self, value: true) }
}

extension ComponentImplementation {
  /// The component, saying it's something to show wherever it draws.
  func showing() -> ComponentImplementation {
    let build = builder
    return ComponentImplementation(api: self) { node in AnyView(build(node).shows()) }
  }
}

extension EnvironmentValues {
  /// Drawn in a space's widget column.
  @Entry var widgetColumn = false
  /// The surface a part draws in (`<app>/<name>`, a chat's `#<seq>` after): its first part is the
  /// app whose tools its parts call, as desktop's do.
  @Entry var widgetSurface = ""
}

#if DEBUG
  /// Widgets from a file of their A2UI messages, on screen at launch with no core, one under another:
  /// `-widgetFixture <path>`. On stderr, unbuffered, a harness's signal: `widgetFixture: drawn <n>`
  /// once every surface has appeared, or `widgetFixture: unreadable` and `widgetFixture: empty`.
  struct WidgetFixture: View {
    let path: String
    @State private var processor = MessageProcessor(catalogs: Phone.shared.widgets.catalogs)
    @State private var ids: [String] = []
    @State private var drawn: Set<String> = []

    private func say(_ words: String) {
      FileHandle.standardError.write(Data("widgetFixture: \(words)\n".utf8))
    }

    var body: some View {
      ScrollView {
        VStack(spacing: 0) {
          ForEach(ids, id: \.self) { id in
            if let surface = processor.surfaceGroupModel.surfacesMap[id] {
              Surface(viewModel: surface, catalogs: Phone.shared.widgets.catalogs)
                .environment(\.mcpData, surface.dataModel)
                .environment(\.widgetColumn, true)
                .environment(\.widgetSurface, id)
                .onAppear {
                  drawn.insert(id)
                  if drawn.count == ids.count { say("drawn \(drawn.count)") }
                }
              Rule()
            }
          }
        }
      }
      .background(SIS.paper)
      .preferredColorScheme(.dark)
      .task {
        guard let data = FileManager.default.contents(atPath: path) else { return say("unreadable") }
        let parser = MessageParser()
        for m in JSON.parse(data)?.array ?? [] {
          if let parsed = try? parser.parse(jsonString: m.text) { processor.process(message: parsed) }
          if let id = m["createSurface"]["surfaceId"].string { ids.append(id) }
        }
        if ids.isEmpty { say("empty") }
      }
    }
  }
#endif
