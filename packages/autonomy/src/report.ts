// A task's report, read before it reaches the user (agent slots.ts `Reports`): the reply check's
// hands question, asked of the report as a say's is asked of the say (app.ts `say`). What needs
// their hands is an ask, not a report (Switchboard's sb/mcp.rs:2567).
import type { Database } from "bun:sqlite"
import { Reports } from "@switch/agent"
import type { Report } from "@switch/agent"
import { Brain, defineRead, SpaceId } from "@switch/brain"
import { Models } from "@switch/models"
import { Effect, Layer } from "effect"

import { placeOf } from "./app.ts"
import { openExpectations } from "./expect.ts"
import { rulesFor } from "./memory.ts"
import { gate, lookedUp, actionRules, freshStatus, actionCheck } from "./gate.ts"
import { items } from "./items.ts"
import { rulesAt } from "./rules.ts"

/** What the task was started with: its brief, the first words in its thread. */
const briefOf = (db: Database, thread: string) =>
  db
    .query<{ text: string }, [string]>(
      `SELECT json_extract(body, '$.text') AS text FROM thread_items WHERE thread = ?
         AND json_extract(body, '$.kind') = 'user' AND trim(json_extract(body, '$.text')) != ''
       ORDER BY seq LIMIT 1`,
    )
    .get(thread)?.text ?? ""

/** What the report is read against: the task's brief, their open items, open expectations. */
export const reportContext = (db: Database, report: Report, space: string) => {
  const brief = briefOf(db, report.thread)
  return [
    `The task it reports on: ${report.title}${brief === "" ? "" : `\nIts brief:\n${brief.slice(0, 2000)}`}`,
    `Their open items: ${
      items(db, { status: "open" })
        .map((i) => `${i.title} (${i.space})`)
        .join("; ") || "none"
    }`,
    `Open expectations: ${
      openExpectations(db, [space])
        .map((x) => x.what)
        .join("; ") || "none"
    }`,
  ].join("\n\n")
}

/** Where a report's task is, what it's read against there, and the user's rules for it. */
const atRead = defineRead("autonomy/report/at", (db, report: Report) => {
  const space = SpaceId.make(placeOf(db, report.thread).space)
  return {
    space,
    context: [
      reportContext(db, report, space),
      "This turn:",
      ...lookedUp(db, report.turn).slice(-14),
    ].join("\n"),
    rules: rulesFor(db, space, report.text, 4),
    preferences: rulesAt(db, [space], report.text),
  }
})

const read = (report: Report) =>
  Effect.gen(function* reading() {
    const brain = yield* Brain
    const at = yield* brain.read(atRead, report)
    const verdict = yield* gate("report", {
      also: [
        ...actionRules(at.rules),
        ...(report.steering === true ? [actionCheck] : [freshStatus]),
      ],
      firm: true,
      without: report.steering === true ? ["hands"] : [],
      key: `${report.steering === true ? "steer" : "report"}:${report.turn}`,
      space: at.space,
      text: report.text,
      context: at.context,
      preferences: at.preferences,
      turn: report.turn,
      bypass: report.bypass,
      work: report.thread,
    })
    if (verdict.pass) {
      return null
    }
    if (report.steering === true) {
      return verdict.reasons.join(" ")
    }
    return `Before this report goes to the user: ${verdict.reasons.join(" ")} If the check is wrong here, end on it again with a last line "bypass: why".`
  })

/** The Reports slot: each task's report read once before it goes. An unavailable review returns it for retry. */
export const reportsLayer = Layer.effect(
  Reports,
  Effect.gen(function* making() {
    const brain = yield* Brain
    const models = yield* Models
    return {
      read: (report: Report) =>
        read(report).pipe(
          Effect.provideService(Brain, brain),
          Effect.provideService(Models, models),
          Effect.orElseSucceed(() => "Review unavailable; retry before committing."),
        ),
    }
  }),
)
