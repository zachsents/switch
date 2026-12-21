// The pace and overlap flags of Dec 21, replayed: 24 were raised by 14:26 on tasks building parts of
// two projects. 11 said a task held its results, 9 that it walked a list alone, 4 that one pair was
// the same work. The fixture is bare (scripts/supervise-fixture.ts --bare): no words of theirs.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { gunzipSync } from "node:zlib"

import { fixtureBrain, isFixture, replay } from "./supervise-replay.ts"

const MIN = 60_000
/** Dec 21, 2026, Pacific time. */
const at = (h: number, m: number) => 1_797_840_000_000 + (h * 60 + m) * MIN

const fixture: unknown = JSON.parse(
  gunzipSync(readFileSync(new URL("fixtures/supervise-dec21.json.gz", import.meta.url))).toString(),
)
if (!isFixture(fixture)) {
  throw new Error("fixtures/supervise-dec21.json.gz isn't a fixture")
}
const raised = replay(fixtureBrain(fixture), at(10, 10), at(14, 27), [], true)
const of = (kind: string) => raised.filter((r) => r.id.startsWith(`task:${kind}:`))

test("Dec 21 fixture: builds that commit and merge as they go aren't walking a list", () => {
  expect(of("serial")).toEqual([])
})

test("Dec 21 fixture: only the task sitting on its changes is batching, and it closes itself", () => {
  expect(of("batching").map((r) => [r.task, r.at, r.closed])).toEqual([
    ["task-9422a8d25b43", at(13, 10), at(13, 12)],
  ])
})

test("Dec 21 fixture: a pair is raised once, though each of the two stops and resumes", () => {
  expect(of("overlap").map((r) => [r.id, r.at])).toEqual([
    ["task:overlap:task-39b220a76074|task-f983f270645a", at(12, 29)],
  ])
  expect(of("overlap")[0]?.closed).not.toBeNull()
})
