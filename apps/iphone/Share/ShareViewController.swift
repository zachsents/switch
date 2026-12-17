import ImageIO
import UIKit
import UniformTypeIdentifiers

/// Switchboard in the share sheet: what's shared (photos, videos, files) goes up to the core's blobs
/// and into the draft on the Mac the user is at (the core's draft.ts), with the app's own pairing
/// (Credential.swift, in the Keychain group they share). One tap: it goes as it opens, says Sent once
/// it's in, and says why when it isn't, reported to the core (POST /draft/failed) with the steps it
/// got through. It never closes without a word.
final class ShareViewController: UIViewController {
  private let spinner = UIActivityIndicatorView(style: .large)
  private let said = UILabel()
  private let why = UILabel()
  private var trail: [String] = []
  private var started = false

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .black
    overrideUserInterfaceStyle = .dark
    spinner.color = .white
    said.textColor = .white
    said.font = .preferredFont(forTextStyle: .headline)
    said.textAlignment = .center
    why.textColor = .lightGray
    why.font = .preferredFont(forTextStyle: .footnote)
    why.textAlignment = .center
    why.numberOfLines = 3
    let stack = UIStackView(arrangedSubviews: [spinner, said, why])
    stack.axis = .vertical
    stack.alignment = .center
    stack.spacing = 8
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.centerXAnchor.constraint(equalTo: view.centerXAnchor), stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      stack.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
      stack.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
    ])
    spinner.startAnimating()
  }

  /// Once it's on screen, so whatever it says is seen.
  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard !started else { return }
    started = true
    let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
    note("opened \(providers.count): \(providers.map { $0.registeredTypeIdentifiers.joined(separator: "+") }.joined(separator: ", "))")
    Task { await send(providers) }
  }

  private func note(_ step: String) { trail.append(step) }

  private func send(_ providers: [NSItemProvider]) async {
    let credential = Credential.load()
    do {
      guard let credential else { throw Shared.Failed(reason: "Not paired") }
      guard !providers.isEmpty else { throw Shared.Failed(reason: "Nothing to send") }
      var shared: [Shared.File] = []
      for (n, p) in providers.enumerated() {
        let f = try await Shared.file(p, n)
        note("read \(f.name) \(f.type)")
        shared.append(f)
      }
      defer { for f in shared { try? FileManager.default.removeItem(at: f.url.deletingLastPathComponent()) } }
      let files = try await Shared.upload(shared, credential)
      note("uploaded \(files.count)")
      try await Shared.draft(files, credential)
      note("in the draft")
      spinner.stopAnimating()
      said.text = "Sent"
      try? await Task.sleep(for: .seconds(0.6))
      done(nil)
    } catch {
      spinner.stopAnimating()
      let reason = (error as? Shared.Failed)?.reason ?? "Didn't send"
      said.text = reason
      why.text = error is Shared.Failed ? nil : error.localizedDescription
      if let credential { await Shared.report(reason, error, trail, credential) }
      try? await Task.sleep(for: .seconds(3))
      done(error)
    }
  }

  /// Closes the share sheet; with no request to answer (none came), it's this view that goes.
  private func done(_ error: Error?) {
    guard let context = extensionContext else { return dismiss(animated: true) }
    if let error { context.cancelRequest(withError: error) } else { context.completeRequest(returningItems: nil) }
  }
}

