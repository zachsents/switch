import SceneKit
import SwiftUI

/// A 3D model in chat (STL, 3MF, OBJ, GLB, glTF, USDZ): neutral grey, framed whole, drawn from the
/// core's light copy so a 100 MB scan comes as a few MB. Inline, a drag sideways turns it (up and
/// down still scrolls the chat), a pinch zooms, a tap opens it full screen, where it turns any way.
/// One that can't be read is a file, as any other.
struct ModelView: View {
  let attachment: Attachment
  /// On a task's feed: no frame, on the page's ground, as wide as the page and as tall as its
  /// outline needs there, the camera close enough that it fills that.
  var feed = false
  @State private var scene: SCNScene?
  @State private var aspect: CGFloat = 4 / 3
  @State private var failed = false
  @State private var whole = false

  var body: some View {
    Group {
      if failed {
        BlobFile(attachment: attachment).modifier(Opens(attachment: attachment))
      } else {
        ZStack {
          feed ? SIS.paper : SIS.wash
          if let scene {
            ModelCanvas(scene: scene, inline: true) { whole = true }
          } else {
            ProgressView()
          }
        }
        .aspectRatio(aspect, contentMode: .fit)
        .frame(maxWidth: .infinity)
        .framed(!feed)
        .modifier(Opens(attachment: attachment, taps: false))
        .accessibilityLabel(attachment.name)
      }
    }
    .task(id: attachment) {
      do {
        // USDZ is SceneKit's own, read whole; the rest come light (Blobs.model).
        let usd = attachment.ext == "usdz" || attachment.ext == "usd"
        let file: URL
        if usd { file = try await Blobs.file(attachment) } else { file = try await Blobs.model(attachment) }
        let made = try await ModelScene.make(file, ext: attachment.ext, tight: feed)
        aspect = made.aspect
        scene = made.scene
      } catch {
        failed = true
      }
    }
    .fullScreenCover(isPresented: $whole) {
      if let scene { ModelWhole(scene: scene, name: attachment.name) }
    }
  }
}

/// A model full screen: one finger turns it, two move it, a pinch zooms; Close puts it away.
private struct ModelWhole: View {
  let scene: SCNScene
  let name: String
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Button("Close") { dismiss() }.buttonStyle(KeyStyle())
        Text(name).font(SIS.text(15, weight: .semibold)).foregroundStyle(SIS.ink).lineLimit(1).truncationMode(.middle)
          .frame(maxWidth: .infinity)
        Color.clear.frame(width: 60, height: 1)
      }
      .padding(.horizontal, SIS.inset)
      .frame(height: SIS.row)
      Rule()
      ModelCanvas(scene: scene, inline: false, tapped: nil).ignoresSafeArea(edges: .bottom)
    }
    .background(SIS.wash)
  }
}

/// Builds a model's scene: its mesh in grey, centred, a camera that frames it, light from above.
enum ModelScene {
  /// A scene and the shape of the frame it's made for: 4:3, or with `tight` its outline's own (no
  /// taller than wide, at most 4:1), the camera as close as keeps every point in that frame.
  struct Made {
    let scene: SCNScene
    let aspect: CGFloat
  }

