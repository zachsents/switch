import Foundation
import Synchronization
import UIKit
import UniformTypeIdentifiers

/// A file on a message (packages/brain/src/attachment.ts): its blob's sha256, name, MIME type and size.
nonisolated struct Attachment: Hashable, Codable, Sendable {
  enum Kind { case image, video, audio, model, file }

  let blob: String
  let name: String
  let type: String
  let size: Double
  /// Its bytes on this phone under its name, while it's being sent and has no blob yet.
  var local: URL? = nil

  init(blob: String, name: String, type: String, size: Double, local: URL? = nil) {
    self.local = local
    self.blob = blob
    self.name = name
    self.type = type
    self.size = size
  }

  init?(_ j: JSON) {
    guard let blob = j["blob"].string else { return nil }
    self.init(blob: blob.replacingOccurrences(of: "sha256:", with: ""), name: j["name"].str, type: j["type"].str, size: j["size"].number ?? 0)
  }

  var json: JSON { ["blob": .string(blob), "name": .string(name), "type": .string(type), "size": .number(size)] }

  var ext: String { (name as NSString).pathExtension.lowercased() }

  /// As the core's kindOf says, plus the models it draws here (usdz).
  var kind: Kind {
    if ["stl", "3mf", "glb", "gltf", "obj", "usdz"].contains(ext) || type.hasPrefix("model/") { return .model }
    if type.hasPrefix("image/") { return .image }
    if type.hasPrefix("video/") { return .video }
    if type.hasPrefix("audio/") { return .audio }
    return .file
  }

  /// "2.4 MB".
  var bytes: String { Int64(size).formatted(.byteCount(style: .file)) }

  /// Its name, safe as a file's, with an extension Quick Look and the share sheet go by.
  var fileName: String {
    var out = name.replacingOccurrences(of: "/", with: "-")
    if out.isEmpty { out = "file" }
    if (out as NSString).pathExtension.isEmpty, let e = UTType(mimeType: type)?.preferredFilenameExtension { out += ".\(e)" }
    return out
  }
}

/// The core's blob store over HTTP (packages/core/src/blobs.ts): PUT a file's bytes, GET them back
/// by hash, by range for video. Fetched files are kept in the caches folder under their own names.
enum Blobs {
  struct Failed: LocalizedError {
    let reason: String
    var errorDescription: String? { reason }
  }

  static var credential: Credential? { Phone.shared.sync?.credential }
  static var base: URL? { credential?.core }

  /// The phone's token in the address, since a player or an image can't send a header.
  private static func signed(_ url: URL?) -> URL? {
    guard let url, let token = credential?.token,
      var c = URLComponents(url: url, resolvingAgainstBaseURL: true)
    else { return url }
    c.queryItems = (c.queryItems ?? []) + [URLQueryItem(name: "token", value: token)]
    return c.url
  }

  /// Where a blob fetched once is kept, under its own name: where one sent from here is kept too.
  nonisolated static func held(_ a: Attachment) -> URL {
    URL.cachesDirectory.appending(path: "blobs/\(a.blob.prefix(16))/\(a.fileName)")
  }

  /// Where it's drawn and played from: its bytes here if it was sent from here, else the core.
  static func source(_ a: Attachment) -> URL? {
    if let local = a.local { return local }
    let held = held(a)
    return FileManager.default.fileExists(atPath: held.path) ? held : url(a)
  }

  /// A file sent from here, now `a` in the core's blobs: kept as the blob fetched once would be (a
  /// hard link of its bytes, no copy), so its message draws and opens it without the network.
  nonisolated static func keep(_ file: URL, as a: Attachment) {
    let to = held(a)
    guard !FileManager.default.fileExists(atPath: to.path) else { return }
    try? FileManager.default.createDirectory(at: to.deletingLastPathComponent(), withIntermediateDirectories: true)
    if (try? FileManager.default.linkItem(at: file, to: to)) == nil { try? FileManager.default.copyItem(at: file, to: to) }
  }

