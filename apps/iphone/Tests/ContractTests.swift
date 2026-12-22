import XCTest

@testable import Switchboard

/// The shared tree as the app reads it: every part of the engine's sample, no field passed over.
@MainActor final class ContractTests: XCTestCase {
  private func names(_ data: Data) -> Set<String> {
    var found: Set<String> = []
    func walk(_ v: JSON) {
      found.insert(v["part"].str)
      v["kids"].array.forEach(walk)
    }
    walk(JSON.parse(data) ?? .null)
    return found
  }

  func testEveryPartReads() throws {
    for opened in [false, true] {
      let data = JotEngine.sampleData(opened: opened)
      do { _ = try JSONDecoder().decode(Jot.View.self, from: data) } catch { XCTFail("opened \(opened): \(error)") }
    }
    let parts = names(JotEngine.sampleData(opened: true))
    let known = [
      "flow", "grid", "over", "scroll", "rule", "text", "icon", "mark", "image", "swatch", "markdown", "code", "key", "switch", "check", "slider",
      "segmented", "select", "field", "when", "wheel", "popup", "menu", "modal", "toast", "swipe", "pager", "feed", "model", "video", "widget", "audio",
      "canvas", "shader", "html", "pair", "row", "pick", "tick", "entry", "diff", "gallery", "meter", "chart",
    ]
    XCTAssertEqual(known.filter { !parts.contains($0) }, [], "the sample shows every part")
    XCTAssertEqual(parts.subtracting(known), [], "the app knows every part")
  }

  /// Each view as its JSON has it, against the names the decoder asked for by the path they're at.
  func testNoFieldIsPassedOver() throws {
    let data = JotEngine.sampleData(opened: true)
    Jot.Fields.asked = []
    _ = try JSONDecoder().decode(Jot.View.self, from: data)
    let asked = Jot.Fields.asked ?? []
    Jot.Fields.asked = nil
    var missed: Set<String> = []
    func walk(_ v: JSON, _ path: [String]) {
      switch v {
      case .object(let o):
        for (key, value) in o {
          let at = path + [key]
          let name = at.suffix(2).joined(separator: ".")
          // What's any JSON inside is handed on whole.
          if !asked.contains(at.joined(separator: ".")), !asked.contains(where: { $0 == path.joined(separator: ".") + ".*" }) { missed.insert(name) }
          walk(value, at)
        }
      case .array(let all): all.forEach { walk($0, path) }
      default: break
      }
    }
    walk(JSON.parse(data) ?? .null, [])
    // A diff's rows are read as any JSON; a shader's `wgsl` is the desktop's, its `msl` the phone's.
    let whole: Set<String> = ["args", "input", "value", "rows"]
    missed = missed.filter { name in !name.split(separator: ".").contains { whole.contains(String($0)) } || name.hasSuffix(".value") }
    missed.remove("kids.wgsl")
    XCTAssertEqual(missed.sorted(), [])
  }

  /// Compared as text (a model's values since its last build), one value can't look like another.
  func testAValueIsAlwaysTheSameText() {
    let value: JSON = ["width": 40, "hole": 5, "fillet": true, "finish": "matte"]
    XCTAssertEqual(value.text, #"{"fillet":true,"finish":"matte","hole":5,"width":40}"#)
    for _ in 0..<50 { XCTAssertEqual(JSON.parse(value.data)?.text, value.text) }
  }

  func testASlidersFigureInItsParts() {
    func parts(_ t: String) -> [String] { let (a, b, c) = Drum.dialed(t); return [a, b, c] }
    XCTAssertEqual(parts("$500"), ["$", "500", ""])
    XCTAssertEqual(parts("40 mm"), ["", "40", " mm"])
    XCTAssertEqual(parts("$-1,250.5k"), ["$", "-1,250.5", "k"])
    XCTAssertEqual(parts("Any"), ["Any", "", ""])
  }

  func testAScaleReachesItsMarksAndItsValues() {
    let scale = ChartScale([2, 9.8], marks: [10, 0, 5, 5], zero: true)
    XCTAssertEqual([scale.lo, scale.hi], [0, 10])
    XCTAssertEqual(scale.ticks, [0, 5, 10])
    XCTAssertEqual(ChartScale([2, 9.8], marks: [0, 5], zero: true).hi, 9.8)
    XCTAssertEqual(ChartScale([62, 68], marks: [60, 70], zero: false).lo, 60)
  }

  func testCaptions() {
    let cues = Captions.parse("WEBVTT\n\n1\n00:01.000 --> 00:02.500 line:0\n<v Ann>Hello &amp; hi\nthere\n\n01:00:00.000 --> 01:00:01.000\nLate")
    XCTAssertEqual(cues, [.init(from: 1, to: 2.5, words: "Hello & hi\nthere"), .init(from: 3600, to: 3601, words: "Late")])
  }

  func testJpegsAreCutFromAStream() {
    var cutter = MotionJpeg.Cutter()
    let one = Data([0xFF, 0xD8, 0xFF, 1, 2, 0xFF, 0xD9])
    let two = Data([0xFF, 0xD8, 0xFF, 3, 0xFF, 0xD9])
    XCTAssertEqual(cutter.add(Data("--x\r\n".utf8) + one.prefix(6)), [])
    XCTAssertEqual(cutter.add(one.suffix(1) + Data("\r\n--x\r\n".utf8) + two), [one, two])
  }

  func testSvgSizes() {
    XCTAssertEqual(SvgDrawer.size("<svg width=\"40\" height='20px' viewBox='0 0 4 2'>"), CGSize(width: 40, height: 20))
    XCTAssertEqual(SvgDrawer.size("<svg viewBox=\"0 0 24 12\">"), CGSize(width: 24, height: 12))
  }
}