  static func make(_ file: URL, ext: String, tight: Bool = false) async throws -> Made {
    let scene = SCNScene()
    var points: [SIMD3<Float>] = []
    let model = SCNNode()
    model.name = "model"
    let low: SIMD3<Float>
    let high: SIMD3<Float>
    if ext == "usdz" || ext == "usd" {
      let loaded = try SCNScene(url: file)
      for child in loaded.rootNode.childNodes { model.addChildNode(child) }
      let (a, b) = model.boundingBox
      (low, high) = (SIMD3(Float(a.x), Float(a.y), Float(a.z)), SIMD3(Float(b.x), Float(b.y), Float(b.z)))
      model.enumerateHierarchy { node, _ in node.geometry?.materials.forEach(grey) }
      points = [low, high].flatMap { a in [low, high].flatMap { b in [low, high].map { c in SIMD3(a.x, b.y, c.z) } } }
    } else {
      let mesh = try await Models.read(file, ext: ext)
      let vertices = SCNGeometrySource(
        data: mesh.vertices, semantic: .vertex, vectorCount: mesh.count, usesFloatComponents: true, componentsPerVector: 3,
        bytesPerComponent: 4, dataOffset: 0, dataStride: 12)
      let normals = SCNGeometrySource(
        data: mesh.normals, semantic: .normal, vectorCount: mesh.count, usesFloatComponents: true, componentsPerVector: 3,
        bytesPerComponent: 4, dataOffset: 0, dataStride: 12)
      let indices = (0..<UInt32(mesh.count)).map { $0 }
      let element = SCNGeometryElement(indices: indices, primitiveType: .triangles)
      let geometry = SCNGeometry(sources: [vertices, normals], elements: [element])
      let material = SCNMaterial()
      grey(material)
      geometry.materials = [material]
      model.geometry = geometry
      (low, high) = (mesh.low, mesh.high)
      if tight {
        // Up to 20k of its points, enough to frame it by.
        let step = max(1, mesh.count / 20000)
        mesh.vertices.withUnsafeBytes { raw in
          let f = raw.bindMemory(to: Float.self)
          for i in stride(from: 0, to: mesh.count, by: step) { points.append(SIMD3(f[i * 3], f[i * 3 + 1], f[i * 3 + 2])) }
        }
      }
    }
    let center = (low + high) / 2
    let radius = max(simd_length(high - low) / 2, 0.0001)
    // Turned about its own middle.
    model.pivot = SCNMatrix4MakeTranslation(center.x, center.y, center.z)
    let turn = SCNNode()
    turn.name = "turn"
    turn.addChildNode(model)
    scene.rootNode.addChildNode(turn)

    let camera = SCNCamera()
    camera.fieldOfView = 35
    camera.zNear = Double(radius) * 0.01
    camera.zFar = Double(radius) * 100
    let eye = SCNNode()
    eye.name = "eye"
    eye.camera = camera
    let toward = simd_normalize(SIMD3<Float>(0, 0.35, 1))
    var distance = radius / sin(Float(camera.fieldOfView) * .pi / 360) * 1.1
    var aspect: CGFloat = 4 / 3
    var mid = SIMD3<Float>(0, 0, 0)
    if tight && !points.isEmpty {
      // Its points as the camera sees them: across, up, and toward it.
      let right = simd_normalize(simd_cross(SIMD3<Float>(0, 1, 0), toward))
      let up = simd_cross(toward, right)
      let seen = points.map { p -> SIMD3<Float> in
        let q = p - center
        return SIMD3(simd_dot(q, right), simd_dot(q, up), simd_dot(q, toward))
      }
      let (x0, x1) = (seen.map(\.x).min() ?? -1, seen.map(\.x).max() ?? 1)
      let (y0, y1) = (seen.map(\.y).min() ?? -1, seen.map(\.y).max() ?? 1)
      let (wide, tall) = (x1 - x0, y1 - y0)
      // Looked at from the middle of what it shows, so it's centred in its frame.
      mid = right * (x0 + x1) / 2 + up * (y0 + y1) / 2
      let middled = seen.map { SIMD3($0.x - (x0 + x1) / 2, $0.y - (y0 + y1) / 2, $0.z) }
      let shape = min(max(wide / max(tall, 0.0001), 1), 4)
      aspect = CGFloat(shape)
      // The vertical field of view; the across one is its tangent times the frame's shape.
      camera.projectionDirection = .vertical
      let tanUp = tan(Float(camera.fieldOfView) * .pi / 360)
      let tanAcross = tanUp * shape
      // Close as keeps each point in, a little room round it.
      var at = middled
      distance = at.map { max(abs($0.x) / tanAcross, abs($0.y) / tanUp) + $0.z }.max() ?? distance
      // In perspective its near edge looks bigger: centred again on what the camera sees, a few times.
      for _ in 0..<3 {
        let shown = at.map { SIMD2($0.x, $0.y) / max(distance - $0.z, 0.0001) }
        let cx = ((shown.map(\.x).min() ?? 0) + (shown.map(\.x).max() ?? 0)) / 2
        let cy = ((shown.map(\.y).min() ?? 0) + (shown.map(\.y).max() ?? 0)) / 2
        mid += right * cx * distance + up * cy * distance
        at = at.map { SIMD3($0.x - cx * distance, $0.y - cy * distance, $0.z) }
        distance = at.map { max(abs($0.x) / tanAcross, abs($0.y) / tanUp) + $0.z }.max() ?? distance
      }
      distance *= 1.03
    }
    eye.simdPosition = tight ? mid + toward * distance : SIMD3(0, distance * 0.35, distance)
    eye.simdLook(at: mid)
    scene.rootNode.addChildNode(eye)

    let key = SCNNode()
    key.light = SCNLight()
    key.light?.type = .directional
    key.light?.intensity = 900
    key.simdEulerAngles = SIMD3(-.pi / 3, .pi / 6, 0)
    scene.rootNode.addChildNode(key)
    let fill = SCNNode()
    fill.light = SCNLight()
    fill.light?.type = .ambient
    fill.light?.intensity = 350
    scene.rootNode.addChildNode(fill)
    return Made(scene: scene, aspect: aspect)
  }

