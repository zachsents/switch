import QuickLook
import SwiftUI

extension EnvironmentValues {
  /// Markdown is a document's, not a chat's: its code has a ground and its tasks a box of their own.
  @Entry var markdownPage = false
}

/// Markdown in chat, as SwiftUI's Text shows it: inline styles and links, headings as bold lines,
/// list items as bullets on rows of their own, quotes on a rule and code fences in mono, its lines as
/// they were written (Blocks.swift). From Switchboard's iPhone app.
struct Markdown: View {
  let text: String

  /// Whether it takes the width it's given, or only what its words need (in a bubble).
  let fill: Bool
  /// Tapbacks on its words, drawn on them.
  let marks: [WordMark]
  /// A paragraph's own long-press menu, given its words as they show: set on the agent's bubble
  /// when it has more than one, so a tapback (a yes, a no) can answer one paragraph alone.
  let paragraph: ((String) -> AnyView)?
  /// On a scrolling page of its own, only the blocks in view are made: a long reply's, all laid out
  /// as its sheet slid in and again as it left, held the phone 200 and 100 ms.
  let lazy: Bool
  @Environment(\.markdownPage) private var page

  init(_ text: String, fill: Bool = true, marks: [WordMark] = [], lazy: Bool = false, paragraph: ((String) -> AnyView)? = nil) {
    self.text = text
    self.fill = fill
    self.marks = marks
    self.paragraph = paragraph
    self.lazy = lazy
  }

  var body: some View { Perf.timed("Markdown") { timedBody } }

  @ViewBuilder private var timedBody: some View {
    let parsed = Markdown.parsed(text)
    let blocks = parsed.blocks
    // The paragraph menu, when it has more than one paragraph of words to choose from.
    let menu = parsed.attributed.compactMap { $0 }.count > 1 ? paragraph : nil
    let texts = WordMark.texts(page ? parsed.attributed.map { $0.map(Self.grounded) } : parsed.attributed, marks, formulas: parsed.formulas)
    Group {
      if blocks.count == 1, !blocks[0].quoted, case .text = blocks[0].kind, let only = texts[0] {
        only
      } else {
        // A list's items each a row of their own, so a wrapped line hangs under its words, not its bullet.
        BlockStack(lazy: lazy) {
          ForEach(Array(blocks.enumerated()), id: \.offset) { n, block in
            Group {
              switch block.kind {
              case .text: texts[n].modifier(ParagraphMenu(words: menu == nil ? "" : Self.words(parsed, n), menu: menu))
              case .item(let depth, let item):
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                  if page, let task = Self.task(item) {
                    TaskBox(done: task.done)
                    WordMark.texts([Self.grounded(Self.attributed(task.words))], [], formulas: parsed.formulas)[0]
                  } else {
                    Text("•")
                    texts[n]
                  }
                }
                .padding(.leading, CGFloat(depth) * 14)
                .modifier(ParagraphMenu(words: menu == nil ? "" : Self.words(parsed, n), menu: menu))
              case .code(let words):
                Text(words).font(SIS.data(12)).frame(maxWidth: .infinity, alignment: .leading)
                  .padding(page ? 10 : 0)
                  .background { if page { RoundedRectangle(cornerRadius: SIS.radius, style: .continuous).fill(SIS.wash) } }
              case .image(let alt, let link):
                ReplyImage(alt: alt, link: link).padding(.vertical, 4)
              case .math(let tex):
                MathBlock(tex: tex)
              }
            }
            .modifier(Lead(gap: block.gap ? 10 : 2, quoted: block.quoted, follows: n > 0 && blocks[n - 1].quoted))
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

  /// Code among words on a ground of its own.
  static func grounded(_ words: AttributedString) -> AttributedString {
    var words = words
    for run in words.runs where run.inlinePresentationIntent?.contains(.code) == true { words[run.range].swiftUI.backgroundColor = SIS.wash }
    return words
  }

  /// A task's words after its box, as `MarkdownTable.plain` writes one; nil when an item is none.
  private static func task(_ words: String) -> (done: Bool, words: String)? {
    for (box, done) in [("☐ ", false), ("☑\u{FE0E} ", true)] where words.hasPrefix(box) { return (done, String(words.dropFirst(box.count))) }
    return nil
  }

  /// A task's box, as big as a mark, on its line's words.
  private struct TaskBox: View {
    let done: Bool

    var body: some View {
      let side = 14 * SIS.scale
      CheckSquare(on: done).scaleEffect(side / SIS.checkbox).frame(width: side, height: side)
        .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1.5 * SIS.scale }
        .accessibilityElement().accessibilityLabel(done ? "Done" : "Not done")
    }
  }

  /// Block `n`'s words as they show, without their styling: what a tapback on it is on. From what
  /// the body already has: looking the text up again hashes all of it, once a paragraph.
  private static func words(_ parsed: Parsed, _ n: Int) -> String {
    guard n < parsed.attributed.count, let a = parsed.attributed[n] else { return "" }
    return String(a.characters).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// What a text parses to: its blocks, each one's styled words, and the formulas held out of them.
  nonisolated struct Parsed: Sendable {
    let blocks: [Blocks.Block]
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
    let blocks = Blocks.read(words) { Math.alone($0, formulas)?.tex }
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

  nonisolated static func attributed(_ text: String) -> AttributedString {
    let lines = text.components(separatedBy: "\n").map { line -> String in
      if let heading = line.firstMatch(of: Blocks.heading) { return "**\(heading.1)**" }
      if let item = line.firstMatch(of: Blocks.item) { return "\(item.1)• \(item.2)" }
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

/// The room above a block, and a quote's rule beside it, one line down all the quote's blocks.
private struct Lead: ViewModifier {
  let gap: CGFloat
  let quoted: Bool
  /// After another of its quote's: the rule runs on through the room between them.
  let follows: Bool

  func body(content: Content) -> some View {
    if quoted {
      content
        .foregroundStyle(SIS.ink2)
        .padding(.top, follows ? gap : 0)
        .padding(.leading, SIS.rail + 10)
        .overlay(alignment: .leading) { Rectangle().fill(SIS.rule).frame(width: SIS.rail) }
        .padding(.top, follows ? 0 : gap)
    } else {
      content.padding(.top, gap)
    }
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
      .gesture(TapGesture().onEnded(look), including: taps ? .all : .subviews)
      .contextMenu {
        Button("Copy", systemImage: "doc.on.doc") { fetch { Blobs.copy($0) } }
        Button("Share", systemImage: "square.and.arrow.up") { fetch { shared = Shared(url: $0) } }
        Button("Quick Look", systemImage: "eye", action: look)
      }
      .sheet(item: $shared) { ShareSheet(url: $0.url).presentationDetents([.medium, .large]) }
  }

  private func look() { Album.show([Picture(link: link, alt: alt)]) }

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

/// Blocks one under another: all of them, or on a page of its own only those in view.
private struct BlockStack<Rows: View>: View {
  let lazy: Bool
  @ViewBuilder let rows: Rows

  var body: some View {
    if lazy {
      LazyVStack(alignment: .leading, spacing: 0) { rows }
    } else {
      VStack(alignment: .leading, spacing: 0) { rows }
    }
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
