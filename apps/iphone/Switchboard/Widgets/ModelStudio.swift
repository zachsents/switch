import SceneKit
import SwiftUI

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
    guard let url = MediaLink.url(src) else { throw Blobs.Failed(reason: "Bad link") }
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
