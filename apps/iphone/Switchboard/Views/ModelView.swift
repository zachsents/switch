import Metal
import SceneKit
import SwiftUI

/// A 3D model in chat (STL, 3MF, OBJ, GLB, glTF, USDZ) in the render extension's studio, as the
/// desktop draws one (model3d.wgsl): a printed part's plastic with its layer lines (or clay, a metal,
/// what a widget asks), soft studio light, its shadow on a paper sweep. It's drawn from the core's
/// light copy, so a 100 MB scan comes as a few MB. Inline, a drag sideways turns it (up and down
/// still scrolls the chat), a pinch zooms, a tap opens it full screen, where it turns any way. One
/// that can't be read is a file, as any other.
struct ModelView: View {
  let attachment: Attachment
  /// On a task's feed: no frame, as wide as the page and as tall as its outline needs there, the
  /// camera close enough that it fills that.
  var feed = false
  @State private var made: ModelScene.Made?
  @State private var failed = false
  @State private var whole = false

  var body: some View {
    Group {
      if failed {
        BlobFile(attachment: attachment).modifier(Opens(attachment: attachment))
      } else {
        ZStack {
          SIS.wash
          if let made {
            ModelCanvas(scene: made.scene, framing: made.framing, inline: true) { whole = true }
          } else {
            ProgressView()
          }
        }
        .aspectRatio(made?.aspect ?? 4 / 3, contentMode: .fit)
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
        made = try await ModelScene.make(file, ext: attachment.ext, tight: feed)
      } catch {
        failed = true
      }
    }
    .fullScreenCover(isPresented: $whole) {
      if let made { ModelWhole(scene: made.scene, framing: made.framing, name: attachment.name) }
    }
  }
}

/// A model full screen: one finger turns it, two move it, a pinch zooms; Close puts it away.
struct ModelWhole: View {
  let scene: SCNScene
  let framing: Framing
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
      ModelCanvas(scene: scene, framing: framing, inline: false, tapped: nil).ignoresSafeArea(edges: .bottom)
    }
    .background(SIS.wash)
  }
}

/// How a model is shown, as a widget's Model asks: a material by name, a colour over the material's
/// own, and a print's layer height in mm (0: none). None of them: a printing file as printed PLA, a
/// glTF in grey plastic.
struct ModelLook: Hashable, Sendable {
  var material: String?
  var color: String?
  var layer: Double?
  /// Which way is up in its file, `y` or `z`; none, its format's own.
  var up: String?
}

/// The render extension's studio, as the desktop's model3d.rs sets it up.
enum Studio {
  /// A surface: its colour, how rough, how metal, its print's layers (height in mm and relief), a
  /// clear coat.
  struct Finish {
    var color: UInt32
    var roughness: Double
    var metalness: Double = 0
    var layer: Double = 0
    var relief: Double = 0
    var coat: Double = 0
  }

  /// The render extension's materials (`printed_material.py`'s presets, `scene.py`'s plain ones).
  static func finish(_ name: String?) -> Finish {
    let printed = { (color: UInt32, roughness: Double, relief: Double) in Finish(color: color, roughness: roughness, layer: 0.2, relief: relief) }
    switch name?.lowercased() ?? "pla" {
    case "petg": return printed(0x8b8e92, 0.2, 0.45)
    case "silk": return Finish(color: 0xb9bcc2, roughness: 0.26, metalness: 0.6, layer: 0.2, relief: 0.5)
    case "asa", "abs": return printed(0x8b8e92, 0.66, 0.7)
    case "resin": return Finish(color: 0xd9d6cf, roughness: 0.32)
    case "clay": return Finish(color: 0xb08a6e, roughness: 0.9)
    case "terracotta": return Finish(color: 0xc0643c, roughness: 0.85)
    case "ceramic", "porcelain": return Finish(color: 0xefece4, roughness: 0.12, coat: 0.6)
    case "aluminum", "aluminium": return Finish(color: 0xc9ccd0, roughness: 0.3, metalness: 1)
    case "steel": return Finish(color: 0xb8bbbf, roughness: 0.24, metalness: 1)
    case "chrome": return Finish(color: 0xe6e8ea, roughness: 0.04, metalness: 1)
    case "brass": return Finish(color: 0xd1a54a, roughness: 0.2, metalness: 1)
    case "copper": return Finish(color: 0xd08a5e, roughness: 0.18, metalness: 1)
    case "gold": return Finish(color: 0xf2c060, roughness: 0.14, metalness: 1)
    case "silver": return Finish(color: 0xe8e8e6, roughness: 0.12, metalness: 1)
    case "rubber": return Finish(color: 0x1b1b1c, roughness: 0.85)
    case "wax": return Finish(color: 0xefe3c9, roughness: 0.42)
    case "plastic": return Finish(color: 0x8b8e92, roughness: 0.32)
    default: return printed(0xd9d6cf, 0.6, 0.7)
    }
  }

