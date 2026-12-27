import XCTest

@testable import Switchboard

/// What the phone holds as the core sends it (packages/core/src/light.ts): a snapshot, what was
/// missed as rows, pages as they're opened, and all of it kept for the next run.
@MainActor final class HeldTests: XCTestCase {
  private func line(_ seq: Int, _ text: String, home: String = HOME, mentions: [String] = []) -> JSON {
    [
      "seq": .number(Double(seq)), "time": .number(Double(seq)), "who": "user", "text": .string(text), "home": .string(home),
      "mentions": .array(mentions.map(JSON.string)),
    ]
  }

  private func chat(_ space: String, _ lines: [JSON], more: Bool = false) -> JSON {
    ["chats": [["space": .string(space), "more": .bool(more), "lines": .array(lines)]]]
  }

  private func row(_ id: String, _ status: String, turn: String = "t1", items: [JSON] = []) -> JSON {
    [
      "id": .string(id), "parent": "space:home", "title": "Work", "status": .string(status), "turn": .string(turn), "opened": 1,
      "home": "home", "since": 10, "items": .array(items),
    ]
  }

  private func step(_ seq: Int, _ kind: String, turn: String = "t1", cut: Bool = false) -> JSON {
    ["seq": .number(Double(seq)), "turn": .string(turn), "kind": .string(kind), "id": .string("c\(seq)"), "text": .string("\(seq)"), "cut": .bool(cut)]
  }

  private func event(_ seq: Int, _ type: String, _ payload: JSON) -> StoredEvent {
    StoredEvent(["seq": .number(Double(seq)), "time": .number(Double(seq)), "type": .string(type), "source": "agent", "payload": payload])!
  }

  /// A snapshot of these, each with some of what the core sends.
  private func snapshot(_ parts: JSON...) -> Snapshot {
    Snapshot(.object(parts.reduce(into: [:]) { all, part in all.merge(part.object) { .array($0.array + $1.array) } }))
  }

  private let spaces: JSON = ["spaces": [["id": "home", "name": "Home"], ["id": "a", "name": "A"], ["id": "b", "name": "B"]]]

  func testASnapshot() {
    let s = snapshot(
      spaces, ["threads": [row("task-1", "running")], "backgroundJobs": []], ["actions": [["id": "i-1", "title": "Pick one"]]],
      chat("a", [line(5, "five", home: "a", mentions: ["b"])]), chat("b", [line(9, "nine", home: "b")], more: true))
    XCTAssertEqual(s.spaces.count, 3)
    XCTAssertEqual(s.threads["task-1"]?.status, "running")
    XCTAssertEqual(s.actions.count, 1)
    XCTAssertEqual(s.chats["a"]?.lines.map(\.seq), [5])
    // The line that mentions B is older than what's held of B's chat: it comes with the page before,
    // which would never be asked for past it.
    XCTAssertEqual(s.chats["b"]?.lines.map(\.seq), [9])
  }

  func testWhatWasMissedIsDrawnOverWhatWasHeld() {
    let brain = Brain()
    brain.applySnapshot(20, snapshot(spaces, ["threads": [row("task-1", "running")]]))
    brain.addThreadPage("task-1", ["items": [step(11, "text"), step(12, "tool")], "more": false], before: .max)
    XCTAssertEqual(brain.threads["task-1"]?.loaded, true)

    // Away: it ended, and began again.
    let missed = Missed([
      "seq": 90, "types": ["turn.ended"], "state": ["threads": [row("task-1", "running", turn: "t2", items: [step(80, "tool", turn: "t2")])]],
    ])
    brain.catchUp(missed.seq, missed.threads, missed.jobs)
    let held = brain.threads["task-1"]
    XCTAssertEqual(held?.items.map(\.seq), [11, 12, 80], "what was drawn stays, with the step that's out now")
    XCTAssertEqual(held?.loaded, false, "and it's to be paged in again")
    XCTAssertEqual(brain.seq, 90)

    // One comes live before the page does.
    brain.apply([event(91, "turn.text", ["thread": "task-1", "turn": "t2", "text": "So"])])
    let page: JSON = ["items": [step(11, "text"), step(12, "tool"), step(40, "text"), step(80, "tool", turn: "t2")], "more": true, "row": row("task-1", "running")]
    brain.addThreadPage("task-1", page, before: .max)
    XCTAssertEqual(brain.threads["task-1"]?.items.map(\.seq), [11, 12, 40, 80, 91])
    XCTAssertEqual(brain.threads["task-1"]?.loaded, true)
  }

