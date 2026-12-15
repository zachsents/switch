import QuickLook
import SwiftUI

/// Markdown in chat, as SwiftUI's Text shows it: inline styles and links, headings as bold lines,
/// list items as bullets on rows of their own and code fences in mono. From Switchboard's iPhone app.
struct Markdown: View {
  let text: String

  /// Whether it takes the width it's given, or only what its words need (in a bubble).
  let fill: Bool
  /// Tapbacks on its words, drawn on them.
  let marks: [WordMark]
  /// A paragraph's own long-press menu, given its words as they show: set on the agent's bubble
  /// when it has more than one, so a tapback (a yes, a no) can answer one paragraph alone.
  let paragraph: ((String) -> AnyView)?

  init(_ text: String, fill: Bool = true, marks: [WordMark] = [], paragraph: ((String) -> AnyView)? = nil) {
    self.text = text
    self.fill = fill
    self.marks = marks
    self.paragraph = paragraph
  }

  var body: some View { Perf.timed("Markdown") { timedBody } }

  @ViewBuilder private var timedBody: some View {
    let parsed = Markdown.parsed(text)
    let blocks = parsed.blocks
    let texts = WordMark.texts(parsed.attributed, marks, formulas: parsed.formulas)
    Group {
      if blocks.count == 1, case .text = blocks[0].kind, let only = texts[0] {
        only
      } else {
        // A list's items each a row of their own, so a wrapped line hangs under its words, not its bullet.
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(blocks.enumerated()), id: \.offset) { n, block in
            Group {
              switch block.kind {
              case .text: texts[n].modifier(ParagraphMenu(words: words(n), menu: menu))
              case .item(let depth, _):
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                  Text("•")
                  texts[n]
                }
                .padding(.leading, CGFloat(depth) * 14)
                .modifier(ParagraphMenu(words: words(n), menu: menu))
              case .code(let words):
                Text(words).font(SIS.data(12)).frame(maxWidth: .infinity, alignment: .leading)
              case .image(let alt, let link):
                ReplyImage(alt: alt, link: link).padding(.vertical, 4)
              case .math(let tex):
                MathBlock(tex: tex)
              }
            }
            .padding(.top, block.gap ? 10 : 2)
          }
        }
        .padding(.top, -2)
      }
    }
    .font(SIS.text(15))
    .lineSpacing(3)
    .modifier(WordMark.Marked(on: !marks.isEmpty))
    .textSelection(.enabled)
    .frame(maxWidth: fill ? .infinity : nil, alignment: .leading)
  }

  /// The paragraph menu, when it has more than one paragraph of words to choose from.
  private var menu: ((String) -> AnyView)? {
    guard let paragraph else { return nil }
    let parsed = Markdown.parsed(text)
    return parsed.attributed.compactMap { $0 }.count > 1 ? paragraph : nil
  }

  /// Block `n`'s words as they show, without their styling: what a tapback on it is on.
  private func words(_ n: Int) -> String {
    let parsed = Markdown.parsed(text)
    guard n < parsed.attributed.count, let a = parsed.attributed[n] else { return "" }
    return String(a.characters).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// What a text parses to: its blocks, each one's styled words, and the formulas held out of them.
  nonisolated struct Parsed: Sendable {
    let blocks: [Block]
    let attributed: [AttributedString?]
    let formulas: [Math.Formula]
  }

  /// Texts parsed, by text: a chat's bubbles are drawn again far more often than their words change,
  /// and parsing (formulas, blocks, Foundation's markdown) is most of what drawing one costs.
  private static var kept: [String: Parsed] = [:]

  static func parsed(_ text: String) -> Parsed {
    if let made = kept[text] { return made }
    return Perf.timed("Markdown.parse") { parse(text) }
  }

  private static func parse(_ text: String) -> Parsed {
    let made = reading(text)
    keep(text, made)
    return made
  }

  /// A few screens' worth; past that it starts again, rather than keep every reply ever drawn.
  private static func keep(_ text: String, _ made: Parsed) {
    if kept.count >= 2000 { kept.removeAll(keepingCapacity: true) }
    kept[text] = made
  }

  /// What `text` parses to, on any thread.
  nonisolated private static func reading(_ text: String) -> Parsed {
    let (words, formulas) = Math.tokened(text)
    let blocks = Markdown.blocks(words, formulas)
    let attributed = blocks.map { b -> AttributedString? in
      switch b.kind {
      case .text(let words), .item(_, let words): Markdown.attributed(words)
      default: nil
      }
    }
    return Parsed(blocks: blocks, attributed: attributed, formulas: formulas)
  }

  /// Texts parsed ahead, off the main thread, so the bubbles that show them draw without parsing:
  /// a space's latest lines, before it's opened.
  static func warm(_ texts: [String]) {
    var seen = Set<String>()
    let todo = texts.filter { !$0.isEmpty && kept[$0] == nil && seen.insert($0).inserted }
    guard !todo.isEmpty else { return }
    // In the order given (the spaces most likely opened first), handed back a few at a time: a
    // space opened while the rest are still being read finds its own ready.
    Task.detached(priority: .userInitiated) {
      for chunk in stride(from: 0, to: todo.count, by: 12).map({ Array(todo[$0..<min($0 + 12, todo.count)]) }) {
        let made = chunk.map { ($0, Markdown.reading($0)) }
        await MainActor.run { for (text, parsed) in made where kept[text] == nil { keep(text, parsed) } }
      }
    }
  }

  /// The patterns a text's lines are read with, each made once: a regex literal is parsed from its
  /// words again every time it's evaluated, and a chat's bubbles are parsed line by line.
  nonisolated enum Pattern {
    nonisolated(unsafe) static let image = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/
    nonisolated(unsafe) static let item = /^(\s*)[-*]\s+(.*)$/
    nonisolated(unsafe) static let heading = /^#{1,6}\s+(.*)$/
  }

  /// Its blocks: runs of lines, and each list item on its own, with whether a blank line came before it.
  nonisolated struct Block: Sendable {
    nonisolated enum Kind { case text(String), item(depth: Int, String), code(String), image(alt: String, link: String), math(String) }
    let kind: Kind
    let gap: Bool
  }

  /// `formulas`: what `Math.tokened` held out; a `$$` one alone on its line is a block of its own.
  nonisolated static func blocks(_ text: String, _ formulas: [Math.Formula] = []) -> [Block] {
    var blocks: [Block] = []
    var run: [String] = []
    var gap = false
    var runGap = false
    func flush() {
      if !run.isEmpty { blocks.append(Block(kind: .text(run.joined(separator: "\n")), gap: runGap)) }
      run = []
    }
    var code: [String]?
    for line in text.components(separatedBy: "\n") {
      if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") {
        if let lines = code {
          blocks.append(Block(kind: .code(lines.joined(separator: "\n")), gap: gap))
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
        gap = !blocks.isEmpty
        continue
      }
      if let formula = Math.alone(line, formulas) {
        flush()
        blocks.append(Block(kind: .math(formula.tex), gap: gap))
        gap = false
        continue
      }
      // An image (`![alt](/blobs/…)` or a web one) is a block of its own, the words round it on either side.
      let images = line.matches(of: Pattern.image)
      if !images.isEmpty {
        flush()
        var at = line.startIndex
        for m in images {
          let before = line[at..<m.range.lowerBound].trimmingCharacters(in: .whitespaces)
          if !before.isEmpty { blocks.append(Block(kind: .text(before), gap: gap)) }
          blocks.append(Block(kind: .image(alt: String(m.1), link: String(m.2)), gap: gap && before.isEmpty))
          gap = false
          at = m.range.upperBound
        }
        let after = line[at...].trimmingCharacters(in: .whitespaces)
        if !after.isEmpty { blocks.append(Block(kind: .text(after), gap: false)) }
        continue
      }
      if let item = line.firstMatch(of: Pattern.item) {
        flush()
        blocks.append(Block(kind: .item(depth: item.1.count / 2, String(item.2)), gap: gap))
      } else {
        if run.isEmpty { runGap = gap }
        run.append(line)
      }
      gap = false
    }
    if let lines = code { blocks.append(Block(kind: .code(lines.joined(separator: "\n")), gap: gap)) }
    flush()
    return blocks.isEmpty ? [Block(kind: .text(""), gap: false)] : blocks
  }

  nonisolated static func attributed(_ text: String) -> AttributedString {
    let lines = text.components(separatedBy: "\n").map { line -> String in
      if let heading = line.firstMatch(of: Pattern.heading) { return "**\(heading.1)**" }
      if let item = line.firstMatch(of: Pattern.item) { return "\(item.1)• \(item.2)" }
      return line
    }
    let joined = lines.joined(separator: "\n")
    let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
    // Bare addresses as links too (AutoLink), as on the Mac.
    var string = AutoLink.linked((try? AttributedString(markdown: joined, options: options)) ?? AttributedString(joined))
    // Links in ink, underlined, as on the Mac (desktop's markdown.tsx).
    for run in string.runs where run.link != nil {
      string[run.range].swiftUI.underlineStyle = Text.LineStyle(pattern: .solid, color: SIS.ink3)
    }
    return string
  }
}