  static func ui(_ hex: UInt32) -> UIColor {
    UIColor(red: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
  }

  static func hex(_ s: String?) -> UInt32? {
    guard let s else { return nil }
    let h = s.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "#", with: "")
    return h.count == 6 ? UInt32(h, radix: 16) : nil
  }

  /// A printed part's layers, along its print's up (model space, mm): each a rounded bead whose
  /// normal sweeps from down and out to up and out, a crease between, each layer's own slight tone;
  /// faded out once a layer is under a few pixels, before it aliases.
  static let layers: [SCNShaderModifierEntryPoint: String] = [
    .geometry: """
      #pragma varyings
      float printedY;
      #pragma body
      out.printedY = _geometry.position.y;
      """,
    .surface: """
      #pragma arguments
      float layerHeight;
      float layerRelief;
      float floorY;
      #pragma body
      if (layerHeight > 0.0) {
        float zl = (in.printedY - floorY) / layerHeight;
        float period = 1.0 / max(fwidth(zl), 1e-5);
        float vis = smoothstep(2.0, 6.0, period);
        float3 up = normalize((scn_frame.viewTransform * float4(0.0, 1.0, 0.0, 0.0)).xyz);
        float3 n = _surface.normal;
        float along = dot(n, up);
        float wall = smoothstep(0.08, 0.5, 1.0 - abs(along));
        float index = floor(zl);
        float bead = 2.0 * (zl - index) - 1.0;
        float h = fract(sin(index * 12.9898 + 4.1414) * 43758.5453);
        float tilt = clamp(1.15 * bead * layerRelief * vis * wall * (0.75 + 0.5 * h), -1.2, 1.2);
        _surface.normal = normalize(n + up * tan(tilt) * length(n - up * along));
        float crease = smoothstep(0.7, 1.0, abs(bead));
        float tone = 1.0 + wall * vis * ((fract(sin((index * 1.7 + 3.0) * 12.9898 + 4.1414) * 43758.5453) - 0.5) * 0.1 - 0.12 * crease);
        _surface.diffuse.rgb *= tone;
      }
      """,
  ]

  static func material(_ look: ModelLook, printed: Bool, floor: Float) -> SCNMaterial {
    var f = finish(printed || look.material != nil ? look.material : "plastic")
    if let c = hex(look.color) { f.color = c }
    if let layer = look.layer { f.layer = max(layer, 0) } else if !printed { f.layer = 0 }
    let m = SCNMaterial()
    m.lightingModel = .physicallyBased
    m.diffuse.contents = ui(f.color)
    m.roughness.contents = NSNumber(value: f.roughness)
    m.metalness.contents = NSNumber(value: f.metalness)
    m.clearCoat.contents = NSNumber(value: f.coat)
    m.clearCoatRoughness.contents = NSNumber(value: 0.06)
    m.isDoubleSided = true
    if f.layer > 0 {
      m.shaderModifiers = layers
      m.setValue(NSNumber(value: f.layer), forKey: "layerHeight")
      m.setValue(NSNumber(value: f.relief), forKey: "layerRelief")
      m.setValue(NSNumber(value: floor), forKey: "floorY")
    }
    return m
  }

