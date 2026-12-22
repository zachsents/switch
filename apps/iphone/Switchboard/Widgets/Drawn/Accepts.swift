import Foundation
import UniformTypeIdentifiers

/// HTML's `accept` (".pdf,image/*") as the types the system's picker shows.
nonisolated enum Accepts {
  static func types(_ accept: String) -> [UTType] {
    let types = accept.split(separator: ",").compactMap { part -> UTType? in
      let word = part.trimmingCharacters(in: .whitespaces).lowercased()
      if word.hasPrefix(".") { return UTType(filenameExtension: String(word.dropFirst())) }
      switch word {
      case "image/*": return .image
      case "video/*": return .movie
      case "audio/*": return .audio
      case "text/*": return .text
      default: return UTType(mimeType: word)
      }
    }
    return types.isEmpty ? [.item] : types
  }
}