  private static func grey(_ m: SCNMaterial) {
    m.diffuse.contents = UIColor(white: 0.72, alpha: 1)
    m.specular.contents = UIColor(white: 0.15, alpha: 1)
    m.lightingModel = .blinn
    m.isDoubleSided = true
  }
}

/// SceneKit's view of a model. Inline, its own gestures: a sideways drag turns it, a pinch zooms,
/// a tap calls `tapped`. Full screen, SceneKit's camera control.
private struct ModelCanvas: UIViewRepresentable {
  let scene: SCNScene
  let inline: Bool
  let tapped: (() -> Void)?

  func makeUIView(context: Context) -> SCNView {
    let view = SCNView()
    view.scene = scene
    view.backgroundColor = .clear
    view.antialiasingMode = .multisampling4X
    view.pointOfView = scene.rootNode.childNode(withName: "eye", recursively: false)
    if inline {
      let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.pan(_:)))
      pan.delegate = context.coordinator
      view.addGestureRecognizer(pan)
      view.addGestureRecognizer(UIPinchGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.pinch(_:))))
      view.addGestureRecognizer(UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tap)))
    } else if let eye = view.pointOfView?.clone() {
      // A camera of its own, so turning it here leaves the inline view as it was.
      eye.name = "whole"
      scene.rootNode.addChildNode(eye)
      view.pointOfView = eye
      view.allowsCameraControl = true
      view.defaultCameraController.interactionMode = .orbitTurntable
      view.defaultCameraController.inertiaEnabled = true
    }
    return view
  }

  func updateUIView(_ view: SCNView, context: Context) {}

  static func dismantleUIView(_ view: SCNView, coordinator: Coordinator) {
    if view.pointOfView?.name == "whole" { view.pointOfView?.removeFromParentNode() }
  }

  func makeCoordinator() -> Coordinator { Coordinator(scene: scene, tapped: tapped) }

  final class Coordinator: NSObject, UIGestureRecognizerDelegate {
    let turn: SCNNode?
    let eye: SCNNode?
    let tapped: (() -> Void)?
    private var start: Float = 0
    private var distance: SIMD3<Float> = .zero

    init(scene: SCNScene, tapped: (() -> Void)?) {
      turn = scene.rootNode.childNode(withName: "turn", recursively: false)
      eye = scene.rootNode.childNode(withName: "eye", recursively: false)
      self.tapped = tapped
    }

    /// Only a sideways drag turns it; an upright one is the chat's scroll.
    func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
      guard let pan = g as? UIPanGestureRecognizer else { return true }
      let v = pan.velocity(in: pan.view)
      return abs(v.x) > abs(v.y)
    }

    @objc func pan(_ g: UIPanGestureRecognizer) {
      guard let turn else { return }
      if g.state == .began { start = turn.simdEulerAngles.y }
      let width = Float(max(g.view?.bounds.width ?? 1, 1))
      turn.simdEulerAngles.y = start + Float(g.translation(in: g.view).x) / width * .pi * 2
    }

    @objc func pinch(_ g: UIPinchGestureRecognizer) {
      guard let eye else { return }
      if g.state == .began { distance = eye.simdPosition }
      let scale = Float(min(max(g.scale, 0.2), 5))
      eye.simdPosition = distance / scale
    }

    @objc func tap() { tapped?() }
  }
}
