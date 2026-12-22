import Foundation

/// An agent's words as blocks, line by line: runs of words with the line breaks they were written
/// with, each list item on its own (a Markdown one or a typed bullet), code, images and formulas,
/// and which of them are quoted. Every surface reads the same (`scripts/line-cases.json`, which
/// `scripts/line-cases.sh` holds this to): the desktop's is apps/desktop/src/lines.rs, pages'
/// packages/gateway/src/pages/lines.ts.
nonisolated enum Blocks {
  nonisolated struct Block: Sendable {
    nonisolated enum Kind { case text(String), item(depth: Int, String), code(String), image(alt: String, link: String), math(String) }
    let kind: Kind
    /// Whether a blank line came before it.
    let gap: Bool
    var quoted = false
  }

  // Each made once: a regex literal is parsed from its words again every time it's evaluated, and a
  // chat's bubbles are parsed line by line.
  nonisolated(unsafe) static let image = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/
  nonisolated(unsafe) static let item = /^(\s*)[-*]\s+(.*)$/
  /// A typed bullet, not another after it nor a rule.
  nonisolated(unsafe) static let typed = /^(\s*)[•◦‣⁃∙▪▫·]\s+(?![•◦‣⁃∙▪▫·]|[-*_ \t]+$)(\S.*)$/
  nonisolated(unsafe) static let heading = /^#{1,6}\s+(.*)$/
  nonisolated(unsafe) static let quote = /^(?: {0,3}>[ \t]?)+/

  /// An item's line: its indent and its words.
  static func itemed(_ line: String) -> (indent: Int, words: String)? {
    if let m = line.firstMatch(of: item) { return (m.1.count, String(m.2)) }
    if let m = line.firstMatch(of: typed) { return (m.1.count, String(m.2)) }
    return nil
  }

  /// `formula`: the TeX of a `$$` formula alone on a line, a block of its own (`Math.tokened` held
  /// it out).
  static func read(_ text: String, formula: (String) -> String? = { _ in nil }) -> [Block] {
    var blocks: [Block] = []
    var run: [String] = []
    var gap = false
    var runGap = false
    var quoted = false
    // The indent of the item just before, whose next lines, indented under it, are its own.
    var under: Int?
    func add(_ kind: Block.Kind, gap: Bool) { blocks.append(Block(kind: kind, gap: gap, quoted: quoted)) }
    func flush() {
      if !run.isEmpty { add(.text(run.joined(separator: "\n")), gap: runGap) }
      run = []
    }
    var code: [String]?
    for whole in text.components(separatedBy: "\n") {
      let marks = whole.firstMatch(of: quote)?.0 ?? ""
      // A `>` in code that isn't quoted is the code's.
      let line = code != nil && !quoted ? whole : String(whole.dropFirst(marks.count))
      if marks.isEmpty == quoted, code == nil || quoted {
        // A quote starts or ends here: room round it.
        if let lines = code { add(.code(lines.joined(separator: "\n")), gap: gap) }
        code = nil
        flush()
        quoted.toggle()
        under = nil
        gap = !blocks.isEmpty
      }
      if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") {
        under = nil
        if let lines = code {
          add(.code(lines.joined(separator: "\n")), gap: gap)
          code = nil
        } else {
          flush()
          code = []
        }
        continue
      }
      if code != nil {
        code?.append(line)
        continue
      }
      if line.trimmingCharacters(in: .whitespaces).isEmpty {
        flush()
        under = nil
        gap = !blocks.isEmpty
        continue
      }
      if let tex = formula(line) {
        flush()
        under = nil
        add(.math(tex), gap: gap)
        gap = false
        continue
      }
      // An image (`![alt](/blobs/…)` or a web one) is a block of its own, the words round it on either side.
      let images = line.matches(of: Self.image)
      if !images.isEmpty {
        flush()
        under = nil
        var at = line.startIndex
        for m in images {
          let before = line[at..<m.range.lowerBound].trimmingCharacters(in: .whitespaces)
          if !before.isEmpty { add(.text(before), gap: gap) }
          add(.image(alt: String(m.1), link: String(m.2)), gap: gap && before.isEmpty)
          gap = false
          at = m.range.upperBound
        }
        let after = line[at...].trimmingCharacters(in: .whitespaces)
        if !after.isEmpty { add(.text(after), gap: false) }
        continue
      }
      if let item = itemed(line) {
        flush()
        add(.item(depth: item.indent / 2, item.words), gap: gap)
        under = item.indent
      } else if let indent = under, line.prefix(while: \.isWhitespace).count > indent, let last = blocks.last, case .item(let depth, let words) = last.kind {
        let more = line.trimmingCharacters(in: .whitespaces)
        blocks[blocks.count - 1] = Block(kind: .item(depth: depth, "\(words)\n\(more)"), gap: last.gap, quoted: quoted)
      } else {
        under = nil
        if run.isEmpty { runGap = gap }
        run.append(line)
      }
      gap = false
    }
    if let lines = code { add(.code(lines.joined(separator: "\n")), gap: gap) }
    flush()
    return blocks.isEmpty ? [Block(kind: .text(""), gap: false)] : blocks
  }

  /// A text without the marks at its lines' starts that aren't drawn as its words (a quote's, an
  /// item's), and how many of its characters before `end` are left, spaces aside.
  static func unmarked(_ text: String, before end: String.Index) -> (text: String, count: Int) {
    var out = ""
    var count = 0
    var code = false
    for line in text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
      let marks = code ? 0 : line.firstMatch(of: quote)?.0.count ?? 0
      let rest = String(line.dropFirst(marks))
      let fence = rest.trimmingCharacters(in: .whitespaces).hasPrefix("```")
      let words = code || fence ? rest : itemed(rest)?.words ?? rest
      if fence { code.toggle() }
      out += words + "\n"
      count += line.suffix(words.count).indices.filter { $0 < end && !line[$0].isWhitespace }.count
    }
    return (out, count)
  }
}