nonisolated enum Shared {
  struct Failed: LocalizedError {
    let reason: String
    var errorDescription: String? { reason }
  }

  struct File: Sendable {
    let url: URL
    let name: String
    let type: String
  }

  /// A shared item as a file of its own here: a video or file as it is, a photo too when it's a
  /// JPEG, PNG or GIF, any other picture (HEIC) made a JPEG, as the app sends photos.
  /// On the main actor, where the share sheet's providers are.
  @MainActor static func file(_ p: NSItemProvider, _ n: Int) async throws -> File {
    let kinds: [UTType] = [.movie, .image, .data]
    guard let kind = kinds.first(where: { p.hasItemConformingToTypeIdentifier($0.identifier) }),
      let id = p.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: kind) == true })
    else { throw Failed(reason: "Can't read it") }
    let dir = FileManager.default.temporaryDirectory.appending(path: "share-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let given = UTType(id)
    let fallback = kind == .image ? "photo" : kind == .movie ? "video" : "file"
    let stem = p.suggestedName.flatMap { ($0 as NSString).deletingPathExtension }.flatMap { $0.isEmpty ? nil : $0 } ?? "\(fallback)\(n == 0 ? "" : "-\(n + 1)")"
    let url: URL = try await withCheckedThrowingContinuation { done in
      _ = p.loadFileRepresentation(forTypeIdentifier: id) { from, error in
        guard let from else { return done.resume(throwing: error ?? Failed(reason: "Can't read it")) }
        // The provider's file goes when this returns.
        let ext = from.pathExtension.isEmpty ? (given?.preferredFilenameExtension ?? "") : from.pathExtension
        let to = dir.appending(path: ext.isEmpty ? stem : "\(stem).\(ext)")
        do {
          try FileManager.default.copyItem(at: from, to: to)
          done.resume(returning: to)
        } catch {
          done.resume(throwing: error)
        }
      }
    }
    if kind == .image, let t = given, ![UTType.jpeg, .png, .gif].contains(where: { t.conforms(to: $0) }) {
      let to = dir.appending(path: "\(stem).jpg")
      if let source = CGImageSourceCreateWithURL(url as CFURL, nil),
        let out = CGImageDestinationCreateWithURL(to as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
      {
        CGImageDestinationAddImageFromSource(out, source, 0, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        if CGImageDestinationFinalize(out) { return File(url: to, name: to.lastPathComponent, type: "image/jpeg") }
      }
    }
    let type = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? given?.preferredMIMEType ?? "application/octet-stream"
    return File(url: url, name: url.lastPathComponent, type: type)
  }

  /// The files up to the core's blobs at once, as attachments in the order shared.
  @concurrent static func upload(_ files: [File], _ credential: Credential) async throws -> [JSON] {
    try await withThrowingTaskGroup(of: (Int, JSON).self) { group in
      for (n, f) in files.enumerated() {
        group.addTask { (n, try await upload(f, credential)) }
      }
      var out: [(Int, JSON)] = []
      for try await f in group { out.append(f) }
      return out.sorted { $0.0 < $1.0 }.map(\.1)
    }
  }

  /// Streams it up to the core's blobs: the attachment it is there.
  static func upload(_ f: File, _ c: Credential) async throws -> JSON {
    var r = c.request("blobs")
    r.httpMethod = "PUT"
    r.setValue(f.type, forHTTPHeaderField: "Content-Type")
    r.timeoutInterval = 600
    let (data, response) = try await URLSession.shared.upload(for: r, fromFile: f.url)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 413 { throw Failed(reason: "Too big") }
    if status == 507 { throw Failed(reason: "Core's disk is full") }
    let stored = JSON.parse(data) ?? .null
    guard status == 200, let hash = stored["hash"].string else { throw Failed(reason: "Didn't upload") }
    return ["blob": .string(hash.replacingOccurrences(of: "sha256:", with: "")), "name": .string(f.name), "type": .string(f.type), "size": .number(stored["bytes"].number ?? 0)]
  }

  /// Into the draft on the Mac the user is at.
  static func draft(_ files: [JSON], _ c: Credential) async throws {
    var r = c.request("draft/files")
    r.httpMethod = "POST"
    r.setValue("application/json", forHTTPHeaderField: "Content-Type")
    r.httpBody = JSON.object(["files": .array(files)]).data
    r.timeoutInterval = 30
    let (_, response) = try await URLSession.shared.data(for: r)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw Failed(reason: "Didn't go through") }
  }

  /// A share that didn't go, to the core's errors, with what it got through. Best effort: one the core
  /// can't take is still said on screen.
  static func report(_ reason: String, _ error: Error, _ trail: [String], _ c: Credential) async {
    var r = c.request("draft/failed")
    r.httpMethod = "POST"
    r.setValue("application/json", forHTTPHeaderField: "Content-Type")
    r.timeoutInterval = 5
    let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? ""
    r.httpBody =
      JSON.object([
        "device": .string(Pairing.device), "build": .string(build), "summary": .string("Share: \(reason)"),
        "trail": .array(trail.map(JSON.string)), "report": .string(String(describing: error)),
      ]).data
    _ = try? await URLSession.shared.data(for: r)
  }
}