  /// A file of a message being sent, under its own name (a hard link of its bytes in the Outbox),
  /// so it's drawn, played and opened from here at once; none when its bytes are gone.
  static func sending(_ f: Outbox.File) -> URL? {
    let a = Attachment(blob: "", name: f.name, type: f.type, size: f.size)
    let to = URL.cachesDirectory.appending(path: "blobs/sending-\(f.id)/\(a.fileName)")
    if FileManager.default.fileExists(atPath: to.path) { return to }
    let from = Outbox.bytes(f.id)
    guard FileManager.default.fileExists(atPath: from.path) else { return nil }
    try? FileManager.default.createDirectory(at: to.deletingLastPathComponent(), withIntermediateDirectories: true)
    if (try? FileManager.default.linkItem(at: from, to: to)) == nil { try? FileManager.default.copyItem(at: from, to: to) }
    return FileManager.default.fileExists(atPath: to.path) ? to : nil
  }

  /// A sent file's link goes once its message is in.
  nonisolated static func sent(_ id: String) {
    try? FileManager.default.removeItem(at: URL.cachesDirectory.appending(path: "blobs/sending-\(id)"))
  }

  /// Where a blob is served, typed and named.
  static func url(_ a: Attachment) -> URL? {
    guard let base else { return nil }
    var c = URLComponents(url: base.appending(path: "blobs/\(a.blob)"), resolvingAgainstBaseURL: false)
    c?.queryItems = [URLQueryItem(name: "type", value: a.type), URLQueryItem(name: "name", value: a.fileName)]
    return signed(c?.url)
  }

  /// Where a model is served as a viewer draws it: a big STL's light copy, anything else itself.
  static func light(_ a: Attachment) -> URL? {
    guard let base else { return nil }
    var c = URLComponents(url: base.appending(path: "blobs/\(a.blob)/light"), resolvingAgainstBaseURL: false)
    c?.queryItems = [URLQueryItem(name: "type", value: a.type), URLQueryItem(name: "name", value: a.fileName)]
    return signed(c?.url)
  }

  /// Whether it's the core that serves it.
  static func ours(_ url: URL) -> Bool { credential?.ours(url) == true }

  /// A URL of the core's by the way that's reached it last (`Sync.way`), for as it's asked for.
  static func by(_ url: URL) -> URL { Phone.shared.sync.map { $0.credential.url(url, by: $0.way) } ?? url }

  static func by(_ request: URLRequest) -> URLRequest {
    var request = request
    request.url = request.url.map { by($0) }
    return request
  }

  /// A picture to be drawn at most `side` pixels long: of one of the core's blobs, its small copy (a
  /// screenshot's is a tenth of it, seconds sooner on a bad link); any other link as it is.
  static func small(_ url: URL, side: CGFloat) -> URL {
    let parts = url.pathComponents
    guard ours(url), parts.count == 3, parts[1] == "blobs",
      var c = URLComponents(url: url, resolvingAgainstBaseURL: true)
    else { return url }
    c.path += "/small"
    c.queryItems = [URLQueryItem(name: "side", value: String(Int(side.rounded(.up))))] + (c.queryItems ?? [])
    return c.url ?? url
  }

  /// What all else over HTTP goes by.
  private(set) static var session = URLSession(configuration: .default)
  /// What pictures come over, a few at a time so the first are in soon and the socket keeps its share
  /// of a bad link; kept on disk, so one drawn once is there with no network.
  private static var pictures = drawing()
  nonisolated private static let drawn = URLCache(memoryCapacity: 4 << 20, diskCapacity: 256 << 20, directory: URL.cachesDirectory.appending(path: "pictures"))

  private static func drawing() -> URLSession {
    let config = URLSessionConfiguration.default
    config.httpMaximumConnectionsPerHost = 3
    config.urlCache = drawn
    return URLSession(configuration: config)
  }

