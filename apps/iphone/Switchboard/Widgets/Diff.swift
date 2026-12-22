import A2UICore
import A2UISwiftUI
import SwiftUI

/// A diff's data, as the reader's `diff` widget binds it: what each side is called, the words added
/// and cut, prose or code, and its rows (`=` kept, `-` cut, `+` added, `~` changed in place).
struct DiffData {
  struct Row {
    let kind: String
    /// `~`'s pieces: words, and 0 kept, -1 cut, 1 added.
    let pieces: [(text: String, op: Int)]
    let text: String
    /// h1, h2, h3, li, q, tr, code.
    let style: String
    let a: Int?
    let b: Int?
    /// `~` read as one line, cuts beside additions.
    let merged: Bool

    var heading: Bool { style == "h1" || style == "h2" || style == "h3" }
  }

  let title: String
  let before: String
  let after: String
  let added: Int?
  let removed: Int?
  let prose: Bool
  let rows: [Row]

  init(_ json: JSON) {
    title = json["title"].str
    before = json["before"].str
    after = json["after"].str
    added = json["added"].number.map { Int($0) }
    removed = json["removed"].number.map { Int($0) }
    prose = json["prose"].bool == true
    rows = json["rows"].array.map { r in
      let pieces = r["p"].array.map { p in (text: p.array.first?.str ?? "", op: Int(p.array.last?.number ?? 0)) }
      return Row(
        kind: r["k"].str, pieces: pieces, text: pieces.isEmpty ? r["t"].str : pieces.map(\.text).joined(), style: r["s"].str,
        a: r["a"].number.map { Int($0) }, b: r["b"].number.map { Int($0) }, merged: r["m"].bool == true)
    }
  }

  init(_ node: Node) {
    let given: [String: JSON] = [
      "title": .string(node.string(for: "title") ?? ""), "before": .string(node.string(for: "before") ?? ""),
      "after": .string(node.string(for: "after") ?? ""), "added": node.double(for: "added").map(JSON.number) ?? .null,
      "removed": node.double(for: "removed").map(JSON.number) ?? .null, "prose": .bool(node.bool(for: "prose") == true),
      "rows": partJSON(node, "rows"),
    ]
    self.init(.object(given))
  }
}

/// The house's Diff, as desktop's: one line, its title and the words added and
/// cut; a tap opens the diff whole.
struct DiffPart: View {
  let node: Node

  var body: some View {
    DiffLink(
      title: node.string(for: "title") ?? "", added: node.double(for: "added").map { Int($0) }, removed: node.double(for: "removed").map { Int($0) }
    ) { DiffData(node) }
  }
}

/// A Diff's line, and its diff whole once it's opened.
struct DiffLink: View {
  let title: String
  let added: Int?
  let removed: Int?
  let diff: () -> DiffData
  @State private var open = false

  var body: some View {
    Button { open = true } label: {
      HStack(spacing: 10) {
        Text(title).font(SIS.text(15)).foregroundStyle(SIS.ink).lineLimit(1)
        Spacer(minLength: 8)
        DiffCounts(added: added, removed: removed)
      }
      .padding(.horizontal, SIS.inset)
      .frame(maxWidth: .infinity, minHeight: SIS.row)
      .contentShape(.rect)
    }
    .buttonStyle(Lit())
    .accessibilityLabel(title)
    .fullScreenCover(isPresented: $open) { DiffScreen(diff: diff()) }
  }
}

/// Words added, green, and cut, red.
struct DiffCounts: View {
  let added: Int?
  let removed: Int?

  var body: some View {
    HStack(spacing: 6) {
      if let added { Text("+\(added)").foregroundStyle(SIS.added) }
      if let removed { Text("\u{2212}\(removed)").foregroundStyle(SIS.cut) }
    }
    .font(SIS.text(12, weight: .medium))
    .lineLimit(1)
  }
}

/// A diff whole, inline: what each side is called and the counts, then its rows, the kept ones
/// folded but for those nearest a change (and, in prose, the heading over it). A fold opens in place.
struct DiffScreen: View {
  let diff: DiffData
  /// Opens at the first row holding these words.
  var at: String? = nil
  @Environment(\.dismiss) private var dismiss
  @State private var opened: Set<Int> = []
  private let kept: [Bool]

  init(diff: DiffData, at: String? = nil) {
    self.diff = diff
    self.at = at
    kept = Self.kept(diff.rows, prose: diff.prose)
  }

