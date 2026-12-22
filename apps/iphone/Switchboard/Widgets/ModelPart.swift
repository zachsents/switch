import A2UICore
import A2UISwiftUI
import Combine
import OrderedJSON
import SceneKit
import SwiftUI

/// The house's Model (desktop's widgets/house/model.rs): a 3D model in the studio (ModelView.swift),
/// edge to edge at the shape it takes, turned by a sideways drag. `src` is its file's address (a
/// blob's route), `name` its file's name (its format), `material`, `color` and `layer` how it's shown.
///
/// With an `action` it's a part built from values: whenever the action's context, resolved from the
/// data as the controls bound to it hold it, changes, the action's tool is called with it (a moment
/// after the last change, one call at a time, the newest values next), and the `src` it answers is
/// written where `src` is bound, so the new model swaps in with the camera and its turn kept. Values
/// seen before show their model at once. An answer that's a `draft` (the tool's quick look, while the
/// values move) is shown and not kept: the same values are asked for again once they've rested, for
/// the real one. Its `error`, when the build failed, is a mark in its corner.
struct ModelPart: View {
  let node: Node
  @Environment(\.widgetSurface) private var surface
  @Environment(\.mcpData) private var data
  @State private var builds = Builds()

  var body: some View {
    let src = node.string(for: "src") ?? ""
    ModelStudio(
      src: src, name: node.string(for: "name") ?? "", look: look, busy: builds.calling, wrong: node.string(for: "error") ?? ""
    )
    // The data itself is watched: an action's values are only where they are, not what they are, till it's sent.
    .onReceive(data?.dataPublisher ?? Empty(completeImmediately: false).eraseToAnyPublisher()) { _ in heard() }
  }

  /// The data changed: the first values it has are the ones it's drawn with, any after are asked for.
  private func heard() {
    guard let asked = action, asked.args.object.values.contains(where: { $0 != .null }) else { return }
    if builds.seen == nil {
      builds.first(asked.key, src: node.string(for: "src") ?? "", name: node.string(for: "name") ?? "")
    } else {
      changed(asked)
    }
  }

  private var look: ModelLook {
    ModelLook(material: node.string(for: "material").flatMap { $0.isEmpty ? nil : $0 }, color: node.string(for: "color"), layer: node.double(for: "layer"))
  }

  /// The action's tool and what it's called with now, as text (its key among the builds).
  private var action: (key: String, tool: String, args: JSON)? {
    guard case .event(let name, let context, _)? = node.action(for: "action")?.identity,
      let written = try? JSONEncoder().encode(context ?? [:]), let places = JSON.parse(written)
    else { return nil }
    let args = Self.filled(places, at: node.dataContextPath) { path in
      guard let value = data?.get(path), let found = try? JSONEncoder().encode(value) else { return .null }
      return JSON.parse(found) ?? .null
    }
    return (args.text, name, args)
  }

  /// An action's values with each `{"@path": …}` in them read, one that doesn't start with `/` from `base`.
  static func filled(_ value: JSON, at base: String, read: (String) -> JSON) -> JSON {
    switch value {
    case .object(let object):
      if let path = object["@path"]?.string {
        if path.hasPrefix("/") { return read(path) }
        return read((base.hasSuffix("/") ? String(base.dropLast()) : base) + "/" + path)
      }
      return .object(object.mapValues { filled($0, at: base, read: read) })
    case .array(let all): return .array(all.map { filled($0, at: base, read: read) })
    default: return value
    }
  }

  /// New values: a model built for them before shows now, and the tool hears them a moment later.
  private func changed(_ asked: (key: String, tool: String, args: JSON)?) {
    guard let asked, builds.seen != asked.key else { return }
    builds.seen = asked.key
    builds.args = asked.args
    if let (src, name) = builds.built[asked.key] { write(src: src, name: name) }
    let app = surface.split(separator: "/").first.map(String.init) ?? ""
    Task {
      try? await Task.sleep(for: .milliseconds(80))
      await next(app: app, tool: asked.tool)
    }
  }

  /// The newest values built, unless a build is out (its answer builds them next) or they were sent.
  private func next(app: String, tool: String) async {
    guard !builds.calling, let key = builds.seen, builds.sent != key, let args = builds.args else { return }
    builds.calling = true
    builds.sent = key
    let answer = try? await Phone.shared.widgets.call(app, tool, args)
    builds.calling = false
    let made = answer?["structuredContent"] ?? .null
    let newest = builds.seen == key
    let draft = made["draft"].bool == true
    if let src = made["src"].string, !src.isEmpty {
      let name = made["name"].string ?? "model.stl"
      if !draft { builds.built[key] = (src, name) }
      if newest { write(src: src, name: name) }
    }
    if newest && made["stale"].bool != true {
      let wrong = answer == nil || !(made["error"].string ?? "").isEmpty
      (node.dataBinding(for: "error") as DataBinding<String>?)?.set(wrong && made["src"].string == nil ? "Build failed" : "")
    }
    if draft && newest && made["src"].string != nil {
      // Asked again once they've rested, unless newer values are sent first.
      builds.sent = nil
      try? await Task.sleep(for: .milliseconds(300))
    }
    await next(app: app, tool: tool)
  }

  private func write(src: String, name: String) {
    (node.dataBinding(for: "src") as DataBinding<String>?)?.set(src)
    (node.dataBinding(for: "name") as DataBinding<String>?)?.set(name)
  }
}