  func testWhatWasScrolledBackToStaysUnlessSomethingWasMissedAfterIt() {
    let brain = Brain()
    brain.applySnapshot(20, snapshot(spaces, ["threads": [row("task-1", "running")]]))
    brain.addThreadPage("task-1", ["items": [step(11, "tool", cut: true), step(12, "text")], "more": true], before: .max)
    brain.addThreadPage("task-1", ["items": [step(5, "text"), step(6, "text")], "more": false], before: 11)
    brain.addEntries("task-1", ["items": [step(11, "tool")]])
    let items = { brain.threads["task-1"]?.items ?? [] }
    let away = { (seq: Int) in brain.catchUp(seq, [ThreadRow(self.row("task-1", "running", items: [self.step(seq, "tool")]))!], [:]) }

    // Back soon: its latest reaches what was held.
    away(40)
    brain.addThreadPage("task-1", ["items": [step(11, "tool", cut: true), step(12, "text"), step(30, "text"), step(40, "tool")], "more": true], before: .max)
    XCTAssertEqual(items().map(\.seq), [5, 6, 11, 12, 30, 40])
    XCTAssertEqual(items()[2].cut, false, "a step that was opened stays whole")
    XCTAssertEqual(brain.threads["task-1"]?.more, false, "there's nothing before what was scrolled back to")

    // Twice before a page came, the last of it past what was held: the step held then isn't the end of a whole transcript.
    away(80)
    away(90)
    XCTAssertEqual(items().map(\.seq), [5, 6, 11, 12, 30, 40, 80, 90])
    brain.addThreadPage("task-1", ["items": [step(80, "tool"), step(85, "text"), step(90, "tool")], "more": true], before: .max)
    XCTAssertEqual(items().map(\.seq), [80, 85, 90])
    XCTAssertEqual(brain.threads["task-1"]?.more, true)
  }

  func testATaskAtWorkOpensOnItsEndBeforeItsPageIsIn() {
    let brain = Brain()
    let end = { (items: [JSON]) -> JSON in ["threads": [self.row("task-1", "running", items: items)]] }
    let items = { brain.threads["task-1"]?.items.map(\.seq) ?? [] }
    brain.applySnapshot(20, snapshot(spaces, end([step(15, "text"), step(16, "tool")])))
    brain.apply([event(21, "turn.text", ["thread": "task-1", "turn": "t1", "text": "So"])])
    XCTAssertEqual(items(), [15, 16, 21])
    // Never opened, it's its end as it stands now: what was held may have a gap after it.
    brain.catchUp(60, [ThreadRow(row("task-1", "running", items: [step(50, "text"), step(60, "tool")]))!], [:])
    XCTAssertEqual(items(), [50, 60])
    brain.addThreadPage("task-1", ["items": [step(40, "text"), step(45, "text"), step(50, "text"), step(60, "tool")], "more": true], before: .max)
    XCTAssertEqual(items(), [40, 45, 50, 60])
    XCTAssertEqual(brain.threads["task-1"]?.loaded, true)
  }