  fileprivate enum Item: Hashable {
    case row(Int)
    /// A `~` read as two lines.
    case before(Int)
    case after(Int)
    /// Kept rows folded: the first and how many.
    case fold(Int, Int)
  }

  /// The rows shown unfolded: every change, the kept rows nearest it (1 in prose, 3 in code), and
  /// in prose the heading over it.
  private static func kept(_ rows: [DiffData.Row], prose: Bool) -> [Bool] {
    let reach = prose ? 1 : 3
    var kept = rows.map { $0.kind != "=" }
    for (j, r) in rows.enumerated() where r.kind != "=" {
      for i in max(0, j - reach)...min(rows.count - 1, j + reach) { kept[i] = true }
      if prose, let h = rows[..<j].lastIndex(where: \.heading) { kept[h] = true }
    }
    return kept
  }

  private var items: [Item] {
    var items: [Item] = []
    var i = 0
    while i < diff.rows.count {
      if !kept[i] && !opened.contains(i) {
        var end = i
        while end + 1 < diff.rows.count && !kept[end + 1] { end += 1 }
        if end > i {
          items.append(.fold(i, end - i + 1))
          i = end + 1
          continue
        }
      }
      let r = diff.rows[i]
      if r.kind == "~" && !r.merged {
        items.append(.before(i))
        items.append(.after(i))
      } else {
        items.append(.row(i))
      }
      i += 1
    }
    return items
  }

  var body: some View {
    let digits = String(diff.rows.reduce(0) { max($0, $1.a ?? 0, $1.b ?? 0) }).count
    VStack(spacing: 0) {
      HStack {
        Button("Close") { dismiss() }.buttonStyle(KeyStyle())
        Text(diff.title).font(SIS.text(15, weight: .semibold)).foregroundStyle(SIS.ink).lineLimit(1).truncationMode(.middle)
          .frame(maxWidth: .infinity)
        Color.clear.frame(width: 60, height: 1)
      }
      .padding(.horizontal, SIS.inset)
      .frame(height: SIS.row)
      Rule()
      VStack(spacing: 0) {
        HStack(spacing: 10) {
          if !diff.before.isEmpty || !diff.after.isEmpty {
            Text("\(diff.before) \u{2192} \(diff.after)").font(SIS.text(SIS.Size.caption)).foregroundStyle(SIS.ink2).lineLimit(1)
          }
          DiffCounts(added: diff.added, removed: diff.removed)
          Spacer(minLength: 0)
        }
        .padding(.horizontal, SIS.inset)
        .frame(minHeight: 32)
        Hairline()
        ScrollViewReader { proxy in
          ScrollView {
            LazyVStack(spacing: 0) {
              ForEach(items, id: \.self) { item in
                switch item {
                case .fold(let first, let count):
                  fold(first, count)
                case .row(let i):
                  DiffLine(row: diff.rows[i], side: 0, prose: diff.prose, digits: digits)
                case .before(let i):
                  DiffLine(row: diff.rows[i], side: -1, prose: diff.prose, digits: digits)
                case .after(let i):
                  DiffLine(row: diff.rows[i], side: 1, prose: diff.prose, digits: digits)
                }
              }
            }
            .padding(.vertical, diff.prose ? 8 : 4)
          }
          .onAppear {
            guard let at, let i = diff.rows.firstIndex(where: { $0.text.contains(at) }) else { return }
            proxy.scrollTo(Item.row(i), anchor: .top)
          }
        }
      }
    }
    .background(SIS.paper)
  }

  private func fold(_ first: Int, _ count: Int) -> some View {
    Button {
      withAnimation(.easeOut(duration: 0.12)) { opened.formUnion(first..<(first + count)) }
    } label: {
      Text("\(count) lines").font(SIS.text(SIS.Size.caption)).foregroundStyle(SIS.ink3)
        .padding(.horizontal, SIS.inset)
        .frame(maxWidth: .infinity, minHeight: 30, alignment: .leading)
        .overlay(alignment: .top) { Hairline() }
        .overlay(alignment: .bottom) { Hairline() }
        .padding(.top, diff.prose ? 4 : 0)
        .contentShape(.rect)
    }
    .buttonStyle(Lit())
  }
}

/// A row of a diff: kept plain; added tinted green with a green bar at its edge; cut tinted red,
/// its words dimmed, with a red bar. A `~` as one line strikes its cuts beside its additions; as
/// two (`side` -1 before, 1 after), each marks its own pieces strongly on its side's tint.
private struct DiffLine: View {
  let row: DiffData.Row
  let side: Int
  let prose: Bool
  let digits: Int
  @Environment(\.colorScheme) private var scheme

