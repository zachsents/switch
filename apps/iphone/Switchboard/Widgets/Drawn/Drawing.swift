import CoreText
import MetalKit
import SwiftUI

// What the engine draws itself: a canvas's ops and a shader's frames.

/// A canvas: what the engine draws in its box, once, again as it changes, and as often as the last
/// drawing asked, while it's in sight. Fingers on it are told as a pointer's.
struct JotCanvas: View {
  let node: JotNode
  let seq: Int
  @Environment(\.jot) private var widget
  @Environment(\.displayScale) private var pixels
  @Environment(\.scenePhase) private var phase
  @State private var clock = FrameClock()
  @State private var drawing: Jot.Drawing?
  @State private var seen = true

  private struct Asked: Equatable {
    let seq: Int
    let size: CGSize
    let on: Bool
    let dark: Bool
  }

  @Environment(\.colorScheme) private var scheme
  @State private var size = CGSize.zero

  var body: some View {
    Canvas { context, _ in
      guard let drawing else { return }
      context.withCGContext { cg in
        cg.scaleBy(x: SIS.scale, y: SIS.scale)
        for op in drawing.ops { Painter.paint(op, in: cg) }
      }
    }
    .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
    .onScrollVisibilityChange(threshold: 0.01) { seen = $0 }
    .modifier(JotPointer(node: node, size: size))
    .onChange(of: Asked(seq: seq, size: size, on: seen && phase != .background, dark: scheme == .dark), initial: true) { _, asked in
      guard asked.on, asked.size.width > 0, asked.size.height > 0 else { return clock.stop() }
      clock.run { draw(asked.size) }
    }
    .onDisappear { clock.stop() }
  }

  /// Draws a frame, and says how long till the next.
  private func draw(_ size: CGSize) -> Double? {
    let k = SIS.scale
    let next = widget?.canvas(node.id, Jot.Frame(t: clock.ran, w: size.width / k, h: size.height / k, scale: pixels * k))
    if next != drawing { drawing = next }
    return next?.again
  }
}

/// Runs a frame when it's due, on the screen's own beat.
@MainActor final class FrameClock: NSObject {
  private var link: CADisplayLink?
  private var frame: () -> Double? = { nil }
  private var due: CFTimeInterval = 0
  private let began = CACurrentMediaTime()

  /// Seconds since it was made.
  var ran: Double { CACurrentMediaTime() - began }

  /// Draws now, then `frame`'s answer (ms) after, till it answers none.
  func run(_ frame: @escaping () -> Double?) {
    self.frame = frame
    step(CACurrentMediaTime())
  }

  func stop() {
    link?.invalidate()
    link = nil
    frame = { nil }
  }

  private func step(_ now: CFTimeInterval) {
    guard let again = frame() else {
      link?.invalidate()
      link = nil
      return
    }
    due = now + max(0, again) / 1000
    if link == nil {
      let link = CADisplayLink(target: self, selector: #selector(beat(_:)))
      link.add(to: .main, forMode: .common)
      self.link = link
    }
  }

  @objc private func beat(_ link: CADisplayLink) { if link.timestamp + link.duration / 2 >= due { step(link.timestamp) } }
}

/// A finger on a Canvas or a Shader as a pointer: a tap is down and up; a drag moves it, once it's
/// sideways or has rested, so a swipe up the page is still the page's.
struct JotPointer: ViewModifier {
  let node: JotNode
  let size: CGSize
  @Environment(\.jot) private var widget
  @Environment(\.jotInert) private var inert

  func body(content: Content) -> some View {
    if inert {
      content
    } else {
      content
        .contentShape(.rect)
        .gesture(
          SpatialTapGesture().onEnded { tap in
            told("down", tap.location)
            told("up", tap.location)
          }
        )
        // One that's dragged tells both by its drag.
        .gesture(
          JotPan(axis: .both, tall: .infinity, on: node.own.on.drag == nil) { phase, at, by, _ in
            switch phase {
            case .start:
              told("down", CGPoint(x: at.x - by.x, y: at.y - by.y))
              told("move", at)
            case .move: told("move", at)
            case .end: told("up", at)
            case .cancel: told("leave", at)
            }
          }
        )
        .onContinuousHover { phase in
          switch phase {
          case .active(let at): told("move", at)
          case .ended: told("leave", .zero)
          }
        }
    }
  }

