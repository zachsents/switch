#if DEBUG
  import A2UICore
  import A2UISwiftUI
  import SwiftUI
  import UIKit
  import WebKit

  /// Widgets drawn into PNGs with no core: `-widgetPictures <folder>` draws each `<name>.json` and
  /// `<name>.old.json` (today's messages, bare or under `messages`) and `<name>.new.json` (the same
  /// widget's in Jot) at a phone's width and a narrow one, light and dark, into
  /// `-widgetPicturesOut <folder>` as `<name>.<old|new>.<width>.<light|dark>.png`, then says
  /// `widgetPictures: done <n>` on stderr. The folder `sample` is the shared tree of every part, and
  /// each thing it opens on its own. `-widgetPicturesOnly <words>` draws only the names that hold
  /// them; ones already in the folder are left, and after `-widgetPicturesMost` of them it ends, saying
  /// `widgetPictures: more`, to be started again with its memory back. `-widgetPicturesWidths 393` and `-widgetPicturesText 1.6` set the widths and the text's size.
  struct WidgetPictures: View {
    let folder: String

    static func say(_ words: String) { FileHandle.standardError.write(Data("widgetPictures: \(words)\n".utf8)) }

    private static var drawn = 0

    private static func setting(_ key: String) -> String? { UserDefaults.standard.string(forKey: key) }

    static var out: URL { URL(filePath: setting("widgetPicturesOut") ?? NSTemporaryDirectory()) }

    static var widths: [CGFloat] {
      (setting("widgetPicturesWidths") ?? "393,320").split(separator: ",").compactMap { Double($0) }.map { CGFloat($0) }
    }

    private static var schemes: [UIUserInterfaceStyle] { setting("widgetPicturesLight") == nil ? [.dark, .light] : [.light] }

    var body: some View {
      Color.clear.task { await draw() }
    }

    private func draw() async {
      if let text = Self.setting("widgetPicturesText").flatMap(Double.init) { SIS.scale = CGFloat(text) }
      if folder == "sample" { return await samples() }
      guard let files = try? FileManager.default.contentsOfDirectory(atPath: folder).sorted() else { return Self.say("unreadable") }
      try? FileManager.default.createDirectory(at: Self.out, withIntermediateDirectories: true)
      let only = Self.setting("widgetPicturesOnly") ?? ""
      var count = 0
      for file in files where file.hasSuffix(".json") && (only.isEmpty || file.contains(only)) {
        guard let data = FileManager.default.contents(atPath: "\(folder)/\(file)"), let json = JSON.parse(data) else { continue }
        let name = String(file.dropLast(".json".count))
        let messages = json.array.isEmpty ? json["messages"].array : json.array
        // A widget that shows in chats is drawn as a chat draws it.
        let column = !json["_surfaces"].array.contains("chat")
        var paged = false
        if name.hasSuffix(".new") {
          let widget = DrawnWidget(key: "sample/widget", env: Jot.Env(me: "picture"))
          widget.load(JSON.array(messages).data)
          await Self.fetched(widget.root)
          // A page says how tall it is once it's laid.
          widget.root?.walk { if case .html = $0.own.part { paged = true } }
        }
        for width in Self.widths {
          for scheme in Self.schemes {
            let settle = paged ? 3 : 0.5
            let drawn = Group {
              if name.hasSuffix(".new") { NewPicture(messages: JSON.array(messages).data, column: column) } else { OldPicture(messages: messages, column: column) }
            }
            await Self.picture(drawn, name: "\(name).\(Int(width)).\(scheme == .dark ? "dark" : "light")", width: width, scheme: scheme, settle: settle)
            count += 1
          }
        }
      }
      Self.say("done \(count)")
    }

    /// Its pictures drawn and kept, so none is still on its way when it's taken.
    private static func fetched(_ root: JotNode?) async {
      var all: [String] = []
      root?.walk { node in
        switch node.own.part {
        case .image(let image): all.append(image.src)
        case .video(let video): all.append(video.poster)
        default: break
        }
      }
      var left = Set(all.filter { !$0.isEmpty && JotPictures.cached($0) == nil })
      for src in left {
        Task {
          do { _ = try await JotPictures.load(src) } catch { say("no picture at \(src.prefix(80)): \(error)") }
          left.remove(src)
        }
      }
      let until = Date(timeIntervalSinceNow: 20)
      while !left.isEmpty, Date() < until { try? await Task.sleep(for: .milliseconds(50)) }
    }

    /// Every part, group by group, and what's opened by one.
    private func samples() async {
      try? FileManager.default.createDirectory(at: Self.out, withIntermediateDirectories: true)
      let tree: Jot.View
      let opened: Jot.View
      do {
        tree = try JotEngine.sample(opened: false)
        opened = try JotEngine.sample(opened: true)
      } catch { return Self.say("unreadable: \(error)") }
      let only = Self.setting("widgetPicturesOnly") ?? ""
      var count = 0
      func draw(_ name: String, _ part: some View) async {
        // A window of its own isn't told the app's in front.
        let view = part.environment(\.scenePhase, .active)
        guard only.isEmpty || name.contains(only) else { return }
        for width in Self.widths {
          for scheme in Self.schemes {
            await Self.picture(view, name: "\(name).new.\(Int(width)).\(scheme == .dark ? "dark" : "light")", width: width, scheme: scheme, settle: name.contains("media") ? 5 : 1.2)
            count += 1
          }
        }
      }
      await Self.fetched(JotNode(tree))
      for group in tree.kids { await draw("sample-\(group.id.lowercased())", JotSurface(widget: DrawnWidget(sample: group))) }
      let widget = DrawnWidget(sample: opened)
      var opens: [JotNode] = []
      widget.root?.walk { node in
        switch node.own.part {
        case .popup, .modal, .toast: opens.append(node)
        default: break
        }
      }
      for node in opens {
        await draw(
          "sample-\(node.id)-open",
          Group {
            switch node.own.part {
            case .popup: PopupBody(kids: Array(node.kids.dropFirst())).overlay(Rectangle().strokeBorder(SIS.rule)).padding(12)
            case .modal(let modal): ModalBody(node: node, modal: modal).inside
            default: ToastBody(node: node).padding(12)
            }
          }
          .environment(\.jot, widget))
      }
      Self.say("done \(count)")
    }

    /// Waits for the models in it to be read and ready to show: none on its way, twice running, since one read
    /// isn't in its view at once.
    private static func models(of name: String) async {
      let from = Date()
      var still = 0
      while still < 3, Date().timeIntervalSince(from) < 30 {
        still = ModelCanvas.going == 0 ? still + 1 : 0
        try? await Task.sleep(for: .milliseconds(100))
      }
      let took = Date().timeIntervalSince(from)
      if took > 0.6 { say("models of \(name): \(ModelCanvas.going == 0 ? "ready" : "still loading") after \(String(format: "%.1f s", took))") }
    }

    /// Waits for the web pages in a view to load (the first starts a process of its own), and says how each came out.
    private static func pages(in view: UIView, of name: String) async {
      func all(_ view: UIView) -> [WKWebView] { (view as? WKWebView).map { [$0] } ?? view.subviews.flatMap(all) }
      let webs = all(view)
      guard !webs.isEmpty else { return }
      let from = Date()
      while webs.contains(where: \.isLoading), Date().timeIntervalSince(from) < 20 { try? await Task.sleep(for: .milliseconds(100)) }
      let took = String(format: "%.1f s", Date().timeIntervalSince(from))
      // Its height is asked for once it has loaded, and it's laid again after that.
      try? await Task.sleep(for: .seconds(1))
      for web in webs {
        let tall = try? await web.evaluateJavaScript("document.body ? document.body.getBoundingClientRect().height : -1") as? Double
        say("page of \(name): \(web.isLoading ? "still loading" : "loaded") after \(took), \(tall ?? -2) tall, laid \(web.frame.size)")
      }
    }

    /// A view as wide as `width` and as tall as it draws, in a window of its own so its tasks run,
    /// kept as a PNG at two pixels a point.
    static func picture(_ view: some View, name: String, width: CGFloat, scheme: UIUserInterfaceStyle, settle: Double = 0.5) async {
      guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return }
      let to = out.appending(path: "\(name).png")
      if FileManager.default.fileExists(atPath: to.path()) { return }
      if drawn >= Int(setting("widgetPicturesMost") ?? "") ?? .max {
        say("more")
        exit(0)
      }
      drawn += 1
      FlowLayout.pixel = 0.5
      let root = VStack(spacing: 0) { view }.frame(width: width, alignment: .topLeading).background(SIS.paper).ignoresSafeArea()
      let host = UIHostingController(rootView: root)
      host.safeAreaRegions = []
      let window = UIWindow(windowScene: scene)
      window.overrideUserInterfaceStyle = scheme
      window.windowLevel = .alert
      window.frame = CGRect(x: 0, y: 0, width: width, height: 852)
      window.rootViewController = host
      window.isHidden = false
      host.view.layoutIfNeeded()
      try? await Task.sleep(for: .seconds(settle))
      await pages(in: host.view, of: name)
      await models(of: name)
      let tall = min(8000, max(1, ceil(host.sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height * 2) / 2))
      window.frame.size.height = tall
      host.view.frame = window.bounds
      host.view.layoutIfNeeded()
      try? await Task.sleep(for: .seconds(settle / 2))
      let format = UIGraphicsImageRendererFormat()
      format.scale = 2
      autoreleasepool {
        let image = UIGraphicsImageRenderer(size: CGSize(width: width, height: tall), format: format).image { _ in
          host.view.drawHierarchy(in: CGRect(x: 0, y: 0, width: width, height: tall), afterScreenUpdates: true)
        }
        try? image.pngData()?.write(to: to)
      }
      window.isHidden = true
      window.rootViewController = nil
      window.windowScene = nil
    }
  }

  /// A widget from its messages in Jot, in an engine of its own.
  private struct NewPicture: View {
    let column: Bool
    @State private var widget: DrawnWidget

    init(messages: Data, column: Bool) {
      self.column = column
      let widget = DrawnWidget(key: "sample/widget", env: Jot.Env(me: "picture"))
      widget.load(messages)
      _widget = State(initialValue: widget)
    }

    var body: some View { JotSurface(widget: widget, spot: column ? .column : .chat).environment(\.scenePhase, .active) }
  }

  /// A widget from today's messages, on a surface of its own.
  struct OldPicture: View {
    let messages: [JSON]
    let column: Bool
    @State private var processor = MessageProcessor(catalogs: Phone.shared.widgets.catalogs)
    @State private var ids: [String] = []

    var body: some View {
      VStack(spacing: 0) {
        ForEach(ids, id: \.self) { id in
          if let surface = processor.surfaceGroupModel.surfacesMap[id] {
            Surface(viewModel: surface, catalogs: Phone.shared.widgets.catalogs)
              .environment(\.mcpData, surface.dataModel)
              .environment(\.widgetColumn, column)
              .environment(\.widgetSurface, id)
          }
        }
      }
      .onAppear {
        let parser = MessageParser()
        var made: [String] = []
        for m in messages {
          if let parsed = try? parser.parse(jsonString: WidgetHost.renewed(m).text) { processor.process(message: parsed) }
          if let id = m["createSurface"]["surfaceId"].string { made.append(id) }
        }
        ids = made
      }
    }
  }
#endif