  func testAThreadThatEndedComesWithItsPageAndItsTurn() {
    let brain = Brain()
    brain.applySnapshot(20, snapshot(spaces))
    brain.addThreadPage("task-9", ["items": [step(3, "text")], "row": row("task-9", "failed")], before: .max)
    XCTAssertEqual(brain.threads["task-9"]?.status, "failed")
    XCTAssertFalse(brain.running.contains("task-9"))
    // One not held starts a turn: its row comes with it.
    brain.apply([event(30, "turn.started", ["thread": "task-7", "turn": "t5", "text": "Go", "row": row("task-7", "running", turn: "t5")])])
    XCTAssertEqual(brain.threads["task-7"]?.title, "Work")
    XCTAssertTrue(brain.running.contains("task-7"))
    // Read before it ended, and in after: it stays ended.
    brain.apply([event(31, "turn.ended", ["thread": "task-7", "turn": "t5", "status": "done"])])
    brain.addThreadPage("task-7", ["items": [step(30, "user", turn: "t5")], "row": row("task-7", "running", turn: "t5")], before: .max)
    XCTAssertEqual(brain.threads["task-7"]?.status, "done")
    XCTAssertFalse(brain.running.contains("task-7"))
  }

  func testAPageAskedForBeforeASnapshotLeavesNoHole() {
    let brain = Brain()
    brain.applySnapshot(50, snapshot(spaces, chat("a", [line(30, "x", home: "a"), line(40, "y", home: "a")], more: true)))
    // Asked for what's before 30; then a snapshot with only the newest came.
    brain.applySnapshot(60, snapshot(spaces, chat("a", [line(40, "y", home: "a")], more: true)))
    brain.addChatPage("a", ["lines": [line(10, "w", home: "a")], "more": false], before: 30)
    XCTAssertEqual(brain.chats["a"]?.lines.map(\.seq), [40])
    XCTAssertEqual(brain.chats["a"]?.more, true)
    brain.addChatPage("a", ["lines": [line(10, "w", home: "a"), line(30, "x", home: "a")], "more": false], before: 40)
    XCTAssertEqual(brain.chats["a"]?.lines.map(\.seq), [10, 30, 40])
  }

  func testASnapshotKeepsATranscriptThatWasOpenedAndWhatWasSent() {
    let brain = Brain()
    brain.applySnapshot(20, snapshot(spaces, ["threads": [row("task-1", "running")]]))
    brain.addThreadPage("task-1", ["items": [step(11, "text")], "more": false], before: .max)
    brain.pending["m"] = Pending(id: "m", space: HOME, text: "Hi", time: 0, landed: 41)
    brain.applySnapshot(40, snapshot(spaces))
    XCTAssertEqual(brain.threads["task-1"]?.items.count, 1)
    XCTAssertEqual(brain.threads["task-1"]?.loaded, false)
    XCTAssertTrue(brain.running.isEmpty, "not among those at work, it isn't running")
    XCTAssertEqual(brain.pending.count, 1, "its receipt came before the snapshot, its line after")
    brain.catchUp(41, [], [:])
    XCTAssertEqual(brain.pending.count, 0)
  }

  func testStepsCutToTheirLinesComeWhole() {
    let brain = Brain()
    brain.applySnapshot(20, snapshot(spaces, ["threads": [row("task-1", "running")]]))
    brain.addThreadPage("task-1", ["items": [step(11, "tool", cut: true), step(12, "text")]], before: .max)
    XCTAssertEqual(brain.threads["task-1"]?.items.map(\.cut), [true, false])
    brain.addEntries("task-1", ["items": [["seq": 11, "turn": "t1", "kind": "tool", "input": ["command": "all of it"]]]])
    XCTAssertEqual(brain.threads["task-1"]?.items.first?.input["command"].str, "all of it")
    XCTAssertEqual(brain.threads["task-1"]?.items.map(\.cut), [false, false])
  }

