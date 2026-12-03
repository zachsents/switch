// The iPhone's link finder (AutoLink.swift) against scripts/autolink-cases.json: a user's words
// plain, an agent's as Foundation's Markdown reads them, and a paste into the box.
import Foundation

struct Cases: Decodable {
  struct Link: Decodable {
    let `in`: String
    let only: String?
    let out: [[String]]
  }
  struct Paste: Decodable {
    let before: String
    let paste: String
    let after: String
    let out: String
  }
  let links: [Link]
  let paste: [Paste]
}

func links(_ s: AttributedString) -> [[String]] {
  s.runs.compactMap { r in r.link.map { [String(s[r.range].characters), $0.absoluteString] } }
}

let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
let markdown = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
var failed = 0
func check(_ got: some Equatable & CustomStringConvertible, _ want: some Equatable & CustomStringConvertible, _ what: String) {
  guard "\(got)" != "\(want)" else { return }
  failed += 1
  print("FAIL \(what)\n  got:  \(got)\n  want: \(want)")
}
for c in cases.links {
  if c.only != "markdown" { check(links(AutoLink.linked(AttributedString(c.in))), c.out, "plain \(c.in.debugDescription)") }
  if c.only != "plain" {
    // Code fences are a block of their own (Markdown.blocks), never read as words.
    let words = c.in.hasPrefix("```") ? "" : c.in
    check(links(AutoLink.linked(try AttributedString(markdown: words, options: markdown))), c.out, "markdown \(c.in.debugDescription)")
  }
}
for c in cases.paste {
  let new = c.before + c.paste + c.after
  check(AutoLink.spaced(from: c.before + c.after, to: new)?.text ?? new, c.out, "paste \(c.paste.debugDescription)")
}
print(failed == 0 ? "autolink: \(cases.links.count + cases.paste.count) cases pass" : "autolink: \(failed) failed")
exit(failed == 0 ? 0 : 1)