  /// The paper sweep behind it, top to bottom: light grey, or the dark scene's charcoal.
  static func paper(dark: Bool) -> UIImage {
    let (top, bottom): (UInt32, UInt32) = dark ? (0x2c2d30, 0x222326) : (0xb4b5b8, 0xcfd0d2)
    let size = CGSize(width: 4, height: 256)
    return UIGraphicsImageRenderer(size: size).image { c in
      let colors = [ui(top).cgColor, ui(bottom).cgColor] as CFArray
      if let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1]) {
        c.cgContext.drawLinearGradient(g, start: .zero, end: CGPoint(x: 0, y: size.height), options: [])
      }
    }
  }

  /// A light from round the camera (degrees, positive to its right) and up, toward the model.
  static func place(_ node: SCNNode, azimuth: Float, elevation: Float, distance: Float) {
    let (az, el) = (azimuth * .pi / 180, elevation * .pi / 180)
    let dir = SIMD3<Float>(sin(az) * cos(el), sin(el), cos(az) * cos(el))
    node.simdPosition = dir * distance
    node.simdLook(at: .zero)
  }

  /// The studio's soft lights as its surroundings: the fill on the right, the rim behind, the top
  /// above, the floor's bounce below; six faces of a cube, for reflections and soft light.
  static func surroundings(dark: Bool) -> [UIImage] {
    let side = 64
    // (direction, half angle, brightness): fill, rim, top.
    let boxes: [(SIMD3<Float>, Float, Float)] = [
      (dir(88, 25), 0.42, 0.9), (dir(193, 40), 0.21, 1.0), (dir(0, 85), 0.38, 0.7), (dir(-17, 45), 0.36, 1.0),
    ]
    let sky: Float = dark ? 0.16 : 0.34
    let ground: Float = dark ? 0.03 : 0.12
    // SceneKit's cube order: +x, -x, +y, -y, +z, -z.
    let faces: [(SIMD3<Float>, SIMD3<Float>, SIMD3<Float>)] = [
      (SIMD3(1, 0, 0), SIMD3(0, 0, -1), SIMD3(0, -1, 0)), (SIMD3(-1, 0, 0), SIMD3(0, 0, 1), SIMD3(0, -1, 0)),
      (SIMD3(0, 1, 0), SIMD3(1, 0, 0), SIMD3(0, 0, 1)), (SIMD3(0, -1, 0), SIMD3(1, 0, 0), SIMD3(0, 0, -1)),
      (SIMD3(0, 0, 1), SIMD3(1, 0, 0), SIMD3(0, -1, 0)), (SIMD3(0, 0, -1), SIMD3(-1, 0, 0), SIMD3(0, -1, 0)),
    ]
    return faces.map { (forward, right, down) in
      var bytes = [UInt8](repeating: 255, count: side * side * 4)
      for y in 0..<side {
        for x in 0..<side {
          let u = (Float(x) + 0.5) / Float(side) * 2 - 1
          let v = (Float(y) + 0.5) / Float(side) * 2 - 1
          let d = simd_normalize(forward + right * u + down * v)
          var l = ground + (sky - ground) * (0.5 + 0.5 * d.y)
          for (axis, half, bright) in boxes {
            let sharp = 1 / (1 - cos(half))
            l += bright * exp(sharp * (simd_dot(d, axis) - 1))
          }
          let byte = UInt8(max(0, min(255, pow(min(l, 1), 1 / 2.2) * 255)))
          let i = (y * side + x) * 4
          bytes[i] = byte
          bytes[i + 1] = byte
          bytes[i + 2] = byte
        }
      }
      let provider = CGDataProvider(data: Data(bytes) as CFData)!
      let image = CGImage(
        width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue), provider: provider, decode: nil, shouldInterpolate: true,
        intent: .defaultIntent)!
      return UIImage(cgImage: image)
    }
  }

  private static func dir(_ azimuth: Float, _ elevation: Float) -> SIMD3<Float> {
    let (az, el) = (azimuth * .pi / 180, elevation * .pi / 180)
    return SIMD3(sin(az) * cos(el), sin(el), cos(az) * cos(el))
  }

  /// The studio dressed for the theme: its paper behind, its surroundings. A node of its own, out of
  /// sight, says which it's dressed for (x: 1 dark, 0 light).
  static func dress(_ scene: SCNScene, dark: Bool) {
    let mark = scene.rootNode.childNode(withName: "studio", recursively: false) ?? {
      let n = SCNNode()
      n.name = "studio"
      n.simdPosition.x = -1
      scene.rootNode.addChildNode(n)
      return n
    }()
    guard mark.simdPosition.x != (dark ? 1 : 0) else { return }
    mark.simdPosition.x = dark ? 1 : 0
    scene.background.contents = paper(dark: dark)
    scene.lightingEnvironment.contents = surroundings(dark: dark)
    scene.lightingEnvironment.intensity = dark ? 0.9 : 1.2
  }
}