  /// A picture's bytes, asked for again when the link drops them, for as long as whoever asks is
  /// there (`waiting` told each time). None when there's no such picture.
  static func picture(_ url: URL, waiting: () -> Void) async -> Data? {
    if ours(url), let sync = Phone.shared.sync, let had = await had(sync.credential.ways.filter { $0 != sync.way }.map { sync.credential.url(url, by: $0) }) {
      return had
    }
    for go in 0... {
      do {
        let it = Moving(by(url))
        let (data, response) = try await move(it) { try await pictures.data(from: it.url, delegate: it) }
        return (response as? HTTPURLResponse)?.statusCode == 200 ? data : nil
      } catch {
        if Task.isCancelled { return nil }
        if (error as? URLError)?.code == .cancelled { continue }
        waiting()
      }
      repeat { try? await Task.sleep(for: .seconds(min(2 << min(go, 5), 60))) } while !Task.isCancelled && Phone.shared.brain.link != .open
      if Task.isCancelled { return nil }
    }
    return nil
  }

  /// A picture drawn before that came by one of these.
  @concurrent nonisolated static func had(_ urls: [URL]) async -> Data? {
    urls.lazy.compactMap { drawn.cachedResponse(for: URLRequest(url: $0)) }.first { ($0.response as? HTTPURLResponse)?.statusCode == 200 }?.data
  }

  /// A model to draw, as a file under its own name, fetched once: its light copy, a few MB however
  /// big the model is.
  static func model(_ a: Attachment) async throws -> URL {
    if let local = a.local { return local }
    guard let from = light(a) else { throw Failed(reason: "Can't reach the core") }
    return try await file(from, folder: "\(a.blob.prefix(16))-light", name: a.fileName)
  }

  /// A link in a reply: `/blobs/…` against the core, else as it is.
  static func resolve(_ link: String) -> URL? {
    if link.hasPrefix("/") { return signed(base.flatMap { URL(string: link, relativeTo: $0)?.absoluteURL }) }
    return URL(string: link)
  }

  /// A request with a file's bytes, up or down.
  nonisolated private final class Moving: NSObject, URLSessionTaskDelegate {
    let begun = Date()
    /// What it's for, by the way it goes.
    let url: URL
    private let task = Mutex<URLSessionTask?>(nil)
    /// How much had come and gone when it was last seen to move, if it has.
    @MainActor private(set) var moved: (bytes: Int64, at: Date)?

    init(_ url: URL) { self.url = url }

    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) { self.task.withLock { $0 = task } }

    /// One going up. The phone's own buffers take more of it at once than a slow link sends in a
    /// minute, so whether it moves doesn't show.
    var up: Bool { task.withLock { $0 is URLSessionUploadTask } }

    @MainActor func look() {
      let bytes = task.withLock { $0.map { $0.countOfBytesReceived + $0.countOfBytesSent } ?? 0 }
      if bytes != moved?.bytes ?? 0 { moved = (bytes, Date()) }
    }

    /// Nothing of it has come for a while; or some has.
    @MainActor var stands: Bool { -(moved?.at ?? begun).timeIntervalSinceNow >= Blobs.still }
    @MainActor var moves: Bool { moved != nil && !stands }

