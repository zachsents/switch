// The iPhone's Blocks against the cases every surface shares (scripts/line-cases.json), compiled
// with it by scripts/line-cases.sh.
import Foundation

struct Case: Decodable {
  let `in`: String
  let out: [String]
}

/// What shows, a line each: `> ` in a quote, a list's items by their bullets, "` " in code.
func outline(_ text: String) -> [String] {
  Blocks.read(text).flatMap { block -> [String] in
    func lines(_ words: String, _ first: String, _ rest: String) -> [String] {
      words.components(separatedBy: "\n").enumerated().map { n, line in (n == 0 ? first : rest) + line }
    }
    let shown: [String]
    switch block.kind {
    case .text(let words): shown = lines(words, "", "").map { $0.trimmingCharacters(in: .whitespaces) }
    case .item(let depth, let words):
      let lead = String(repeating: "  ", count: depth)
      shown = lines(words, lead + "• ", lead + "  ")
    case .code(let words): shown = lines(words, "` ", "` ")
    case .image, .math: shown = []
    }
    // Foundation reads what's in a line; its marks aren't these cases'.
    return shown.map { (block.quoted ? "> " : "") + ($0.hasPrefix("`  ") || $0.hasPrefix("` ") ? $0 : $0.replacing("**", with: "").replacing("`", with: "")) }
  }
}

let cases = try JSONDecoder().decode([Case].self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
var failed = 0
@MainActor func check(_ got: some Equatable, _ want: some Equatable, _ what: String) {
  guard "\(got)" != "\(want)" else { return }
  failed += 1
  print("FAIL \(what)\n  got:  \(got)\n  want: \(want)")
}
for c in cases { check(outline(c.in), c.out, c.in.debugDescription) }
let quoted = "> a b:\n> • c d\n- e"
let at = quoted.range(of: "d")!.lowerBound
let (words, count) = Blocks.unmarked(quoted, before: at)
check(words, "a b:\nc d\ne\n", "unmarked")
check(count, 4, "unmarked before")
print(failed == 0 ? "lines: \(cases.count) cases pass" : "lines: \(failed) failed")
exit(failed == 0 ? 0 : 1)