/// How the camera frames a model: as close as keeps all of it in a frame of a given shape (its width over its
/// height), all the way round when it turns by itself.
final class Framing {
  /// The camera's, across the frame's height, in degrees.
  nonisolated static let angle: Float = 35
  /// Where it looks from.
  nonisolated static let toward = simd_normalize(SIMD3<Float>(0, 0.45, 1))
  nonisolated private static let right = simd_normalize(simd_cross(SIMD3<Float>(0, 1, 0), toward))
  nonisolated private static let up = simd_cross(toward, right)

  /// A spread of its points, from the middle it turns about.
  private(set) var points: [SIMD3<Float>]
  /// It's kept close in its place; if not, it stands in the middle of a wider view.
  let close: Bool
  /// It turns by itself.
  var spins = false
  /// Zoomed by a finger: the camera stays where that left it.
  var byHand = false
  /// What the camera looks at.
  private(set) var mid = SIMD3<Float>.zero
  /// The shape of the frame it was last placed in.
  private var fitted: Float?

  init(points: [SIMD3<Float>], close: Bool) {
    self.points = points
    self.close = close
  }

  struct Home {
    /// What it looks at, how far from there it is, and the shape of the frame that's for.
    let mid: SIMD3<Float>
    let distance: Float
    let shape: Float
  }

  /// The place for a frame of `shape`, or of the outline's own: no taller than wide, at most 4:1.
  nonisolated static func home(_ points: [SIMD3<Float>], shape given: Float? = nil) -> Home? {
    guard !points.isEmpty else { return nil }
    // Its points as the camera sees them: across, up, and toward it.
    let seen = points.map { SIMD3(simd_dot($0, right), simd_dot($0, up), simd_dot($0, toward)) }
    func middle(_ all: [SIMD2<Float>]) -> (at: SIMD2<Float>, size: SIMD2<Float>) {
      let (low, high) = all.reduce((all[0], all[0])) { (simd_min($0.0, $1), simd_max($0.1, $1)) }
      return ((low + high) / 2, high - low)
    }
    // Looked at from the middle of what it shows, so it's centred in its frame.
    let outline = middle(seen.map { SIMD2($0.x, $0.y) })
    let shape = given ?? min(max(outline.size.x / max(outline.size.y, 0.0001), 1), 4)
    // The vertical field of view; the across one is its tangent times the frame's shape.
    let tanUp = tan(angle * .pi / 360)
    let tanAcross = tanUp * shape
    var at = seen.map { SIMD3($0.x - outline.at.x, $0.y - outline.at.y, $0.z) }
    var mid = right * outline.at.x + up * outline.at.y
    // Close as keeps each point in.
    func near() -> Float { at.reduce(-Float.greatestFiniteMagnitude) { max($0, max(abs($1.x) / tanAcross, abs($1.y) / tanUp) + $1.z) } }
    var distance = near()
    // In perspective its near edge looks bigger: centred again on what the camera sees, a few times.
    for _ in 0..<3 {
      let off = middle(at.map { SIMD2($0.x, $0.y) / max(distance - $0.z, 0.0001) }).at * distance
      mid += right * off.x + up * off.y
      at = at.map { SIMD3($0.x - off.x, $0.y - off.y, $0.z) }
      distance = near()
    }
    // A little room round it.
    return Home(mid: mid, distance: distance * 1.06, shape: shape)
  }

