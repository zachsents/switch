import XCTest

@testable import Switchboard

/// The app's reports of itself, kept until the core has them (Reports.swift).
final class ReportsTests: XCTestCase {
  private var file = URL.temporaryDirectory

  override func setUp() { file = URL.temporaryDirectory.appending(path: "reports-\(UUID().uuidString).jsonl") }
  override func tearDown() { try? FileManager.default.removeItem(at: file) }

  private func report(_ id: String, _ kind: String, core: String = "lemon", bytes: Int = 10) -> Reports.Report {
    let filler = String(repeating: "x", count: bytes)
    return Reports.Report(id: id, core: core, payload: .object(["kind": .string(kind), "data": .string(filler)]))
  }

  /// What's left for `core`, oldest first, each taken as the core takes them.
  private func all(_ reports: Reports, _ core: String = "lemon") async -> [String] {
    var ids: [String] = []
    while let r = await reports.next(core) {
      ids.append(r.id)
      reports.drop(r.id)
    }
    return ids
  }

  func testTheyOutliveTheApp() async {
    let first = Reports(file: file)
    first.add(report("a", "net"))
    first.add(report("b", "stall"))
    // Its queue done with both, and with writing them.
    _ = await first.next("lemon")
    _ = await first.next("lemon")
    let second = Reports(file: file)
    second.add(report("a", "net"))
    let ids = await all(second)
    XCTAssertEqual(ids, ["a", "b"])
  }

  func testTooManyLoseTheOldestFreezesFirst() async throws {
    let reports = Reports(file: file, most: 5000)
    reports.add(report("net", "net", bytes: 500))
    reports.add(report("metrics", "metrics", bytes: 500))
    for n in 1...6 { reports.add(report("stall \(n)", "stall", bytes: 1200)) }
    reports.add(report("frames", "frames", bytes: 500))
    _ = await reports.next("lemon")
    _ = await reports.next("lemon")
    XCTAssertLessThanOrEqual(try Data(contentsOf: file).count, 5000)
    let some = await all(reports)
    XCTAssertEqual(some, ["net", "metrics", "stall 5", "stall 6", "frames"])

    for n in 1...4 { reports.add(report("net \(n)", "net", bytes: 1500)) }
    reports.add(report("late", "stall", bytes: 1500))
    let links = await all(reports)
    XCTAssertEqual(links, ["net 2", "net 3", "net 4"])
  }

  func testEachGoesToItsOwnCore() async {
    let reports = Reports(file: file)
    reports.add(report("early", "net", core: ""))
    reports.add(report("theirs", "net", core: "plum"))
    let before = await reports.next("lemon")
    XCTAssertNil(before)
    reports.claim("lemon")
    let mine = await all(reports)
    XCTAssertEqual(mine, ["early"])
    let theirs = await all(reports, "plum")
    XCTAssertEqual(theirs, ["theirs"])
  }

  func testALineThatWontReadLosesOnlyItself() async throws {
    let good = try JSONEncoder().encode(report("good", "net"))
    try (Data("{\"id\": half a li\n".utf8) + good + Data("\n".utf8)).write(to: file)
    let ids = await all(Reports(file: file))
    XCTAssertEqual(ids, ["good"])
  }
}
