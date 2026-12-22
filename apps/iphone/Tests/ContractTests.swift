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
      "segmented", "select", "field", "when", "wheel", "popup", "menu", "modal", "toast", "swipe", "pager", "feed", "audio",
      "canvas", "shader", "html", "pair", "row", "pick", "tick", "entry", "diff", "gallery", "meter", "chart",
    ]
    XCTAssertEqual(known.filter { !parts.contains($0) }, [], "the sample shows every part")
    XCTAssertEqual(parts.subtracting(known), [], "the app knows every part")
  }

  /// The parts the shared sample leaves out, as view.rs writes them.
  func testPartsTheSampleLeavesOut() throws {
    let all = [
      #"{"id":"v","part":"video","src":"https://a.test/v.mp4","poster":"","controls":true}"#,
      #"{"id":"m","part":"model","src":"https://a.test/m.stl"}"#,
      #"{"id":"w","part":"widget","app":"clock","name":"timers","input":{"a":1}}"#,
    ]
    for json in all { XCTAssertNoThrow(try JSONDecoder().decode(Jot.View.self, from: Data(json.utf8)), json) }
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
    let whole: Set<String> = ["args", "input", "value"]
    missed = missed.filter { name in !name.split(separator: ".").contains { whole.contains(String($0)) } || name.hasSuffix(".value") }
    XCTAssertEqual(missed.sorted(), [])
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