    func end() { task.withLock { $0 }?.cancel() }
  }

  private static var moving: Set<Moving> = []
  /// The link has a file on it, which the answer to anything else comes after when it's slow.
  static var busy: Bool { moving.contains { $0.up || $0.moves } }
  private static var minding: Task<Void, Never>?
  /// How long one may stand still before the link's in doubt.
  nonisolated private static let still = 2.0
  private static let lookEvery = 0.5

  /// One whose link goes ends as soon as the socket finds out (`goOn`), as if cancelled: its own
  /// connection says nothing for minutes, and a phone's holds more than a slow link sends in one.
  private static func move<T>(_ it: Moving, _ ask: () async throws -> T) async throws -> T {
    moving.insert(it)
    defer { moving.remove(it) }
    mind()
    return try await ask()
  }

  /// With another way to the core, looks after what's on its way: when some of what's to come by the
  /// one in use stands still and none of it moves, whether the link has gone is the socket's to find
  /// out (`Sync.doubt`), unless one's going up, which on a slow link all else waits behind. One that
  /// goes by the way that isn't in use any more ends when it stands still.
  private static func mind() {
    guard minding == nil, let sync = Phone.shared.sync, sync.credential.ways.count > 1 else { return }
    minding = Task {
      defer { minding = nil }
      while !moving.isEmpty {
        for m in moving { m.look() }
        for m in moving where by(m.url) != m.url && m.stands { m.end() }
        let due = moving.filter { ours($0.url) && by($0.url) == $0.url }
        if due.contains(where: \.stands), !due.contains(where: \.moves), !moving.contains(where: \.up) { Phone.shared.sync?.doubt() }
        try? await Task.sleep(for: .seconds(lookEvery))
      }
    }
  }

  /// The core's reached by a socket dialed at `at`, in place of one that went: what went out before
  /// then is as gone, and goes on from there. So are the connections kept open for more, which can't
  /// tell: what goes out on one hears nothing for a minute, so all from here on gets new ones. When it's
  /// the other way that came up, what has gone on coming since is left to: the one it's on was only slow.
  static func goOn(since at: Date) {
    let old = [session, pictures]
    (session, pictures) = (URLSession(configuration: .default), drawing())
    for m in moving {
      m.look()
      if by(m.url) == m.url ? m.begun < at : m.up || m.moved.map({ $0.at < at }) ?? true { m.end() }
    }
    mind()
    // Well after all that was given to them has begun: to begin on one that's closed ends the app.
    Task {
      try? await Task.sleep(for: .seconds(60))
      for s in old { s.finishTasksAndInvalidate() }
    }
  }

  /// A GET's answer, asked for again when its link went first.
  static func fetch(_ request: URLRequest) async throws -> (Data, URLResponse) {
    while true {
      do {
        let asked = by(request)
        let it = Moving(asked.url!)
        return try await move(it) { try await session.data(for: asked, delegate: it) }
      } catch let error as URLError where error.code == .cancelled && !Task.isCancelled {}
    }
  }

  /// Files on their way up, by their ids.
  private static var rising: [String: Task<Attachment, Error>] = [:]

  /// Sends a file up as `id`; one on its way already is waited for, as when a message is sent while
  /// its photo goes up.
  static func upload(_ file: URL, as id: String, name: String, type: String) async throws -> Attachment {
    let up = rising[id] ?? Task {
      defer { rising[id] = nil }
      return try await rise(file, as: id, name: name, type: type)
    }
    rising[id] = up
    return try await up.value
  }

  /// Nobody wants it up any more.
  static func stop(_ id: String) { rising[id]?.cancel() }

  /// Brings it all up, going on from where the link dropped it: a photo is two minutes of one bar of
  /// LTE. The app keeps running a little if it goes to the background meanwhile.
  private static func rise(_ file: URL, as id: String, name: String, type: String) async throws -> Attachment {
    guard let credential else { throw Failed(reason: "Can't reach the core") }
    let background = UIApplication.shared.beginBackgroundTask(withName: "Upload")
    defer { UIApplication.shared.endBackgroundTask(background) }
    let bytes = try Data(contentsOf: file, options: .alwaysMapped)
    while true {
      do {
        var (told, response) = try await fetch(credential.request("blobs?upload=\(id)"))
        if (response as? HTTPURLResponse)?.statusCode == 409 {
          let at = Int(JSON.parse(told)?["at"].number ?? 0)
          var request = credential.request("blobs?upload=\(id)&at=\(at)&of=\(bytes.count)")
          request.httpMethod = "PUT"
          request.timeoutInterval = 600
          let rest = bytes.suffix(from: min(at, bytes.count))
          let asked = by(request)
          let it = Moving(asked.url!)
          (told, response) = try await move(it) { try await session.upload(for: asked, from: rest, delegate: it) }
        }
        let said = JSON.parse(told) ?? .null
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200:
          guard let hash = said["hash"].string else { throw Failed(reason: "Didn't upload") }
          return Attachment(blob: hash, name: name, type: type, size: said["bytes"].number ?? 0)
        case 409: break
        case 413: throw Failed(reason: "Too big")
        case 507: throw Failed(reason: "Core's disk is full")
        default: throw Failed(reason: "Didn't upload")
        }
      } catch let error as URLError where !Task.isCancelled {
        if error.code == .cancelled { continue }
      }
      try await backInReach()
    }
  }

  /// A moment, and then for as long as the core's out of reach.
  static func backInReach() async throws {
    repeat { try await Task.sleep(for: .seconds(2)) } while Phone.shared.brain.link != .open
  }

  /// A blob as a file under its own name, fetched once.
  static func file(_ a: Attachment) async throws -> URL {
    if let local = a.local { return local }
    guard let from = url(a) else { throw Failed(reason: "Can't reach the core") }
    return try await file(from, folder: String(a.blob.prefix(16)), name: a.fileName)
  }

  /// A file brought down: one the link drops part way goes on from there once the core's back, by
  /// whichever way that is. URLSession's own resuming holds to the address it began by.
  private static func download(_ from: URL) async throws -> (URL, URLResponse) {
    let at = URL.temporaryDirectory.appending(path: UUID().uuidString)
    try Data().write(to: at)
    let file = try FileHandle(forWritingTo: at)
    // How what there is of it was served; what it's known by there, its tag or its date, without which
    // it isn't asked for again; and whether it came packed: it's unpacked here, so how much of it came
    // doesn't show, and all of it is asked for again.
    var first: URLResponse?
    var mark: String?
    var packed = false
    do {
      while true {
        do {
          let it = Moving(by(from))
          var request = URLRequest(url: it.url, cachePolicy: .reloadIgnoringLocalCacheData)
          if let mark, !packed {
            request.setValue("bytes=\(try file.offset())-", forHTTPHeaderField: "Range")
            request.setValue(mark, forHTTPHeaderField: "If-Range")
          }
          let served = try await move(it) {
            let (bytes, response) = try await session.bytes(for: request, delegate: it)
            let said = response as? HTTPURLResponse
            // It had all come.
            if said?.statusCode == 416, let first { return first }
            if said?.statusCode != 206 {
              try file.truncate(atOffset: 0)
              first = response
              mark = said?.value(forHTTPHeaderField: "ETag") ?? said?.value(forHTTPHeaderField: "Last-Modified")
              packed = said?.value(forHTTPHeaderField: "Content-Encoding") != nil
            }
            try await write(bytes, to: file)
            return first ?? response
          }
          return (at, served)
        } catch let error as URLError where !Task.isCancelled {
          if error.code == .cancelled { continue }
          if mark == nil { throw error }
        }
        try await backInReach()
      }
    } catch {
      try? FileManager.default.removeItem(at: at)
      throw error
    }
  }

  /// Writes what comes as it does, what there is of it too when no more does.
  @concurrent nonisolated private static func write(_ bytes: URLSession.AsyncBytes, to file: FileHandle) async throws {
    var some: [UInt8] = []
    some.reserveCapacity(1 << 16)
    var coming = bytes.makeAsyncIterator()
    do {
      // A `for await` takes five times as long.
      while let byte = try await coming.next() {
        some.append(byte)
        if some.count == 1 << 16 {
          try file.write(contentsOf: some)
          some.removeAll(keepingCapacity: true)
        }
      }
    } catch {
      try? file.write(contentsOf: some)
      throw error
    }
    try file.write(contentsOf: some)
  }

  /// Any picture or file by URL (a reply's image), kept under `name` with the extension its bytes
  /// call for (`named`).
  static func file(_ from: URL, folder: String, name: String) async throws -> URL {
    let dir = URL.cachesDirectory.appending(path: "blobs/\(folder)")
    let stem = (name as NSString).deletingPathExtension
    let had = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
    if let kept = had.first(where: { $0 == name || ($0 as NSString).deletingPathExtension == stem }) { return dir.appending(path: kept) }
    let (fetched, response) = try await download(from)
    defer { try? FileManager.default.removeItem(at: fetched) }
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 404 { throw Failed(reason: "Gone") }
    guard status == 200 || status == 206 else { throw Failed(reason: "Didn't download") }
    let head = (try? FileHandle(forReadingFrom: fetched)).flatMap { h in defer { try? h.close() }; return try? h.read(upToCount: 32) } ?? Data()
    let asked = URLComponents(url: from, resolvingAgainstBaseURL: true)?.queryItems?.first { $0.name == "type" }?.value
    let to = dir.appending(path: named(name, ext: sniffed(head) ?? ext(mime: asked) ?? ext(mime: response.mimeType)))
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    try? FileManager.default.removeItem(at: to)
    try FileManager.default.moveItem(at: fetched, to: to)
    return to
  }

  /// Extensions that name one type, the first its usual one.
  private static let same: [[String]] = [
    ["jpg", "jpeg", "jpe", "jfif"], ["tiff", "tif"], ["heic", "heif", "heics"],
    // ISO media: which of them a file is, beyond that, is its name's to say.
    ["mp4", "m4v", "mov", "m4a", "3gp", "qt"],
    ["html", "htm"], ["mpg", "mpeg"], ["yaml", "yml"], ["md", "markdown"], ["txt", "text"],
  ]

  /// What a MIME type's file ends in. A generic type says nothing.
  private static func ext(mime: String?) -> String? {
    guard let mime, mime != "application/octet-stream" else { return nil }
    return UTType(mimeType: mime)?.preferredFilenameExtension
  }

  /// What a file's first bytes say it is, when they say.
  private static func sniffed(_ head: Data) -> String? {
    let b = [UInt8](head)
    func at(_ i: Int, _ sig: [UInt8]) -> Bool { b.count >= i + sig.count && Array(b[i..<i + sig.count]) == sig }
    func at(_ i: Int, _ sig: String) -> Bool { at(i, Array(sig.utf8)) }
    if at(0, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { return "png" }
    if at(0, [0xFF, 0xD8, 0xFF]) { return "jpg" }
    if at(0, "GIF87a") || at(0, "GIF89a") { return "gif" }
    if at(0, "RIFF") && at(8, "WEBP") { return "webp" }
    if at(0, "RIFF") && at(8, "WAVE") { return "wav" }
    if at(0, "%PDF-") { return "pdf" }
    if at(0, [0x49, 0x49, 0x2A, 0x00]) || at(0, [0x4D, 0x4D, 0x00, 0x2A]) { return "tiff" }
    if at(0, [0x1A, 0x45, 0xDF, 0xA3]) { return "webm" }
    if at(0, [0x50, 0x4B, 0x03, 0x04]) { return "zip" }
    if at(4, "ftyp"), b.count >= 12 {
      switch String(decoding: b[8..<12], as: UTF8.self) {
      case "heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1": return "heic"
      case "avif", "avis": return "avif"
      case "qt  ": return "mov"
      case "M4A ": return "m4a"
      default: return "mp4"
      }
    }
    return nil
  }

  /// `name` with the extension its file calls for: kept when it has it already, or another name for
  /// it, or when its bytes are only a zip (a 3MF or a document is one underneath); one that names
  /// another type replaced; else added. With nothing to go on, it stays as it is.
  private static func named(_ name: String, ext: String?) -> String {
    guard let ext = ext?.lowercased() else { return name }
    let had = (name as NSString).pathExtension.lowercased()
    if had.isEmpty { return "\(name).\(ext)" }
    func usual(_ e: String) -> String { same.first { $0.contains(e) }?.first ?? e }
    if usual(had) == usual(ext) || ext == "zip" { return name }
    let typed = UTType(filenameExtension: had)?.isDynamic == false
    return typed ? "\((name as NSString).deletingPathExtension).\(ext)" : "\(name).\(ext)"
  }

  /// A fetched file on the pasteboard: a picture as itself, any other file as its contents under its
  /// type, so it pastes into Messages, Notes or Mail alike.
  @MainActor static func copy(_ file: URL) {
    let type = UTType(filenameExtension: file.pathExtension)
    guard let data = try? Data(contentsOf: file, options: .mappedIfSafe) else { return }
    if let type, type.conforms(to: .image), type != .gif, let image = UIImage(data: data) {
      // Its own bytes under its own type, and the image for apps that take only that.
      var item: [String: Any] = [type.identifier: data]
      if type != .png, let png = image.pngData() { item[UTType.png.identifier] = png }
      UIPasteboard.general.setItems([item])
    } else {
      UIPasteboard.general.setItems([[(type ?? .data).identifier: data]])
    }
  }
}