/// An image in a reply: drawn small, and a tap or Quick Look shows it whole; Share hands it on.
struct ReplyImage: View {
  let alt: String
  let link: String
  /// A gallery's: at this height, its own width.
  var height: CGFloat? = nil
  var bare = false
  /// Opens on a tap itself; a gallery's opens the whole gallery instead.
  var taps = true
  /// Fitted whole in a slider's frame, and its size told once it's in.
  var fits = false
  var shaped: ((CGSize) -> Void)? = nil
  @State private var preview: URL?
  @State private var shared: Shared?

  private var url: URL? { Blobs.resolve(link) }

  /// Its own name: the core's `name`, else the link's last part when that's a file's name, else
  /// what it's said to be (never a blob's hash). Its extension is its bytes' to give (Blobs.file).
  private static func name(_ url: URL?, alt: String) -> String {
    let given = url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: true)?.queryItems?.first { $0.name == "name" }?.value }
    let last = url?.lastPathComponent ?? ""
    let picked = given ?? ((last as NSString).pathExtension.isEmpty ? (alt.isEmpty ? "Image" : alt) : last)
    return picked.replacingOccurrences(of: "/", with: "-")
  }

  var body: some View {
    RemoteImage(url: url, height: height, bare: bare, fits: fits, shaped: shaped)
      .accessibilityLabel(alt)
      .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: SIS.radius))
      .onTapGesture { if taps { fetch { preview = $0 } } }
      .contextMenu {
        Button("Copy", systemImage: "doc.on.doc") { fetch { Blobs.copy($0) } }
        Button("Share", systemImage: "square.and.arrow.up") { fetch { shared = Shared(url: $0) } }
        Button("Quick Look", systemImage: "eye") { fetch { preview = $0 } }
      }
      .quickLookPreview($preview)
      .sheet(item: $shared) { ShareSheet(url: $0.url).presentationDetents([.medium, .large]) }
  }

  private func fetch(_ then: @escaping (URL) -> Void) {
    Task { if let file = try? await Self.file(alt: alt, link: link) { then(await Warm.forPreview(file)) } }
  }

  /// The picture as a file under its own name, fetched once.
  static func file(alt: String, link: String) async throws -> URL {
    guard let url = Blobs.resolve(link) else { throw Blobs.Failed(reason: "Bad link") }
    // A folder per link: djb2 of it, steady across launches.
    let key = String(url.absoluteString.utf8.reduce(UInt64(5381)) { ($0 &* 33) &+ UInt64($1) }, radix: 16)
    return try await Blobs.file(url, folder: key, name: name(url, alt: alt))
  }
}

/// A paragraph's long press: its own menu over it, lifted alone, instead of its bubble's.
private struct ParagraphMenu: ViewModifier {
  let words: String
  let menu: ((String) -> AnyView)?

  func body(content: Content) -> some View {
    if let menu, !words.isEmpty {
      content
        .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 8, style: .continuous))
        // The system Copy/Share menu otherwise wins the long press. This menu offers both.
        .textSelection(.disabled)
        .contextMenu { menu(words) }
    } else {
      content
    }
  }
}