  private func told(_ kind: String, _ at: CGPoint) { widget?.send(node.id, .pointer(kind, CGPoint(x: at.x / SIS.scale, y: at.y / SIS.scale))) }
}

extension Jot.Own {
  /// What a drag's step is to a Canvas or a Shader, as a pointer.
  func pointed(_ phase: Jot.Phase) -> String? {
    switch part {
    case .canvas, .shader: phase == .start ? "down" : phase == .move ? "move" : phase == .end ? "up" : "leave"
    default: nil
    }
  }
}

/// A canvas's ops on a CoreGraphics context whose y runs down.
enum Painter {
  static func paint(_ op: Jot.Op, in cg: CGContext) {
    cg.saveGState()
    defer { cg.restoreGState() }
    switch op {
    case .fill(let d, let ink, let alpha):
      cg.setAlpha(alpha)
      fill(outline(d), ink, in: cg)
    case .text(let words):
      cg.setAlpha(words.alpha ?? 1)
      text(words, in: cg)
    }
  }

  /// Steps in a row: 0 moves, 1 a line, 2 a curve, 3 closes.
  static func outline(_ d: [CGFloat]) -> CGPath {
    let path = CGMutablePath()
    var i = 0
    while i < d.count {
      switch d[i] {
      case 0 where i + 2 < d.count:
        path.move(to: CGPoint(x: d[i + 1], y: d[i + 2]))
        i += 3
      case 1 where i + 2 < d.count && !path.isEmpty:
        path.addLine(to: CGPoint(x: d[i + 1], y: d[i + 2]))
        i += 3
      case 2 where i + 6 < d.count && !path.isEmpty:
        path.addCurve(to: CGPoint(x: d[i + 5], y: d[i + 6]), control1: CGPoint(x: d[i + 1], y: d[i + 2]), control2: CGPoint(x: d[i + 3], y: d[i + 4]))
        i += 7
      case 3:
        if !path.isEmpty { path.closeSubpath() }
        i += 1
      default: return path
      }
    }
    return path
  }

  private static func color(_ hex: String) -> CGColor {
    let (r, g, b, a) = JotInk.parts(hex)
    return CGColor(srgbRed: r, green: g, blue: b, alpha: a)
  }

  private static func matrix(_ m: [CGFloat]) -> CGAffineTransform {
    m.count == 6 ? CGAffineTransform(a: m[0], b: m[1], c: m[2], d: m[3], tx: m[4], ty: m[5]) : .identity
  }

  private static func fill(_ path: CGPath, _ ink: Jot.Ink, in cg: CGContext) {
    cg.addPath(path)
    if case .flat(let hex) = ink {
      cg.setFillColor(color(hex))
      return cg.fillPath(using: .winding)
    }
    cg.clip(using: .winding)
    pour(ink, in: cg)
  }

  /// A gradient over all there's a clip for.
  private static func pour(_ ink: Jot.Ink, in cg: CGContext) {
    let past: CGGradientDrawingOptions = [.drawsBeforeStartLocation, .drawsAfterEndLocation]
    switch ink {
    case .flat: break
    case .linear(let p, let stops, let m):
      guard p.count == 4, let g = gradient(stops) else { return }
      cg.concatenate(matrix(m))
      cg.drawLinearGradient(g, start: CGPoint(x: p[0], y: p[1]), end: CGPoint(x: p[2], y: p[3]), options: past)
    case .radial(let p, let stops, let m):
      guard p.count == 6, let g = gradient(stops) else { return }
      cg.concatenate(matrix(m))
      cg.drawRadialGradient(
        g, startCenter: CGPoint(x: p[3], y: p[4]), startRadius: max(0, p[5]), endCenter: CGPoint(x: p[0], y: p[1]), endRadius: max(0, p[2]), options: past)
    case .conic(let p, let stops, let m):
      guard p.count == 3, let g = gradient(stops) else { return }
      cg.concatenate(matrix(m))
      CGContextDrawConicGradient(cg, g, CGPoint(x: p[0], y: p[1]), p[2])
    }
  }