  /// The points as they stand at each sixteenth of a turn: a frame that holds them holds it all the way round.
  nonisolated static func allRound(_ points: [SIMD3<Float>]) -> [SIMD3<Float>] {
    let some = stride(from: 0, to: points.count, by: max(1, points.count / 2500)).map { points[$0] }
    return (0..<16).flatMap { k in
      let turn = simd_quatf(angle: Float(k) * .pi / 8, axis: SIMD3(0, 1, 0))
      return some.map { turn.act($0) }
    }
  }

  func home(shape: Float) -> Home? { Self.home(spins ? Self.allRound(points) : points, shape: shape) }

  /// The camera at a home, at once.
  static func put(_ eye: SCNNode, _ home: Home) {
    SCNTransaction.begin()
    SCNTransaction.animationDuration = 0
    eye.simdPosition = home.mid + toward * home.distance
    eye.simdLook(at: home.mid)
    SCNTransaction.commit()
  }

  /// Its frame has this shape now.
  func fit(_ eye: SCNNode?, shape: Float) {
    guard close, !byHand, let eye, fitted != shape, let home = home(shape: shape) else { return }
    fitted = shape
    mid = home.mid
    Self.put(eye, home)
  }

  /// Another model in its place: the camera stays, unless some of it would be out of the frame.
  func take(_ next: [SIMD3<Float>], _ eye: SCNNode?) {
    points = next
    guard close, !byHand, let eye, let shape = fitted, let home = home(shape: shape) else { return }
    let tanUp = tan(Self.angle * .pi / 360)
    let (at, distance) = (mid, simd_length(eye.simdPosition - mid))
    let whole = (spins ? Self.allRound(next) : next).allSatisfy { p in
      let q = p - at
      let ahead = distance - simd_dot(q, Self.toward)
      return ahead > 0 && abs(simd_dot(q, Self.right)) <= tanUp * shape * ahead && abs(simd_dot(q, Self.up)) <= tanUp * ahead
    }
    if whole { return }
    mid = home.mid
    Self.put(eye, home)
  }
}

/// Builds a model's scene: its mesh in its material, centred, a camera that frames it, the studio's
/// lights and its floor.
enum ModelScene {
  /// A scene and the shape of the frame it's made for: 4:3, or with `tight` its outline's own (no
  /// taller than wide, at most 4:1), the camera as close as keeps every point in that frame.
  struct Made {
    let scene: SCNScene
    let aspect: CGFloat
    let framing: Framing
  }

  /// A model's geometry in its material, and its bounds.
  struct Part {
    let geometry: SCNGeometry?
    let loaded: SCNNode?
    let low: SIMD3<Float>
    let high: SIMD3<Float>
    let points: [SIMD3<Float>]
  }

