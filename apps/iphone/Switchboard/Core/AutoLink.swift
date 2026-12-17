import Foundation

/// Bare addresses in words, made links, as the Mac finds them (its `autolink.rs`): `http://` and
/// `https://` addresses, `www.` ones (as `http://`), emails, and a bare name on a domain the system
/// knows (`example.com/path`, as `https://`), found by the system's data detector; and a US phone
/// number written as one (`(424) 372-4408`, `+1 424 372 4408`, as `tel:+1…`). A trailing period,
/// comma or unmatched parenthesis stays words. `scripts/autolink-cases.json` holds every surface to
/// the same answers.
nonisolated enum AutoLink {
  nonisolated(unsafe) private static let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

  /// Top-level domains that are files' extensions too (`main.rs`, `notes.md`, `Mail.app`): a bare
  /// name on one is a link only with a path after it (`docs.rs/linkify`).
  private static let files: Set<String> = ["md", "rs", "py", "sh", "zip", "mov", "app"]

  /// A US number as people write one: `+1` or `1` maybe, the area code (in parentheses or not), then
  /// the exchange and the line, with spaces, dots or dashes between; or `+1` and ten digits. Area
  /// codes and exchanges start 2 to 9, so a date, a version or an order number isn't one.
  nonisolated(unsafe) private static let phone = try? NSRegularExpression(
    pattern: #"(?:\+1[ .-]?|1[ .-])?(?:\([2-9]\d{2}\) ?|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}|\+1[2-9]\d{9}"#)

  /// Each phone number in the words, as `tel:+1` and its ten digits: none touching a letter, a digit
  /// or what makes it part of something else (`#`, `$`, `/`, `@`, a `-` or `.` going on to digits).
  static func phones(_ text: String) -> [(range: Range<String.Index>, url: URL)] {
    guard let phone else { return [] }
    return phone.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { m in
      guard let range = Range(m.range, in: text) else { return nil }
      let before = range.lowerBound > text.startIndex ? text[text.index(before: range.lowerBound)] : nil
      let next = range.upperBound < text.endIndex ? text[range.upperBound] : nil
      let then = next == nil || text.index(after: range.upperBound) == text.endIndex ? nil : text[text.index(after: range.upperBound)]
      if let before, before.isLetter || before.isNumber || "_-.+/#$@&=?".contains(before) { return nil }
      if let next, next.isLetter || next.isNumber || "_/@".contains(next) { return nil }
      if let next, let then, "-.".contains(next), then.isASCII, then.isNumber { return nil }
      let digits = text[range].filter { $0.isASCII && $0.isNumber }
      return URL(string: "tel:+1" + digits.suffix(10)).map { (range, $0) }
    }
  }

  /// Each address in the words: where it is, and where it goes, in order.
  static func found(_ text: String) -> [(range: Range<String.Index>, url: URL)] {
    let web = addresses(text)
    let calls = phones(text).filter { p in !web.contains { $0.range.overlaps(p.range) } }
    return (web + calls).sorted { $0.range.lowerBound < $1.range.lowerBound }
  }

  /// The web addresses and emails in the words.
  private static func addresses(_ text: String) -> [(range: Range<String.Index>, url: URL)] {
    guard let detector else { return [] }
    return detector.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { m in
      guard let range = Range(m.range, in: text), let url = m.url else { return nil }
      let shown = String(text[range])
      let lower = shown.lowercased()
      if lower.hasPrefix("http://") || lower.hasPrefix("https://") { return (range, url) }
      if lower.contains("://") { return nil }
      if url.scheme == "mailto" { return lower.hasPrefix("mailto:") ? nil : (range, url) }
      if lower.hasPrefix("www.") { return URL(string: "http://" + shown).map { (range, $0) } }
      let end = lower.firstIndex { "/?#:".contains($0) } ?? lower.endIndex
      let host = lower[..<end]
      guard let dot = host.lastIndex(of: ".") else { return nil }
      let tld = String(host[host.index(after: dot)...])
      if end == lower.endIndex, files.contains(tld) { return nil }
      return URL(string: "https://" + shown).map { (range, $0) }
    }
  }

  /// Its bare addresses made links, but none in code or a link already.
  static func linked(_ string: AttributedString) -> AttributedString {
    let text = String(string.characters)
    var out = string
    for (range, url) in found(text) {
      let from = text.distance(from: text.startIndex, to: range.lowerBound)
      let count = text.distance(from: range.lowerBound, to: range.upperBound)
      let lo = out.characters.index(out.startIndex, offsetBy: from)
      let hi = out.characters.index(lo, offsetBy: count)
      let taken = out[lo..<hi].runs.contains { $0.link != nil || $0.inlinePresentationIntent?.contains(.code) == true }
      if !taken { out[lo..<hi].link = url }
    }
    return out
  }

  /// Words that are one web address alone, round its whitespace: that address.
  static func one(_ text: String) -> String? {
    let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let all = found(text)
    guard all.count == 1, all[0].range == text.startIndex..<text.endIndex, all[0].url.scheme != "mailto", all[0].url.scheme != "tel" else { return nil }
    return text
  }

  /// A field's text, changed from `old` to `new`: when the change put in one address alone (a
  /// paste), the text with a space after it, so typing goes on past it (none when one's there
  /// already), and where the caret goes, in characters. Nil: the change as it is.
  static func spaced(from old: String, to new: String) -> (text: String, caret: Int)? {
    let a = Array(old)
    let b = Array(new)
    var head = 0
    while head < a.count, head < b.count, a[head] == b[head] { head += 1 }
    var tail = 0
    while tail < a.count - head, tail < b.count - head, a[a.count - 1 - tail] == b[b.count - 1 - tail] { tail += 1 }
    let put = String(b[head..<(b.count - tail)])
    let after = b[(b.count - tail)...]
    guard put.count > 1, let url = one(put) else { return nil }
    if let next = after.first, next.isWhitespace { return nil }
    let text = String(b[..<head]) + url + " " + String(after)
    return (text, head + url.count + 1)
  }
}