  /// Stops in order; one on its own is its color throughout.
  private static func gradient(_ stops: [Jot.Stop]) -> CGGradient? {
    guard let first = stops.first else { return nil }
    let all = stops.count > 1 ? stops : [first, first]
    let at = stops.count > 1 ? all.map { min(1, max(0, $0.at)) } : [0, 1]
    return CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: all.map { color($0.ink) } as CFArray, locations: at)
  }

  private static func font(_ words: Jot.Op.Words) -> CTFont {
    let weight: UIFont.Weight =
      switch words.weight {
      case 700...: .bold
      case 600...: .semibold
      case 500...: .medium
      case ..<400: .light
      default: .regular
      }
    let base = UIFont.systemFont(ofSize: words.size, weight: weight).fontDescriptor
    let design: UIFontDescriptor.SystemDesign =
      switch words.family {
      case .sans: .default
      case .serif: .serif
      case .mono: .monospaced
      case .rounded: .rounded
      }
    return UIFont(descriptor: base.withDesign(design) ?? base, size: words.size) as CTFont
  }

  private static func text(_ words: Jot.Op.Words, in cg: CGContext) {
    let font = font(words)
    let line = CTLineCreateWithAttributedString(
      NSAttributedString(string: words.t, attributes: [.init(kCTFontAttributeName as String): font, .init(kCTForegroundColorFromContextAttributeName as String): true]))
    var (up, down): (CGFloat, CGFloat) = (0, 0)
    let own = CGFloat(CTLineGetTypographicBounds(line, &up, &down, nil))
    guard own > 0 else { return }
    let stretch = (words.width ?? own) / own
    let x: CGFloat =
      switch words.align {
      case .start: 0
      case .center: -own / 2
      case .end: -own
      }
    let y: CGFloat =
      switch words.base {
      case .middle: (up - down) / 2
      case .alphabetic: 0
      case .top: up
      case .bottom: -down
      }
    // Letters stand up on a context whose y runs down: each flipped about its line's foot.
    let stand = CGAffineTransform(translationX: x, y: y).concatenating(CGAffineTransform(scaleX: stretch, y: 1)).concatenating(matrix(words.m))
    let flip = CGAffineTransform(scaleX: 1, y: -1)
    if case .flat(let hex) = words.ink {
      cg.setFillColor(color(hex))
      cg.concatenate(flip.concatenating(stand))
      cg.textMatrix = .identity
      cg.textPosition = .zero
      CTLineDraw(line, cg)
    } else {
      let all = CGMutablePath()
      for run in CTLineGetGlyphRuns(line) as? [CTRun] ?? [] {
        let count = CTRunGetGlyphCount(run)
        var glyphs = [CGGlyph](repeating: 0, count: count)
        var places = [CGPoint](repeating: .zero, count: count)
        CTRunGetGlyphs(run, CFRange(), &glyphs)
        CTRunGetPositions(run, CFRange(), &places)
        let attributes = CTRunGetAttributes(run) as NSDictionary
        let used = (attributes[kCTFontAttributeName as String] as! CTFont?) ?? font
        for (glyph, at) in zip(glyphs, places) {
          if let path = CTFontCreatePathForGlyph(used, glyph, nil) { all.addPath(path, transform: CGAffineTransform(translationX: at.x, y: at.y).concatenating(flip.concatenating(stand))) }
        }
      }
      fill(all, words.ink, in: cg)
    }
  }
}

// MARK: Shaders

/// A fragment shader over its box, a frame at a time while it's in sight; one that doesn't compile is
/// told as a fault, with its line.
struct JotShader: View {
  let node: JotNode
  let msl: String
  @Environment(\.jot) private var widget
  @Environment(\.scenePhase) private var phase
  @Environment(\.accessibilityReduceMotion) private var still
  @State private var seen = true
  @State private var size = CGSize.zero

  var body: some View {
    MetalFrames(
      msl: msl, on: seen && phase != .background, still: still,
      uniforms: { t, size, pixels in
        let k = SIS.scale
        return widget?.shader(node.id, Jot.Frame(t: t, w: size.width / k, h: size.height / k, scale: pixels * k)) ?? []
      }, failed: { widget?.send(node.id, .fault($0, line: $1)) }
    )
    .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
    .onScrollVisibilityChange(threshold: 0.01) { seen = $0 }
    .modifier(JotPointer(node: node, size: size))
  }
}