  static func part(_ file: URL, ext: String, look: ModelLook) async throws -> Part {
    if ext == "usdz" || ext == "usd" {
      let loaded = try SCNScene(url: file)
      let node = SCNNode()
      for child in loaded.rootNode.childNodes { node.addChildNode(child) }
      let (a, b) = node.boundingBox
      let (low, high) = (SIMD3(Float(a.x), Float(a.y), Float(a.z)), SIMD3(Float(b.x), Float(b.y), Float(b.z)))
      let m = Studio.material(look, printed: false, floor: low.y)
      node.enumerateHierarchy { n, _ in
        if let g = n.geometry { g.materials = [m] }
      }
      let corners = [low, high].flatMap { a in [low, high].flatMap { b in [low, high].map { c in SIMD3(a.x, b.y, c.z) } } }
      return Part(geometry: nil, loaded: node, low: low, high: high, points: corners)
    }
    let mesh = try await Models.read(file, ext: ext, up: look.up)
    let vertices = SCNGeometrySource(
      data: mesh.vertices, semantic: .vertex, vectorCount: mesh.count, usesFloatComponents: true, componentsPerVector: 3,
      bytesPerComponent: 4, dataOffset: 0, dataStride: 12)
    let normals = SCNGeometrySource(
      data: mesh.normals, semantic: .normal, vectorCount: mesh.count, usesFloatComponents: true, componentsPerVector: 3,
      bytesPerComponent: 4, dataOffset: 0, dataStride: 12)
    let indices = (0..<UInt32(mesh.count)).map { $0 }
    let geometry = SCNGeometry(sources: [vertices, normals], elements: [SCNGeometryElement(indices: indices, primitiveType: .triangles)])
    // STL, 3MF and OBJ are printing files, in mm.
    let printed = ["stl", "3mf", "obj"].contains(ext)
    geometry.materials = [Studio.material(look, printed: printed, floor: mesh.low.y)]
    var points: [SIMD3<Float>] = []
    // Up to 20k of its points, enough to frame it by.
    let step = max(1, mesh.count / 20000)
    mesh.vertices.withUnsafeBytes { raw in
      let f = raw.bindMemory(to: Float.self)
      for i in stride(from: 0, to: mesh.count, by: step) { points.append(SIMD3(f[i * 3], f[i * 3 + 1], f[i * 3 + 2])) }
    }
    return Part(geometry: geometry, loaded: nil, low: mesh.low, high: mesh.high, points: points)
  }

  static func make(_ file: URL, ext: String, tight: Bool = false, look: ModelLook = ModelLook()) async throws -> Made {
    let made = try await part(file, ext: ext, look: look)
    let scene = SCNScene()
    let model = SCNNode()
    model.name = "model"
    if let g = made.geometry { model.geometry = g }
    if let loaded = made.loaded { model.addChildNode(loaded) }
    let (low, high) = (made.low, made.high)
    let center = (low + high) / 2
    let framing = Framing(points: made.points.map { $0 - center }, close: tight)
    let radius = max(simd_length(high - low) / 2, 0.0001)
    // Turned about its own middle.
    model.pivot = SCNMatrix4MakeTranslation(center.x, center.y, center.z)
    let turn = SCNNode()
    turn.name = "turn"
    turn.addChildNode(model)
    scene.rootNode.addChildNode(turn)
    // Where its middle was, so a model swapped in stands on the same floor (`swap`).
    let middle = SCNNode()
    middle.name = "middle"
    middle.simdPosition = center
    scene.rootNode.addChildNode(middle)

    let camera = SCNCamera()
    camera.fieldOfView = CGFloat(Framing.angle)
    camera.zNear = Double(radius) * 0.01
    camera.zFar = Double(radius) * 100
    // AgX-like: high dynamic range, its own exposure, no adaptation.
    camera.wantsHDR = true
    camera.wantsExposureAdaptation = false
    camera.exposureOffset = 0
    camera.whitePoint = 1.6
    let eye = SCNNode()
    eye.name = "eye"
    eye.camera = camera
    var aspect: CGFloat = 4 / 3
    if tight, let home = Framing.home(framing.points) {
      // Where it's drawn fits it again to the frame it gets (`Framing.fit`).
      aspect = CGFloat(home.shape)
      camera.projectionDirection = .vertical
      Framing.put(eye, home)
    } else {
      let distance = radius / sin(Framing.angle * .pi / 360) * 1.12
      eye.simdPosition = SIMD3(0, distance * 0.45, distance)
      eye.simdLook(at: .zero)
    }
    scene.rootNode.addChildNode(eye)
    light(scene, radius: radius, floor: low.y - center.y)
    Studio.dress(scene, dark: UITraitCollection.current.userInterfaceStyle == .dark)
    await prepared(scene)
    return Made(scene: scene, aspect: aspect, framing: framing)
  }

