import SwiftUI

/// A document's Markdown: the chat's drawing of it, and its tables as tables.
struct JotMarkdown: View {
  let md: String

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      ForEach(Array(MarkdownTable.pieces(MarkdownTable.plain(md)).enumerated()), id: \.offset) { _, piece in
        switch piece {
        case .words(let words): Markdown(words).tint(SIS.ink)
        case .table(let table): JotTable(table: table)
        }
      }
    }
    .foregroundStyle(SIS.ink)
    .textSelection(.enabled)
    .environment(\.markdownPage, true)
  }
}

/// Its columns share the width and their words wrap: it never slides sideways.
private struct JotTable: View {
  let table: MarkdownTable

  var body: some View {
    Grid(alignment: .topLeading, horizontalSpacing: 16, verticalSpacing: 0) {
      row(table.head, head: true)
      ForEach(Array(table.rows.enumerated()), id: \.offset) { _, cells in
        Rectangle().fill(SIS.hair).frame(height: SIS.line).gridCellUnsizedAxes(.horizontal)
        row(cells, head: false)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func row(_ cells: [String], head: Bool) -> some View {
    GridRow {
      ForEach(Array(cells.enumerated()), id: \.offset) { i, words in
        let side = table.sides[i]
        Text(Markdown.grounded(Markdown.attributed(words)))
          .font(SIS.text(head ? SIS.Size.caption : SIS.Size.body, weight: head ? .semibold : .regular))
          .foregroundStyle(head ? SIS.ink2 : SIS.ink)
          .multilineTextAlignment(side == .trailing ? .trailing : side == .center ? .center : .leading)
          .padding(.vertical, 6)
          .gridColumnAlignment(side)
      }
    }
  }
}

/// A table written in Markdown: a line of cells, a line of dashes, and the lines of cells after it.
nonisolated struct MarkdownTable: Equatable {
  nonisolated enum Piece: Equatable { case words(String), table(MarkdownTable) }

  var head: [String]
  var sides: [HorizontalAlignment]
  var rows: [[String]] = []

  /// What the chat's drawing doesn't know, said as what it does: a fence of tildes, and a task's box.
  static func plain(_ md: String) -> String {
    var fence = ""
    return md.components(separatedBy: "\n").map { line in
      let bare = line.trimmingCharacters(in: .whitespaces)
      if !fence.isEmpty {
        guard bare.hasPrefix(fence), bare.allSatisfy({ String($0) == fence.prefix(1) }) else { return line }
        fence = ""
        return "```"
      }
      if bare.hasPrefix("```") || bare.hasPrefix("~~~") {
        fence = String(bare.prefix(3))
        return "```" + bare.drop { String($0) == fence.prefix(1) }
      }
      guard let task = line.firstMatch(of: /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]\s/) else { return line }
      return task.1 + (task.2 == " " ? "☐ " : "☑\u{FE0E} ") + line[task.range.upperBound...]
    }.joined(separator: "\n")
  }

  /// The words and the tables, in order. What's in a fence is code, whatever it looks like.
  static func pieces(_ md: String) -> [Piece] {
    var out: [Piece] = []
    var words: [String] = []
    func flush() {
      let text = words.joined(separator: "\n")
      if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { out.append(.words(text)) }
      words = []
    }
    let lines = md.components(separatedBy: "\n")
    var fenced = false
    var i = 0
    while i < lines.count {
      let line = lines[i]
      if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") { fenced.toggle() }
      if !fenced, line.contains("|"), i + 1 < lines.count, let sides = sides(lines[i + 1]), case let head = cells(line), head.count == sides.count {
        flush()
        var table = MarkdownTable(head: head, sides: sides)
        i += 2
        while i < lines.count, lines[i].contains("|") {
          let row = cells(lines[i])
          // As many as its head has: more are dropped, fewer are empty.
          table.rows.append((0..<head.count).map { $0 < row.count ? row[$0] : "" })
          i += 1
        }
        out.append(.table(table))
        continue
      }
      words.append(line)
      i += 1
    }
    flush()
    return out
  }

  /// Which side each column's words keep to, by its dashes; nil when it isn't a line of dashes.
  private static func sides(_ line: String) -> [HorizontalAlignment]? {
    guard line.contains("|"), line.contains("-") else { return nil }
    var out: [HorizontalAlignment] = []
    for cell in cells(line) {
      let dashes = cell.drop { $0 == ":" }.prefix { $0 == "-" }
      guard !dashes.isEmpty, cell.drop(while: { $0 == ":" }).dropFirst(dashes.count).allSatisfy({ $0 == ":" }) else { return nil }
      out.append(cell.hasSuffix(":") ? (cell.hasPrefix(":") ? .center : .trailing) : .leading)
    }
    return out
  }

  /// A line's cells: between its bars, but for one that's escaped or in code.
  private static func cells(_ line: String) -> [String] {
    var out: [String] = []
    var cell = ""
    var code = false
    var escaped = false
    for c in line.trimmingCharacters(in: .whitespaces) {
      if escaped {
        cell += c == "|" ? "|" : "\\" + String(c)
        escaped = false
      } else if c == "\\" {
        escaped = true
      } else if c == "|", !code {
        out.append(cell)
        cell = ""
      } else {
        if c == "`" { code.toggle() }
        cell.append(c)
      }
    }
    if escaped { cell += "\\" }
    let bare = line.trimmingCharacters(in: .whitespaces)
    if bare.hasPrefix("|") { out = Array(out.dropFirst()) }
    if !cell.trimmingCharacters(in: .whitespaces).isEmpty || !bare.hasSuffix("|") { out.append(cell) }
    return out.map { $0.trimmingCharacters(in: .whitespaces) }
  }
}