  /// A row's tint and a word's: stronger on a dark ground.
  private var rowTint: Double { scheme == .dark ? 0.18 : SIS.rowTint }
  private var wordTint: Double { scheme == .dark ? 0.36 : SIS.wordTint }

  /// A `~` as one line: a grey bar, no tint.
  private var merged: Bool { row.kind == "~" && side == 0 }

  /// Green, red, or none.
  private var tone: Color? {
    if row.kind == "+" || side == 1 { return SIS.added }
    if row.kind == "-" || side == -1 { return SIS.cut }
    return nil
  }

  private var words: AttributedString {
    guard row.kind == "~" else { return AttributedString(row.text.isEmpty ? " " : row.text.replacing("\t", with: "    ")) }
    var out = AttributedString()
    var last = 0
    for p in row.pieces {
      if side == -1 && p.op == 1 || side == 1 && p.op == -1 { continue }
      // A cut run straight into its replacement reads as one word ("eleventen"): a space between.
      if side == 0 && p.op == 1 && last == -1,
         out.characters.last.map({ !$0.isWhitespace }) ?? false,
         p.text.first.map({ !$0.isWhitespace }) ?? false {
        out += AttributedString(" ")
      }
      last = p.op
      var s = AttributedString(p.text.replacing("\t", with: "    "))
      if p.op == -1 {
        s.backgroundColor = SIS.cut.opacity(wordTint)
        if side == 0 {
          s.strikethroughStyle = Text.LineStyle(pattern: .solid, color: SIS.cut.opacity(0.7))
        }
      } else if p.op == 1 {
        s.backgroundColor = SIS.added.opacity(wordTint)
      }
      out += s
    }
    return out.characters.isEmpty ? AttributedString(" ") : out
  }

  private var font: Font {
    if !prose || row.style == "code" { return SIS.data(12) }
    switch row.style {
    case "h1": return SIS.text(22, weight: .semibold)
    case "h2": return SIS.text(18, weight: .semibold)
    case "h3": return SIS.text(16, weight: .semibold)
    case "tr": return SIS.text(13)
    default: return SIS.text(SIS.Size.body)
    }
  }

  /// Above and below: a paragraph's gap in prose, more over a heading; none in code.
  private var space: (top: CGFloat, bottom: CGFloat) {
    guard prose else { return (1, 1) }
    switch row.style {
    case "h1", "h2", "h3": return (14, 4)
    case "li": return (3, 3)
    case "tr", "code": return (2, 2)
    default: return (6, 6)
    }
  }

  private var number: Int? { side == -1 || row.kind == "-" ? row.a : row.b ?? row.a }

  var body: some View {
    let bullet = prose && row.style == "li" && row.text.firstMatch(of: /^\d+[ .)]/) == nil
    let quote = prose && row.style == "q"
    HStack(alignment: .firstTextBaseline, spacing: 0) {
      if !prose {
        Text(number.map(String.init) ?? "").font(SIS.text(11)).foregroundStyle(SIS.ink3)
          .frame(width: CGFloat(digits) * 7.5 * SIS.scale, alignment: .trailing)
          .padding(.trailing, 12)
      }
      if bullet { Text("\u{2022}").font(font).foregroundStyle(SIS.ink3).frame(width: 16, alignment: .leading) }
      Text(words)
        .font(font)
        .foregroundStyle(SIS.ink)
        .lineSpacing(prose ? 3 : 0)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, quote ? 12 : 0)
        .overlay(alignment: .leading) { if quote { Rectangle().fill(SIS.ink3).frame(width: 2) } }
    }
    .padding(.horizontal, SIS.inset)
    .padding(.top, space.top)
    .padding(.bottom, space.bottom)
    .background(tone?.opacity(rowTint) ?? Color.clear)
    .overlay(alignment: .leading) {
      if let bar = tone ?? (merged ? SIS.ink3 : nil) { Rectangle().fill(bar).frame(width: 2) }
    }
    .textSelection(.enabled)
  }
}

#if DEBUG
  /// A diff from a file of its widget's data, on screen at launch with no core: `-diffFixture <path>`,
  /// and `-diffAt <words>` to open at them.
  struct DiffFixture: View {
    let path: String

    var body: some View {
      if let data = FileManager.default.contents(atPath: path), let json = JSON.parse(data) {
        DiffScreen(diff: DiffData(json), at: UserDefaults.standard.string(forKey: "diffAt"))
      }
    }
  }
#endif