  /// Renders nothing: what SceneKit makes for a scene's first frame (its materials' shaders, the
  /// mesh on the GPU), made here on a thread of its own before the scene is shown. Shown unprepared,
  /// the chat's first layout of it waited on SceneKit's render thread making them (on the phone, a
  /// 268 ms freeze scrolling up to a model).
  private static let warmer = MTLCreateSystemDefaultDevice().map { SCNRenderer(device: $0, options: nil) }

  static func prepared(_ scene: SCNScene) async {
    guard let warmer else { return }
    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
      warmer.prepare([scene]) { _ in done.resume() }
    }
  }

  /// The studio's lights, round the camera as the render extension's hero shot has them: the key
  /// (its shadow soft on the floor), the top (a softer one where the model meets the floor) and the
  /// low graze that shows a print's layers; the fill and rim are its surroundings'. The floor takes
  /// their shadows and nothing else.
  private static func light(_ scene: SCNScene, radius: Float, floor: Float) {
    func directional(_ name: String, _ intensity: CGFloat, _ color: UIColor, shadow: (radius: CGFloat, alpha: CGFloat)?) -> SCNNode {
      let node = SCNNode()
      node.name = name
      let l = SCNLight()
      l.type = .directional
      l.intensity = intensity
      l.color = color
      if let shadow {
        l.castsShadow = true
        l.shadowMode = .deferred
        l.shadowMapSize = CGSize(width: 2048, height: 2048)
        l.shadowSampleCount = 32
        l.shadowRadius = shadow.radius
        l.shadowColor = UIColor(white: 0, alpha: shadow.alpha)
        l.orthographicScale = CGFloat(radius) * 1.3
        l.zNear = CGFloat(radius) * 0.1
        l.zFar = CGFloat(radius) * 12
        l.automaticallyAdjustsShadowProjection = false
      }
      node.light = l
      scene.rootNode.addChildNode(node)
      return node
    }
    let warm = UIColor(red: 1, green: 0.99, blue: 0.97, alpha: 1)
    Studio.place(directional("key", 1900, warm, shadow: (12, 0.42)), azimuth: -17, elevation: 45, distance: radius * 6)
    Studio.place(directional("top", 800, .white, shadow: (28, 0.32)), azimuth: 0, elevation: 85, distance: radius * 6)
    Studio.place(directional("graze", 400, warm, shadow: nil), azimuth: -72, elevation: 8, distance: radius * 6)
    let ground = SCNFloor()
    ground.reflectivity = 0
    let m = SCNMaterial()
    m.lightingModel = .shadowOnly
    ground.materials = [m]
    let floorNode = SCNNode(geometry: ground)
    floorNode.name = "floor"
    floorNode.simdPosition = SIMD3(0, floor, 0)
    scene.rootNode.addChildNode(floorNode)
  }

  /// Another model in place of the one shown (a part rebuilt): its geometry where the old one's was,
  /// moved as that one was, its turn kept, and the camera while all of it shows.
  static func swap(_ shown: Made, with made: Part) {
    let scene = shown.scene
    guard let model = scene.rootNode.childNode(withName: "model", recursively: true) else { return }
    model.childNodes.forEach { $0.removeFromParentNode() }
    model.geometry = made.geometry
    if let loaded = made.loaded { model.addChildNode(loaded) }
    if let middle = scene.rootNode.childNode(withName: "middle", recursively: false)?.simdPosition {
      scene.rootNode.childNode(withName: "floor", recursively: false)?.simdPosition.y = made.low.y - middle.y
      shown.framing.take(made.points.map { $0 - middle }, scene.rootNode.childNode(withName: "eye", recursively: false))
    }
  }
}

/// SceneKit's view, which says the size it's laid at.
final class StudioView: SCNView {
  var laid: (CGSize) -> Void = { _ in }

  override func layoutSubviews() {
    super.layoutSubviews()
    if bounds.width > 0, bounds.height > 0 { laid(bounds.size) }
  }
}

/// SceneKit's view of a model. Inline, its own gestures: a sideways drag turns it, a pinch zooms,
/// a tap calls `tapped`. Full screen, SceneKit's camera control.
struct ModelCanvas: UIViewRepresentable {
  #if DEBUG
    /// How many models are being read or made ready to show: a picture waits for them.
    static var going = 0
  #endif