private struct MetalFrames: UIViewRepresentable {
  let msl: String
  let on: Bool
  let still: Bool
  let uniforms: (Double, CGSize, CGFloat) -> [Float]
  let failed: (String, Int?) -> Void

  func makeCoordinator() -> Drawer { Drawer() }

  func makeUIView(context: Context) -> MTKView {
    let view = MTKView(frame: .zero, device: Drawer.device)
    view.colorPixelFormat = .bgra8Unorm
    view.isOpaque = false
    view.backgroundColor = .clear
    view.clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)
    // Read back when a picture's taken of it.
    view.framebufferOnly = false
    view.delegate = context.coordinator
    view.isPaused = true
    view.enableSetNeedsDisplay = true
    return view
  }

  func updateUIView(_ view: MTKView, context: Context) {
    let drawer = context.coordinator
    drawer.uniforms = uniforms
    drawer.compile(msl, view, failed)
    // Reduced motion: a frame at a time, only as something changes.
    let runs = on && !still
    view.enableSetNeedsDisplay = !runs
    view.isPaused = !runs
    if !runs { view.setNeedsDisplay() }
  }

  static func dismantleUIView(_ view: MTKView, coordinator: Drawer) {
    view.isPaused = true
    view.delegate = nil
  }

  final class Drawer: NSObject, MTKViewDelegate {
    static let device = MTLCreateSystemDefaultDevice()
    var uniforms: (Double, CGSize, CGFloat) -> [Float] = { _, _, _ in [] }
    private var source: String?
    private var pipeline: (any MTLRenderPipelineState)?
    private let queue = Drawer.device?.makeCommandQueue()
    private let began = CACurrentMediaTime()

    func compile(_ msl: String, _ view: MTKView, _ failed: @escaping (String, Int?) -> Void) {
      guard msl != source, let device = Self.device else { return }
      source = msl
      Task { [weak self, weak view] in
        do {
          guard !msl.isEmpty else { throw Blobs.Failed(reason: "It has no Metal shader") }
          let library = try await device.makeLibrary(source: msl, options: nil)
          let how = MTLRenderPipelineDescriptor()
          how.vertexFunction = library.makeFunction(name: "sh_vs")
          how.fragmentFunction = library.makeFunction(name: "sh_fs")
          how.colorAttachments[0].pixelFormat = .bgra8Unorm
          let made = try await device.makeRenderPipelineState(descriptor: how)
          guard let self, self.source == msl else { return }
          self.pipeline = made
          view?.setNeedsDisplay()
        } catch {
          guard let self, self.source == msl else { return }
          self.pipeline = nil
          let (words, line) = Self.wrong(error)
          failed(words, line)
        }
      }
    }

    /// Metal's first error ("program_source:12:5: error: …") as its words and its line.
    static func wrong(_ error: Error) -> (String, Int?) {
      let all = error.localizedDescription
      if let found = all.firstMatch(of: /program_source:(\d+):\d+: error: ([^\n]+)/) { return (String(found.output.2), Int(found.output.1)) }
      return (all, nil)
    }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

    func draw(in view: MTKView) {
      guard let pipeline, view.bounds.width > 0, let pass = view.currentRenderPassDescriptor, let drawable = view.currentDrawable,
        let buffer = queue?.makeCommandBuffer(), let encoder = buffer.makeRenderCommandEncoder(descriptor: pass)
      else { return }
      let values = uniforms(CACurrentMediaTime() - began, view.bounds.size, view.contentScaleFactor)
      encoder.setRenderPipelineState(pipeline)
      if !values.isEmpty {
        // Room past its end: a struct's own size is rounded up to its alignment.
        let padded = values + [Float](repeating: 0, count: 4 + (4 - values.count % 4) % 4)
        if padded.count * 4 <= 4096 {
          encoder.setFragmentBytes(padded, length: padded.count * 4, index: 0)
        } else {
          encoder.setFragmentBuffer(Self.device?.makeBuffer(bytes: padded, length: padded.count * 4), offset: 0, index: 0)
        }
      }
      encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
      encoder.endEncoding()
      buffer.present(drawable)
      buffer.commit()
    }
  }
}