  func testNothingSaysAChatIsTypingUntilTheCoreHas() {
    var s = snapshot(spaces)
    s.threads["space:a"] = ThreadRow(["id": "space:a", "status": "running", "turn": "t1", "since": 5])
    let brain = Brain()
    brain.hold(10, s)
    XCTAssertTrue(brain.ready)
    XCTAssertNil(brain.typingSince("a"), "it ran when the app last did")
    brain.catchUp(12, [], [:])
    XCTAssertEqual(brain.typingSince("a"), 5)
  }

  func testAnExchangeThatMovedTakesItsReplyAlong() {
    let reply = { (seq: Int) -> JSON in ["seq": .number(Double(seq)), "who": "agent", "text": "Yes", "home": "a"] }
    let brain = Brain()
    brain.applySnapshot(
      50, snapshot(spaces, chat("a", [reply(10), line(20, "And this?", home: "a"), reply(21)]), chat("b", []), ["replies": [["space": "a", "seq": 21]]]))
    brain.readTo("a", 15)
    XCTAssertEqual(brain.unreadAt("a"), 21)
    brain.apply([event(51, "message.moved", ["seq": 20, "seqs": [20, 21], "from": "a", "to": "b"])])
    XCTAssertNil(brain.unreadAt("a"))
    XCTAssertEqual(brain.unreadAt("b"), 21)
    XCTAssertEqual(brain.chats["b"]?.lines.map(\.home), ["b", "b"])
  }

  func testWhatsHeldIsThereNextTime() async throws {
    addTeardownBlock { Last.forget() }
    let brain = Brain()
    let said = (1...80).map { line($0, "Line \($0)", home: "a", mentions: ["b"]) }
    brain.applySnapshot(
      100,
      snapshot(
        spaces, ["threads": [row("task-1", "running"), row("task-2", "done"), row("space:a", "done")], "prefs": ["theme": ["night", 1, true, .null]]],
        [
          "actions": [
            [
              "id": "i-1", "title": "Send it", "kind": "approval", "drafts": [["name": "text", "label": "Text", "text": "Hey"]],
              "links": [["label": "See", "url": "https://example.com/a"]], "action": ["label": "Open", "app": "x", "tool": "y", "args": ["n": 1]],
            ]
          ],
        ], ["widgets": [["app": "clock", "name": "next", "space": "a", "input": ["city": "Oslo"]]], "reads": [["space": "a", "seq": 70]]],
        chat("a", said), chat("b", [])))
    brain.addThreadPage("task-1", ["items": .array((1...200).map { step($0, "tool") }), "more": false], before: .max)
    brain.react(80, agent: false, Reaction(.love))

    await Last(core: "http://core:1", seq: brain.seq, stale: false, held: brain.held, offered: [Offered(app: "clock", name: "next", title: "Next", refresh: ["*.rang"])])
      .keep()
    let other = await Last.read("http://core:2")
    XCTAssertNil(other, "another core's")
    let kept = await Last.read("http://core:1")
    let last = try XCTUnwrap(kept)
    XCTAssertEqual(last.seq, 100)
    XCTAssertFalse(last.stale)
    XCTAssertEqual(last.offered.first?.refreshes(on: "clock.rang"), true)

    let next = Brain()
    next.hold(last.seq, last.held)
    XCTAssertEqual(next.spaces, brain.spaces)
    XCTAssertEqual(next.actions, brain.actions)
    XCTAssertEqual(next.widgets, brain.widgets)
    XCTAssertEqual(next.prefs, brain.prefs)
    XCTAssertEqual(next.reads, brain.reads)
    XCTAssertEqual(next.chats["a"]?.lines, brain.chats["a"]?.lines.suffix(50))
    XCTAssertEqual(next.chats["a"]?.more, true)
    XCTAssertEqual(next.threads["task-1"]?.items.count, 80, "the last of the transcript it was opened to")
    XCTAssertEqual(next.threads["task-1"]?.loaded, false)
    XCTAssertNil(next.threads["task-2"], "one that ended, and was never opened")
    XCTAssertNotNil(next.threads["space:a"])
    XCTAssertFalse(next.current)
  }
}