/// A model in the studio: framed as it first comes, each after it swapped in with its turn kept and
/// the camera while it all shows, a small spinner while another is `busy` being built.
struct ModelStudio: View {
  let src: String
  let name: String
  let look: ModelLook
  let busy: Bool
  /// What's wrong with it, in words.
  let wrong: String
  /// It turns slowly by itself till a finger's on it.
  var spin = false
  @Environment(\.accessibilityReduceMotion) private var still
  @State private var made: ModelScene.Made?
  @State private var aspect: CGFloat = 16 / 10
  @State private var failed = false
  @State private var whole = false
  @State private var loading = false

  private struct Showing: Equatable {
    let src: String
    let look: ModelLook
  }

  var body: some View {
    ZStack(alignment: .topTrailing) {
      SIS.wash
      if let made {
        ModelCanvas(scene: made.scene, framing: made.framing, inline: true) { whole = true }
      } else if wrong.isEmpty && (busy || !failed && !src.isEmpty) {
        // None to show yet: in the middle of its room.
        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
      } else if failed {
        Image(systemName: "cube").foregroundStyle(SIS.ink3).frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      if made != nil && wrong.isEmpty && (loading || busy) {
        ProgressView().controlSize(.mini).tint(SIS.ink3).padding(10)
      }
    }
    .aspectRatio(aspect, contentMode: .fit)
    .frame(maxWidth: .infinity)
    // The model's name is not its mark's.
    .accessibilityLabel(name.isEmpty ? "Model" : name)
    .overlay(alignment: .topLeading) {
      if !wrong.isEmpty { WrongMark(words: wrong) }
    }
    .task(id: Showing(src: src, look: look)) { await show(src) }
    .fullScreenCover(isPresented: $whole) {
      if let made { ModelWhole(scene: made.scene, framing: made.framing, name: name) }
    }
  }

  /// One written in its address, as a file to read, gone once it's read.
  private static func written(_ src: String) throws -> URL? {
    guard src.hasPrefix("data:") else { return nil }
    guard let (data, type) = JotPictures.data(src) else { throw Blobs.Failed(reason: "Bad model") }
    let kinds = ["stl", "3mf", "glb", "gltf", "obj", "usdz"]
    let to = URL.temporaryDirectory.appending(path: "\(UUID().uuidString).\(kinds.first { type.contains($0) } ?? "stl")")
    try data.write(to: to)
    return to
  }

  /// What its address says its file is, when that's a model's.
  private static func kind(_ src: String) -> String? {
    let ext = (URLComponents(string: src)?.path as NSString?)?.pathExtension.lowercased() ?? ""
    return ["stl", "3mf", "glb", "gltf", "obj", "usdz"].contains(ext) ? ext : nil
  }

  /// One at any other address, the core's or a site's, kept once it's here.
  private static func fetched(_ src: String, name: String) async throws -> URL {
    guard let url = HouseBasic.media(src) else { throw Blobs.Failed(reason: "Bad link") }
    let key = String(src.utf8.reduce(UInt64(5381)) { ($0 &* 33) &+ UInt64($1) }, radix: 16)
    return try await Blobs.file(url, folder: "model-\(key)", name: "\((name as NSString).deletingPathExtension).\(kind(src) ?? "stl")")
  }

  /// The model at `src`: the first framed as it starts, each after it swapped in for the one shown.
  private func show(_ src: String) async {
    failed = false
    guard !src.isEmpty else { return }
    let name = name.isEmpty ? "model.stl" : name
    let blob = String(src.dropFirst("/blobs/".count))
    let attachment = Attachment(blob: blob, name: name, type: "model/stl", size: 0)
    loading = true
    defer { loading = false }
    #if DEBUG
      ModelCanvas.going += 1
      defer { ModelCanvas.going -= 1 }
    #endif
    do {
      let written = try Self.written(src)
      defer { if let written { try? FileManager.default.removeItem(at: written) } }
      let ext = written?.pathExtension ?? (src.hasPrefix("/blobs/") ? attachment.ext : Self.kind(src) ?? attachment.ext)
      let file = if let written { written } else if src.hasPrefix("/blobs/") { try await Blobs.model(attachment) } else { try await Self.fetched(src, name: name) }
      if let made {
        ModelScene.swap(made, with: try await ModelScene.part(file, ext: ext, look: look))
      } else {
        let first = try await ModelScene.make(file, ext: ext, tight: true, look: look)
        aspect = min(max(first.aspect, 4 / 3), 2)
        if spin, !still {
          first.framing.spins = true
          let turn = first.scene.rootNode.childNode(withName: "turn", recursively: false)
          turn?.runAction(.repeatForever(.rotateBy(x: 0, y: 2 * .pi, z: 0, duration: 24)), completionHandler: nil)
        }
        made = first
      }
    } catch {
      // One left for another isn't a failure of the one it's left for.
      if made == nil, !Task.isCancelled { failed = true }
    }
  }
}

/// The mark of what went wrong; a press on it says it.
private struct WrongMark: View {
  let words: String
  @State private var said = false

  var body: some View {
    Button { said = true } label: {
      Stop(size: 12).padding(10).frame(minWidth: 44, minHeight: 44, alignment: .topLeading).contentShape(.rect)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(words)
    .popover(isPresented: $said) {
      Text(words).font(SIS.text(SIS.Size.control)).foregroundStyle(SIS.ink).fixedSize(horizontal: false, vertical: true)
        .padding(12).frame(maxWidth: 280).float()
    }
  }
}

/// A part's builds: the newest values seen (and their call), the last sent, whether one's out, and
/// each set's model.
@Observable @MainActor final class Builds {
  var seen: String?
  var args: JSON?
  var sent: String?
  var calling = false
  @ObservationIgnored var built: [String: (String, String)] = [:]

  /// The values it's drawn with first: built already, as the data has them.
  func first(_ key: String?, src: String, name: String) {
    guard let key, seen == nil else { return }
    seen = key
    sent = key
    built[key] = (src, name)
  }
}
