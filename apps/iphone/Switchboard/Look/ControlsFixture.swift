#if DEBUG
  import A2UICore
  import A2UISwiftUI
  import SwiftUI

  /// The controls one under another, light over dark, at launch with no core: `-controlsFixture
  /// <path>`, the path a file of A2UI messages for the widget inputs under the keys. On stderr, a
  /// harness's signal: `controlsFixture: drawn` once both halves are on screen.
  struct ControlsFixture: View {
    let path: String
    @State private var processor = MessageProcessor(catalogs: Phone.shared.widgets.catalogs)
    @State private var ids: [String] = []
    @State private var drawn = 0
    @State private var tab = 0

    var body: some View {
      VStack(spacing: 0) {
        half(.light)
        half(.dark)
      }
      .ignoresSafeArea()
      .task {
        guard let data = FileManager.default.contents(atPath: path) else { return }
        let parser = MessageParser()
        for m in JSON.parse(data)?.array ?? [] {
          if let parsed = try? parser.parse(jsonString: m.text) { processor.process(message: parsed) }
          if let id = m["createSurface"]["surfaceId"].string { ids.append(id) }
        }
      }
    }

    private func half(_ scheme: ColorScheme) -> some View {
      VStack(alignment: .leading, spacing: 12) {
        HStack(spacing: 12) {
          Button("Undo") {}.buttonStyle(KeyStyle())
          Button("Send") {}.buttonStyle(KeyStyle(go: true))
          Button("Send") {}.buttonStyle(KeyStyle(go: true)).disabled(true)
        }
        #if !BEFORE
          // Held down, as a finger holds them.
          HStack(spacing: 12) {
            Text("Undo").font(SIS.text(13, weight: .medium)).foregroundStyle(SIS.ink).offset(y: SIS.sink)
              .padding(.horizontal, 12).frame(height: SIS.key).background(KeyFace(pressed: true))
            Text("Send").font(SIS.text(13, weight: .semibold)).foregroundStyle(.white).offset(y: 1.5)
              .padding(.horizontal, 14).frame(height: SIS.key).background(KeyFace(go: true, pressed: true))
            MachinedTrack(fraction: 0.42, pressed: true).frame(height: 30)
          }
        #endif
        Segments(titles: ["Automatic", "Manual"], chosen: $tab)
        ForEach(ids, id: \.self) { id in
          if let surface = processor.surfaceGroupModel.surfacesMap[id] {
            Surface(viewModel: surface, catalogs: Phone.shared.widgets.catalogs)
              .environment(\.mcpData, surface.dataModel)
              .environment(\.widgetColumn, true)
              .environment(\.widgetSurface, id + "-\(scheme)")
              .onAppear {
                drawn += 1
                if drawn == 2 * ids.count { FileHandle.standardError.write(Data("controlsFixture: drawn\n".utf8)) }
              }
          }
        }
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 16)
      .padding(.top, scheme == .light ? 60 : 16)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .background(SIS.paper)
      .environment(\.colorScheme, scheme)
    }
  }
#endif