  let scene: SCNScene
  let framing: Framing
  let inline: Bool
  let tapped: (() -> Void)?
  @Environment(\.colorScheme) private var scheme

  func makeUIView(context: Context) -> SCNView {
    let view = StudioView(frame: .zero, options: nil)
    view.backgroundColor = .clear
    view.antialiasingMode = .multisampling4X
    Studio.dress(scene, dark: scheme == .dark)
    var eye = scene.rootNode.childNode(withName: "eye", recursively: false)
    if inline {
      let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.pan(_:)))
      pan.delegate = context.coordinator
      view.addGestureRecognizer(pan)
      view.addGestureRecognizer(UIPinchGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.pinch(_:))))
      view.addGestureRecognizer(UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tap)))
      view.laid = { [framing, eye] in framing.fit(eye, shape: Float($0.width / $0.height)) }
    } else if let own = eye?.clone() {
      // A camera of its own, so turning it here leaves the inline view as it was.
      own.name = "whole"
      if let camera = own.camera?.copy() as? SCNCamera {
        camera.projectionDirection = .vertical
        own.camera = camera
      }
      scene.rootNode.addChildNode(own)
      eye = own
      // Fitted to the screen, and again as that's turned, till a finger has moved it.
      var put: SIMD3<Float>?
      view.laid = { [framing, own] in
        guard put == nil || put == own.simdPosition, let home = framing.home(shape: Float($0.width / $0.height)) else { return }
        Framing.put(own, home)
        put = own.simdPosition
      }
      view.allowsCameraControl = true
      view.defaultCameraController.interactionMode = .orbitTurntable
      view.defaultCameraController.inertiaEnabled = true
    }
    // Its own renderer's pipelines made off the main thread, the scene shown once they are: a view
    // made again as the chat scrolls back to it never makes the main thread wait on them.
    nonisolated(unsafe) let shown = (view: view, scene: scene, pov: eye)
    #if DEBUG
      Self.going += 1
    #endif
    view.prepare([scene]) { _ in
      DispatchQueue.main.async {
        shown.view.scene = shown.scene
        shown.view.pointOfView = shown.pov
        #if DEBUG
          Self.going -= 1
        #endif
      }
    }
    return view
  }

  func updateUIView(_ view: SCNView, context: Context) {
    Studio.dress(scene, dark: scheme == .dark)
  }

  static func dismantleUIView(_ view: SCNView, coordinator: Coordinator) {
    if view.pointOfView?.name == "whole" { view.pointOfView?.removeFromParentNode() }
  }

  func makeCoordinator() -> Coordinator { Coordinator(scene: scene, framing: framing, tapped: tapped) }

  final class Coordinator: NSObject, UIGestureRecognizerDelegate {
    let turn: SCNNode?
    let eye: SCNNode?
    let framing: Framing
    let tapped: (() -> Void)?
    private var start: Float = 0
    private var distance: SIMD3<Float> = .zero

    init(scene: SCNScene, framing: Framing, tapped: (() -> Void)?) {
      self.framing = framing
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
      if g.state == .began {
        // A finger on it stops its turning by itself.
        if turn.hasActions {
          turn.simdEulerAngles.y = turn.presentation.simdEulerAngles.y
          turn.removeAllActions()
        }
        start = turn.simdEulerAngles.y
      }
      let width = Float(max(g.view?.bounds.width ?? 1, 1))
      turn.simdEulerAngles.y = start + Float(g.translation(in: g.view).x) / width * .pi * 2
    }

    @objc func pinch(_ g: UIPinchGestureRecognizer) {
      guard let eye else { return }
      if g.state == .began {
        distance = eye.simdPosition - framing.mid
        framing.byHand = true
      }
      let scale = Float(min(max(g.scale, 0.2), 5))
      eye.simdPosition = framing.mid + distance / scale
    }

    @objc func tap() { tapped?() }
  }
}
