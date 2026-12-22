import Foundation

/// A link to a picture, a film or a sound as a widget gives it.
enum MediaLink {
  /// Where it is, when it's one that may be followed: a site's, one written in its address, or a path
  /// of the core's (`/blobs/…`), against it.
  static func url(_ link: String?) -> URL? {
    guard let url = link.flatMap({ allowed(whole($0)) }) else { return nil }
    return url.scheme == nil ? Blobs.resolve(url.relativeString) : url
  }

  /// One written in its address with a space or a quote in it, those escaped and what's escaped already
  /// left: a URL made of it as it is escapes its escapes again.
  nonisolated static func whole(_ link: String) -> String {
    guard link.hasPrefix("data:"), !link.prefix(100).contains(";base64,") else { return link }
    return link.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed.union(CharacterSet(charactersIn: "%#"))) ?? link
  }

  /// Only `http://`, `https://`, `data:` and a path, never one that a browser would take for something
  /// else: `//host` or `/\host` for another site, `java\tscript:` for what it is without its tab.
  nonisolated static func allowed(_ link: String) -> URL? {
    let link = link.trimmingCharacters(in: .whitespacesAndNewlines.union(.controlCharacters))
    guard !link.isEmpty, let url = URL(string: link) else { return nil }
    let scheme = url.scheme?.lowercased()
    if scheme == "data" { return url }
    guard !link.unicodeScalars.contains(where: { "\t\n\r".unicodeScalars.contains($0) }) else { return nil }
    switch scheme {
    case "http"?, "https"?: return link.lowercased().hasPrefix("\(scheme ?? "")://") && url.host()?.isEmpty == false ? url : nil
    case nil: return url.host() == nil && link.prefix(2).replacing("\\", with: "/") != "//" ? url : nil
    default: return nil
    }
  }
}
