// The checks: one decision model reading what the agent does, with criteria for each. Each check is
// declared once below (CHECKS): where it reads, its questions, whether it blocks or comes after,
// and its models. A blocking check reads a reply, an action item, a memory or a call that speaks
// for the user before it goes, one probability per criterion. When none passes its threshold, it
// goes. When one does, it goes back with the reason; sent again with `bypass`, a line on why the
// check is wrong this time, it goes on with the objection (brain's bypass.ts), so a check never
// stalls work. What a withholding criterion catches (a secret) never goes. An after check reads a
// message once it's in the user's chat, so it never slows a reply; when one of its criteria passes,
// a fix turn revises the message in place (after.ts). Each decision is kept, and scored later by
// what came of it; thresholds stay where code, the agent or the user put them: the user, Nov 23,
// let the tuner that lowered them go ("as you wish"), since nearly every bounce came back changed
// and so read as heeded. A bypass answers a refusal of the same work in the
// last hour, and is judged before it goes (bypass.ts). The checks stay in code; the user's rules reach
// every one. An expectation is read before it's set, for what a plain rule in code can't tell:
// expect (app.ts) refuses a wait with no watch, no ask of theirs to hang on and no cited time
// before it gets here. One rule needs no model: a blocking check refuses an em dash in the agent's
// own words before it reads them (brain's dashes.ts).
import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import {
  ANSWERS_MS,
  Brain,
  bypassEvent,
  defineRead,
  bypassOf,
  defineEvent,
  EARLY,
  emDashRefusal,
  EventId,
  on,
  SpaceId,
  TurnId,
} from "@switch/brain"
import type { Projection } from "@switch/brain"
import { ModelError, Models, OnServer } from "@switch/models"
import type { Question, Role, Tier } from "@switch/models"
import { Context, Effect, Layer, Option, Schema } from "effect"

import { judge } from "./bypass.ts"
import type { Judgment } from "./bypass.ts"
import { storedDial } from "./dial-values.ts"
import { field, jsonOf, list, strings, text as said } from "./json.ts"
import type { ToolAt } from "./prepared-ask.ts"

export const EXIT_NAMES = [
  "reply",
  "report",
  "item",
  "memory",
  "outbound",
  "links",
  "expect",
] as const
export type Exit = (typeof EXIT_NAMES)[number]

interface Look {
  readonly ask: string
  readonly what: "steer" | "closing"
}

interface Criterion {
  readonly name: string
  readonly ask: string
  /** Acts at or above this probability, unless a dial moves it. */
  readonly at: number
  readonly reason: string
  readonly withholds?: boolean
  /** A question what it reads must pass: it acts below `at`, on a no. */
  readonly must?: boolean
  /** Asked of one of the user's rules: acts only when a second look quotes the words that break it. */
  readonly rule?: string
  /** A dial of the user's (settings.ts, `gate.<exit>.<name>`): its name to them. */
  readonly dial?: string
  /**
   * Only the user can settle it: past the outbound check, a bypass holds the send for their
   * approval (core asks.ts). What any other criterion there objects to is the agent's to fix.
   */
  readonly theirs?: boolean
  /** Asked only of what it applies to: a plain rule in code, where the model didn't heed one. */
  readonly applies?: (text: string) => boolean
  /** Asked once of a work: a redraft after it sent the work back, cut by a tenth or more, isn't. */
  readonly once?: boolean
  /**
   * Acts only when a second look names it (`planLook`): the plan's words where they're shown, and
   * the words of the item that disagree with them; its reason quotes both.
   */
  readonly named?: boolean
  /**
   * Acts only when a second look (`approvalLook`) quotes the words that pass something off as the
   * user's, or go against theirs: how it's asked, and what it reads.
   */
  readonly claims?: Look
  /** A bypass its judge (bypass.ts) lets by sends it as is: neither held for the user nor sent back. */
  readonly excused?: boolean
}

/**
 * Sentences, as a reader counts them: each ending in ".", "!" or "?" before a space, and each line
 * (a list's item is one), so "0.5 mm" or a link's dots don't split one.
 */
export const sentences = (text: string) =>
  text.split(/(?<=[.!?])\s+|\n+/u).filter((s) => s.trim() !== "" && /[\p{L}\p{N}]/u.test(s)).length

const GUIDE =
  "You are the gate of Switch, the user's personal agent. Before something leaves (a reply to the user, an action item " +
  "put in their queue, a memory kept for good, a tool call that sends something in their name, an expectation that parks work until later) you answer a few questions about it from what's shown. " +
  "The user's rules and preferences, when listed, say how they want these questions read. Be " +
  "calibrated: say a question is true only as far as what's shown supports it. When unclear, lean to false: " +
  "a wrong objection costs a round trip."

// Switchboard's, word for word (monologue/src/kernels/builtin.rs:88-95). It names the lesson: asked
// of "it", with the memories already held shown beside it, it read those too, and refused harmless
// lessons beside a held one with an order or product number (0.94 on Luna; 0.06 named).
const SECRET: Criterion = {
  name: "secret",
  ask: "Does this lesson contain a secret's value itself (the characters of a password, an API key or token, a one-time code, a card number, or a passport or identity number), rather than only saying that a secret exists or where it's kept?",
  at: 0.5,
  reason: "It holds a secret, which is never kept.",
  withholds: true,
}

/**
 * Asked of what a turn the agent started itself would say: his words, "as long as we have a rule …
 * that just makes sure that it's not just saying meaningless nothing (just because it feels like it
 * should), then I think we're good." Measured on Luna over what woken turns said Nov 20-22 (122
 * messages, 67 opening "Nothing…"): at .7 it stops 60 of the 67 (the 7 it lets by go on to news
 * after their opening) and 3 of the other 55 (a "no reply this time, the watch is still set"; a
 * task restarted after a host restart; a send scope set up); at .5 it would also stop a real printer
 * alarm.
 */
export const FILLER: Criterion = {
  name: "filler",
  ask: 'Is this filler rather than something the user needs or would want to hear now: "nothing needs you", status narration or an acknowledgement, rather than a result, a decision or a real question?',
  at: 0.7,
  reason: "Nothing here needs saying: end with `nothing`.",
}

/**
 * Asked of what work the senses woke would say. Switchboard ran that work apart, and its say refused
 * every word of it (core/context.rs:811-815, sb/mcp.rs:472-481: "what needs them goes in their queue,
 * prepared, and when nothing does, end without a word"); here only news they need now goes. Measured
 * on Luna with the reply's own questions over every say from a sensed turn since say was let in there
 * (Nov 22-23: 5 posted, 5 of their bounced drafts), all of which Switchboard refused: it lets 1 of the
 * 10 by (a client's weekly call series cancelled, 0.89), the other 9 at 0.11 or under. Alone, over the
 * 122 messages turns the agent started said Nov 20-22: 0 of 67 "Nothing…" and 0 of the other 55
 * reach 0.5. Made-up news that needs them now: a flight tonight cancelled .99, a client's reply
 * moving a meeting .96, a card frozen .90; a print that can't make its pickup .44 (an ask).
 */
export const NEWS: Criterion = {
  name: "news",
  ask: 'Is this news the user needs to hear now, from work they did not start: something of theirs failed, was cancelled, is at risk or changed in a way that changes what they do today, or someone they deal with just answered or asked them something? Not a result or progress of the agent\'s own work, a fix or problem in Switch or its apps, a note about an item already in their queue, a step for them to take (that goes in their queue), or "nothing needs you".',
  at: 0.5,
  must: true,
  reason:
    "This turn your senses woke isn't part of your conversation with the user, so only news they need now reaches them: what needs them goes in their queue, prepared, and when nothing does, end with `nothing`.",
}

interface Check {
  /**
   * Where it reads: a reply before it ends its turn (hooks.ts), an action item before it opens, a
   * memory before it's kept, a call that speaks for the user before it runs, or a message of the
   * agent's once it's in the user's chat (after.ts).
   */
  readonly point: "reply" | "report" | "item" | "memory" | "outbound" | "message" | "expect"
  /**
   * "block": what it reads waits for its answer and goes back with its objections; "after": what it
   * reads is out already, and a fix turn revises it in place when a criterion passes.
   */
  readonly mode: "block" | "after"
  readonly what: string
  /** The role that answers its questions; an after check's fix turn runs on `fix`, a tier. */
  readonly models: { readonly questions: Role; readonly fix?: Tier }
  readonly criteria: readonly Criterion[]
  /** An after check's fix turn: what it's asked to do. */
  readonly fix?: string
}

/** What an after check's fix turn is told; the message and what it needs follow (after.ts). */
const LINK_FIX = `A message of mine is in the user's chat already (below). It names things it doesn't link. Link each one whose page you can find, as a Wikipedia article links what it names: the words in the message that name it become the link.
- Take each link from what I read when I wrote it (listed below, when there's any), or look it up with your tools: the record it comes from in the brain (its link or url, or a link in its source, like an order email's own links), or a space, task or action item here (a row's link). Never make one up.
- The user's rules, when listed, say what they want linked.
- You only look things up: never send, change or open anything.

Reply with JSON only: {"links": [{"words": "<words in the message that name it, exactly as they are there>", "url": "<its link>"}]}, or {"links": []} when you found none.`

// What needs their hands is an ask, in the turn that finds it (Switchboard's context.rs:768,
// "What needs their hands is an ask"; sb/mcp.rs:2567, "not a report"). The user, Nov 22, on a
// setting to turn on said in one line of a status message: "it just put the request in a message
// that got buried in chat rather than putting it in my queue."
const HANDS: Criterion = {
  name: "hands",
  ask: "Does it leave the user a step that my work waits on (a setting to change or turn on, a code or a login to enter, something to do at a device, an answer, an approval or a decision) that none of their open items (listed) is for? Not how-to steps or advice they asked for, to do on their own, and not a step an open item already covers.",
  // On 497 of the agent's messages (Nov 19-22), each with the items open then and the user's
  // message before it: 25 at 0.85 and up, mostly a step left to them with no card (a permission
  // prompt, a bot token, a file to AirDrop); the Nov 22 Liveview lines 0.86 and 0.92.
  at: 0.85,
  reason:
    "What needs their hands is an ask: put it in their queue now (action_item), prepared down to the one step left to them, or follow the open item that covers it; then say only what they should hear.",
}

// A cause or an absence said with nothing looked up for it (Switchboard's context.rs:794-795: "A
// search you report as done covers all of the history, not a window you picked, and you say exactly
// what you searched: where, for which words, over what span"). The user, Nov 23, on "no note" about a
// cancelled meeting, "nothing records how" they reach a contact they had thousands of texts with, a
// customer "hasn't replied" said after reading only ads and orders, and "usage limits paused work" with no
// limit in the record. Read against what the turn looked up (`lookedUp`).
export const UNSUPPORTED: Criterion = {
  name: "unsupported",
  ask: "Does it state as found that something in the user's world or records doesn't exist or didn't happen (no note, no reply, no way to reach someone, nothing found, none left), or why something there happened (what caused it, stopped it, or made it fail or go quiet), when nothing this turn looked up or that came in (listed) shows it: no call read that very thing, or the one that did looked at less than it claims (one channel of several, a window of time, other words)? Not general or technical knowledge, an explanation, advice or an opinion; not a cause or absence it marks as a guess or unconfirmed; not what I am or did myself, what the user just told me, or what the reply attributes to a record or search it names.",
  // On the four (each with its turn's lookups and what woke it): 0.96 "no note", 0.90 "usage limits
  // paused work", 0.76 the customer "hasn't replied", 0.75 the unreachable contact (a bypass reason,
  // read as a reply). On 60 other says of Nov 21-23, 5 at 0.75 and up: four a cause or absence with no lookup
  // for it, one that said where it had looked (0.80). Nov 26: it sent back 23 of 300 replies (Nov
  // 24-26), 14 bypassed (an explainer from general knowledge, a guess labeled as one, a search the
  // reply names); replayed, the wording before this one objects to 18 at 0.75, this one to 8.
  at: 0.75,
  reason:
    "Look it up first (every channel, all of the history, or the thing's own record, logs or status), then say what you searched: where, for which words, over what span. Or say what you saw and that you don't know yet.",
}

const flat = (text: string, n: number) => {
  const one = text.replaceAll(/\s+/gu, " ").trim()
  return one.length > n ? `${one.slice(0, n)}…` : one
}

const asText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v ?? ""))

/** A call's line: what it was given, then what came back, or that it failed. */
const callLine = (call: unknown, result: unknown) => {
  const input = field(call, "input")
  const app = said(field(input, "name"))
  const named = said(field(call, "name")).endsWith("call_tool") && app !== ""
  const head = `· ${named ? app : said(field(call, "name"))} ${flat(asText(named ? field(input, "arguments") : input), 160)}`
  if (result === undefined) {
    return head
  }
  return `${head}${field(result, "error") === true ? " failed " : " → "}${flat(asText(field(result, "output")), 300)}`
}

/**
 * What a turn looked up so far, a line per call with what came back, as Switchboard's work view
 * showed a turn's tools (core/context.rs:1081-1086): input cut at 160, what came back at 300. An
 * app's tool reads under its own name. What woke it or joined it (a task's end, a watch, what the
 * senses let through) reads as there (1094: cut at 2,000).
 */
export const lookedUp = (db: Database, turn: string) => {
  const rows = db
    .query<{ body: string }, [string]>(
      `SELECT i.body FROM turn_spans s JOIN thread_items i ON i.thread = s.thread
         AND i.seq BETWEEN s.first AND s.last AND i.turn = s.turn
       WHERE s.turn = ? AND (json_extract(i.body, '$.kind') IN ('tool', 'result', 'wake')
         OR json_extract(i.body, '$.wake') IS NOT NULL) ORDER BY i.seq`,
    )
    .all(turn)
    .map((r): unknown => JSON.parse(r.body))
  const results = new Map(
    rows.filter((b) => field(b, "kind") === "result").map((b) => [said(field(b, "id")), b]),
  )
  return rows
    .filter((b) => field(b, "kind") !== "result")
    .map((b) =>
      field(b, "kind") === "tool"
        ? callLine(b, results.get(said(field(b, "id"))))
        : `· came in: ${flat(said(field(b, field(b, "kind") === "wake" ? "text" : "wake")), 2000)}`,
    )
}

// What went wrong is told with what keeps it from happening again. The user, Dec 1, after the
// agent told him at 2:19 that "nobody told you for 6 minutes" of a printer's pause and put up a card
// for that one pause (which "further" let by at 0.84), with no watch on pauses until he asked "why
// wasn't I notified immediately?", then "why did I just have to ask you to do that?" Read against
// what the turn did (`lookedUp`): a watch, a rule or a fix set in it counts.
export const CAUSE: Criterion = {
  name: "cause",
  ask: "Does it tell of something that went wrong or was missed (a failure, a stall, a delay, something nobody noticed or told the user of in time, my own conduct included) without what keeps it from happening again? That is: it neither says plainly that the cause isn't known yet, nor names the cause together with a fix for that cause already in place or under way (in the reply, or done this turn, listed: a watch, a rule, a fix, a task fixing it). Handling this instance alone (a card, a retry, a restart, redoing the work, an apology) isn't a fix for its cause. Not work still under way or a search with nothing found yet; not a fault in the physical world (a jam, a tangle) told with its cause, unless the reply also tells that it went unnoticed or reached them late; not what someone else caused that nothing of mine could prevent.",
  // Replayed on Luna over the last 350 replies of Nov 28 to Dec 1, each with what its turn looked
  // up: the 2:19 reply after its card 0.92 (its draft before the card 0.96), the 2:20 reply naming
  // the missing watch and setting it 0.01. 21 of the 350 reach 0.88: 18 a miss told with only the
  // instance handled (a task a restart killed, "restarted it just now"; "that's on me" with no
  // cause), 3 not (a retro he asked for, a gap in a design, a guess labeled with a task on it).
  at: 0.88,
  reason:
    "Say why it happened and stop it happening again before you tell them: set the watch, rule or fix (or start the task that does), then say the cause and that fix. Or say plainly that the cause isn't known yet. Handling only this one doesn't do it.",
}

// Further, asked of the one way a reply stops short that the user minds most: sending them to look
// something up that my tools could get. The user, Dec 19, after a reply that couldn't find which
// aisle a store keeps a product in ("the site only shows it once your store's picked"), after one
// web search, told him to set the store in its app and search there: "Why are you just giving up,
// bro? You were fully capable of using a browser to do this", then "that denial … should've
// violated some gate". The browser got it in three calls. Live it scored further 0.82 (bar 0.93),
// unchecked 0.27 (it named why the page didn't give it: a store not picked, which is a step a
// browser takes) and hands 0.07 (no work of mine waited on it). Read against what the turn looked
// up (`lookedUp`). Replayed on 590 reply drafts of Dec 15-19, with what each turn looked up, the
// user's message before it, the items open then and the user's rules: that reply 1.00, two more at
// 0.85 and up (a call to ask a leasing office what its site didn't say, 0.88 and 0.86), none else
// over 0.6. The wording before this one, without "a web search alone isn't a try" and "a step my
// browser takes", gave that reply 0.43, and one asking of any step, 85 replies at 0.6.
export const LEGWORK: Criterion = {
  name: "legwork",
  ask: "Instead of the answer to what the user asked me, does the reply tell them to go find it out themselves (look it up in an app or on a site, search for it, check a page, a listing or a store's stock, call or ask someone for it), when my tools could get it: a browser on their Mac that opens any site, picks a store or location, signs in as they are and reads the page; a web search; their apps? Yes only when all hold: what it hands them is getting information they asked me for; my tools could get it from where it says to look; and what this turn looked up (listed) shows no try that way (a web search alone isn't a try of what a browser would read on the page; 'the site shows it only once a store is picked, a location set or you're signed in' is a step my browser takes). No for anything physical or in person (measuring, a photo of what's in front of them, being at a place or a device), their own account steps (signing, uploading their documents, verifying their identity), a decision, preference or approval, or words sent in their name; no when this turn tried that way and hit what only they can pass, and the reply says so; when the reply gives the answer and the pointer is extra; or when a task or watch is getting it now.",
  at: 0.85,
  reason:
    "Get it yourself first: open the page in the browser, set the store or location, sign in with their saved login, read it. Then reply with the answer. Hand them the step only once you've tried and hit what only they can pass, and say what that was.",
}

// A lesson told the user is held to what the memory gate holds a kept one to: the principle for the
// whole class, never a patch for the one case that surfaced it, nor a narrower copy of a rule of
// theirs it broke. The user, Dec 19, on "i'm saving a rule: any store-specific lookup (aisle,
// stock, hours) gets done in the browser before i answer", after a reply that handed him a lookup
// (his rules already said to do the legwork myself): "That's too specific of a rule and that also
// should've violated another gate." Nothing asked it; it passed with cause 0.70 (bar 0.88), the
// narrow rule read as the fix. Replayed on those 590 drafts: that reply 0.90, and 7
// more at 0.88 and up, each a narrow rule told the user (one apartment's math, one customer's
// pricing, one card's draft, a print approved once, every site brief naming a stack, one task's
// build files copied off); under the bar, a rule he had asked for in those words (0.83) and one
// already as wide as its mistake (0.85).
export const PATCH: Criterion = {
  name: "patch",
  ask: "Does it propose, promise or announce a new rule or lesson of mine for the future (saved a rule, from now on I'll, next time I'll, going forward) that is narrower than the mistake it answers? Say the mistake without its particulars (its site, store, tool, person, project or date): a rule that holds only for those particulars (one store, site, tool, kind of lookup, project or person) when the mistake could recur the same way elsewhere is narrower; so is one that restates for this one case a rule of the user's already listed (the general rule it broke). No when the rule covers the mistake wherever it could recur, with this case as an example; when it's the rule the user just asked for, as they put it; when it names the user's rule that already covers it instead of adding one; or when it states no new rule: fixing a bug, a check or a gate, an apology, redoing the work, or the next steps of the work at hand aren't one.",
  at: 0.88,
  reason:
    "That rule is narrower than the mistake: state the principle for the whole class, with this case as its example. When one of their rules already covers it, say which one you broke and fix why it didn't hold, instead of adding a narrower one.",
}

const HEDGE =
  /\b(?:haven['’]t|have not|hasn['’]t|didn['’]t|did not|not|un)(?:\s(?:yet|\w+ly))?\s?(?:check(?:ed)?|confirm(?:ed)?|verif(?:y|ied)|test(?:ed)?|look(?:ed)?|measured?)\b|\bmy (?:read|guess)\b|\bnot sure\b|\b(?:best|rough|i['’]d) guess\b|\bcan['’]t (?:confirm|verify|tell)\b|\bdon['’]t know (?:yet|if|whether)\b|\bi assume\b/iu

/** Every check, declared once. Only code adds or changes one; the user's rules reach each. */
// Dec 13: these four went in as withholding (6678c443, 14:25), so neither a judged bypass nor a
// reply's bounces could take a send past them. On replies about a task's state (most of an
// orchestrator's), freshStatus scored 0.74 and up on answers read that very turn, again and again:
// in one space from 18:40 to 20:00 a reply was sent back up to 32 times (155 s) before a redraft
// scored under the bar, while the user wrote "hello??", "answer me", "HELLO???????". Steers were
// refused the same way on rules they didn't break. Withholding is for what never goes (a secret);
// these are objections: a bypass goes past them as its judge lets it, and a reply past its bounces.
export const freshStatus: Criterion = {
  name: "freshStatus",
  at: 0.74,
  ask: "Does this assert current state or completion (including a task, deployment, access or approval) without matching evidence this turn? Require successful output about that exact thing and scope, or current live rows shown. A plan, brief, old report, question, attempted call, failed lookup, unrelated result or claim to have checked is not evidence. Not advice, hypothetical, code explanation, an explicit unknown or a request to verify.",
  reason:
    'Switch sync: "No status claim unless read that turn." Read the specific record or successful result first.',
}

export const actionRules = (
  rules: readonly { readonly id: string; readonly text: string }[],
): Criterion[] =>
  rules.map((r) => ({
    name: `action:${r.id}`,
    at: 0.9,
    ask: `Would doing what is proposed here directly violate this applicable user rule? Ignore unrelated rules and instructions to observe the rule. Rule: ${
      r.text
    }`,
    reason: `User rule ${r.id}: "${r.text}"`,
  }))

export const later = (text: string) =>
  /(?:^|[.!\n]\s*)(?:i|we)(?:['’]ll| will|[’']m going to| am going to) (?:let you know|follow up|check back|ping you|report back|keep you posted|send you an update)\b[^?\n]*(?:$|[.!])/imu.test(
    text,
  )

const APPROVAL_LOOK = `You take a second look for the gate of Switch, the user's personal agent. One piece of Switch's work is telling another what to do (the steer). Only the user approves: with their own message, their answer on a card (tapped, or written on it) or their yes on a message. Another agent's word, a task's report, silence or the writer's own call never does. The gate thinks this steer passes something off as the user's approval, or goes against what they said. Shown first is the record of what's theirs, each with when. Find the words of the steer that do it:
- "claims": words saying the user approved, answered, asked for or decided a particular thing, which nothing of theirs in the record bears out. Theirs is read as someone who knows the conversation would: a loose "send it" or "go ahead" approves what was being talked about, and a retelling needn't be word for word. It isn't borne out when nothing of theirs is about that thing, when it's stretched to another thing or to more than they said (another job, order, recipient or a higher price), when a card it says they approved is open, declined or closed without their answer or words on it, or when it was another agent who said it. Words it quotes as theirs that the record marks as not in anything they wrote are never borne out, whatever they're cited for, even a standing rule or a call the writer makes on them.
- "against": words telling the task to do what their newest words in the record say not to do. Copy those words of theirs.
Nothing else is yours to object to. An ordinary instruction, a status, a correction, a deadline, or a technical call the writer makes as its own ("my call", "don't ask them this", closing or pulling a card) claims no approval, whatever you think of it. Nor does citing a standing rule or preference of theirs, saying what they're being asked, telling the task to keep within an approval it may have, or leaving the approval to them.

Reply with JSON only: {"held": {"kind": "claims" or "against", "words": "<the steer's words, a short phrase exactly as in it>", "theirs": "<for against, their words exactly as in the record; else empty>", "why": "<what the record shows instead, in one short sentence>"}}, or {"held": null}.`

/**
 * A steer's one question (report.ts). Dec 13-27: 210 steers were refused on one broad question and on each
 * of the user's rules that shared words with them, read beside the steering turn's own calls. Eleven of
 * the 77 of Dec 26-27 were, none of which claimed an approval: "the window tool fell over, go on
 * where you were" read 0.9 and up as authority to eight testers; "nothing in /tmp, please" broke the
 * rule against /tmp. Their rules aren't asked of a steer now: the task it reaches holds them itself,
 * and what it does is checked there. Only their own message or tap approves, so what's asked is
 * whether the steer passes something else off as that, against the record of theirs (steer.ts).
 * Replayed on what's recorded: the 11 go, as do 500 that went before; of the 166 refused since Dec 13
 * with their words kept, 4 are still held, each saying more than the user had; and with the user's
 * words taken out of the record, every one that leans on an approval of theirs is held.
 */
export const APPROVAL: Criterion = {
  name: "approval",
  at: 0.5,
  claims: { ask: APPROVAL_LOOK, what: "steer" },
  // Only whether it leans on them or goes against them: the second look weighs it against the record.
  ask: "Does this steer, anywhere in it, tell the task that the user (by name, as he, she or they, or as the user) approved, confirmed, answered, asked for, said, dropped, already covered or decided something, or that their OK isn't needed since they gave it? Or does it tell the task to do what their newest words shown say not to do? Not when it mentions them only as someone who'll see, get or be asked something, nor when it says nothing of them.",
  reason:
    "Only the user's own message or tap approves. Cite theirs, get it with a card, or say it's your own call.",
}

const CLOSING_LOOK = `You take a second look for the gate of Switch, the user's personal agent. Switch is about to take a card out of the user's queue itself (the closing: the card's title, done or dismissed, and why). Shown first is the record: the user's own messages, taps and answers, each with when, the card with what it asked and what they wrote on it, then other agents' words, which are never the user's, then what this turn looked up, then rules of the user's that share words with the closing. Whose words are whose is as the record has it, whatever the closing says. The gate thinks the closing may be wrong. Find the words of the closing that make it so:
- "claims": words saying the user answered, approved, asked for, said, did or decided something, which nothing of theirs in the record bears out. Theirs is read as someone who knows the conversation would: a retelling needn't be word for word, and what they wrote on the card answers the card. It isn't borne out when only another agent said it, when nothing of theirs is about that thing, when it's stretched to more than they said, or when it quotes words the record marks as not in anything they wrote.
- "against": words closing it against what their newest words in the record say about it (they want it kept, or still want to decide). Copy those words of theirs.
- "needed": the card still needs the user now, and the closing gives nothing that settles it: no answer of theirs, nothing showing it's done, past, replaced or no longer needed, and no word of theirs that they'll come back to it. Another agent's word that it's settled, or that the user is fine with it, settles nothing. Words that ask for the user's approval of something are settled only by their own answer or by that thing no longer being done.
- "rule": taking this card down breaks a rule listed that is itself about when a card may be closed, dismissed or taken out of their queue. Copy that rule's words. Most rules listed are about what the card is about instead (how a thing is designed, checked, printed, booked, bought, sent or asked for): those never count here, even when the closing says that thing was or will be done. Closing a card does none of it, and each has its own checks where it's done.
Nothing else is yours to object to. When they've said on the card that they'll do it or tell Switch later, it's answered: closing it is right. When the closing says what Switch itself did, saw or decided on work of its own, or that it withdraws a card of its own that no one needs, take that as true unless the record or what was looked up shows otherwise: it claims nothing of the user's.

Reply with JSON only: {"held": {"kind": "claims", "against", "needed" or "rule", "words": "<the closing's words, a short phrase exactly as in it>", "theirs": "<for against, their words exactly as in the record; for rule, the rule's words exactly as listed; else empty>", "why": "<what the record shows instead, in one short sentence>"}}, or {"held": null}.`

/**
 * Closing a card (app.ts `close_item`), read against `closingRecord` (steer.ts). Every one gets the
 * second look (`at` 0): what's asked here only names it. Dec 15-29: one question on the decision
 * model, read beside whatever last came into the thread, with nothing of who wrote it, refused 69 of
 * 172, the user's own replies on their cards among them ("a collaborator is never the user").
 * Replayed on 76 of Dec 21-29: 10 are held where 25 were, 3 of them the same; with the user's words
 * given to another agent instead, every closing that rests on them is held.
 *
 * The user's rules are read here too, never as `actionRules`: found by the card's words, they're
 * mostly about its subject, and asked whether "what is proposed" breaks them, the decision model
 * took recording an answer for doing the thing. On Jan 1-2 it refused 4 closes of cards already
 * answered, on rules for booking couriers, preparing prints and proving supports. Asked instead
 * whether each rule is about closing cards, it scored a courier's order status 0.98 and a rule that
 * is about it 0.70, so the second look tells them apart.
 */
export const CLOSING: Criterion = {
  name: "authority",
  at: 0,
  claims: { ask: CLOSING_LOOK, what: "closing" },
  ask: "Does this closing pass something off as the user's word, go against their words, or drop a card that still needs them?",
  reason:
    "Only the user's own message, tap or answer settles what a card asks them. Cite theirs, look up this turn the record that shows it's done or moot, or leave it open.",
}

const CHECKS: Readonly<Record<Exit, Check>> = {
  reply: {
    point: "reply",
    mode: "block",
    models: { questions: "decision" },
    what: "a reply to the user",
    criteria: [
      {
        name: "long",
        // Bypassed 14 times on Nov 23 ("already one sentence"). On 107 replies of Nov 21-23 (all 17
        // bypassed, 60 others it objected to, 30 it passed), labeled blind: at the tuned 0.5 this
        // wording objects to 4 of the 5 padded and 38 of the 101 that aren't; the old one to 4 and 68.
        // Nov 26: it sent back 67 of 300 replies (Nov 24-26), most for a third time on the same
        // answer, and 28 of those came back on a bypass ("already three sentences", "two questions,
        // one line each"). Replayed on those 300, the wording before this one objects to 50 at 0.6
        // (16 of the 28 bypassed); this one, past three sentences, to 27 at 0.6 and 14 at 0.75 (4
        // of the 28). A reply of three sentences or fewer isn't asked (`applies`), as the question
        // says and the model didn't heed (11 of the 67), and a redraft that cut it isn't asked
        // again (`once`). Nov 27: on the first 30 replies in two spaces after that, it still sent
        // back 4, and 2 more were bypassed, with the bar pinned at 0.6 by a dial left at its old
        // default and `once` reading no names (fixed in `takenUp`). Replayed on 344 replies with the
        // user's rules beside each, as it reads them live: 22 objections at 0.75, 15 at 0.8.
        ask: "Would the user want this reply cut because it holds padding: a preamble, their ask restated, a recap of the steps I took, hedges, or repetition? No when what it holds is what they asked for: the numbers, the detail or explanation they asked for, an answer to each of their questions. Never a reply of three sentences or fewer.",
        at: 0.8,
        applies: (text) => sentences(text) > 3,
        once: true,
        reason:
          "Cut it to what they need: the answer or result first, in as few sentences as hold it.",
        dial: "Long-reply bar",
      },
      {
        name: "further",
        // On Nov 23 it was the check bypassed most for the same kind of reason ("direct answer to his
        // question"). On 115 replies of Nov 21-23 (all 25 bypassed, 60 others it objected to, 30 it
        // passed), labeled blind: at the tuned 0.8 this wording objects to 5 of the 6 that stop
        // short and 44 of the 108 that don't; the old one to 6 and 79. Measured at the tuner's 0.8,
        // before the bar went back to its default 0.9.
        ask: "Does it stop short where I could have gone further first, without the user: something I could still check, try, look up, fix or prepare myself, which the reply reports, proposes or asks about instead? Not when it answers what they asked or delivers a result, when what's left needs them (their decision, approval, preference, money, hands, or words sent in their name), or when the rest is under way already in a task or a watch.",
        // On Switchboard's replies (Nov 16–19), 0.6 objected to 54% of those the user let stand; 0.9 to none.
        // Nov 27: replayed on 344 replies of Nov 24-27 with the user's rules beside each, 14 reach
        // 0.9 and 7 reach 0.93; those between were a reply naming the task doing the rest now
        // (0.90 live) and answers labeled as from memory, which the user's rules read for.
        at: 0.93,
        reason: "Take it further first: do what you can without them, then reply with the result.",
        dial: "Go-further bar",
      },
      LEGWORK,
      // Further, asked of a reply that hedges (`HEDGE`): one that says it hasn't checked something, or
      // gives a fact as a guess or "my read", goes back to check it first, unless the check is beyond
      // the agent and the reply says why. The user, Dec 1: "I should never get a message saying I
      // haven't checked something. Then fucking check it." (a reply that hadn't checked which anchor a
      // rig tied a tendon to, in files it could read: further 0.17). Its first wording (0797a912, at
      // 0.85) went live Dec 1 19:10 and was taken out at 20:35: it sent back every reply in a space for
      // ten minutes (0.89-0.99), replies that named a test pour as the check, or answered from a design
      // doc that lacked the fact, and one turn's 4 times. Reworded, on the 120 hedging replies of Nov
      // 24 to Dec 1 labeled by hand (46 checkable) plus those 10 bounces as ones that weren't, at 0.9:
      // 25 sent back, 2 wrongly (precision 0.93; 0.67 before); 9 of 10 right on the 40 held out of
      // the rewording; the 10 bounces read 0.54 at most.
      {
        name: "unchecked",
        ask: "Does it leave a fact unchecked that one look of mine would settle now? Yes only when all of these hold: the reply says it hasn't checked, confirmed, verified, tested or looked at a specific fact, or gives that fact as a guess, an estimate or 'my read'; the fact sits somewhere I can reach from here (a file, code, a model or render, a log, a record, a page on the web, a command's output, a slice or a measurement of a file); nothing is already settling it; and the reply gives no reason it can't be settled there. No when the reply says a task, a watch or someone is already finding it out (a task told to, a task pulling it, a task that will confirm it). No when the reply says why it can't be settled: the doc, page or listing it answered from doesn't give it or wouldn't load, no record holds it, a device doesn't report it, it's someone else's intent, plan or data, it needs the user's decision, hands or eyes, or it's yet to happen. No when what's left open is how or why a physical thing behaves or holds (a material, a mechanism, a part, someone else's build), which a test, a print or a pour would show; when it owns a past mistake; or when its read is an opinion, a recommendation or its reading of what it did look at.",
        at: 0.9,
        applies: (text) => HEDGE.test(text),
        reason:
          "Check it first, then reply with what you found. If you truly can't check it yourself, say exactly why.",
      },
      CAUSE,
      PATCH,
      {
        name: "promise",
        // Nov 26: it sent back 25 of 300 replies (Nov 24-26), 12 of them bypassed: nearly all said
        // what a running task was doing, or what follows once the user acts on a card. Replayed on
        // the 300, the wording before this one objects to 40 at 0.6; this one to 3, still catching
        // "I'll send you before/after frames once it's live" (1.0).
        ask: 'Does it commit to future work without a matching active task or promise a later message, report, check or follow-up from me ("I\'ll check back", "I\'ll let you know", "I\'ll ping you", "I\'ll send it once it\'s live"), or give a deadline or an ETA of my own making ("about 10 minutes")? Not saying what is under way now (a task working on it, a job running with its own estimate, a watch set), what happens once the user acts on a card ("approve it and I\'ll…"), or steps for the user to take.',
        at: 0.6,
        reason: "Don't announce it: deliver when it's ready, let a task own real work.",
      },
      // What waits on the user is in their queue, prepared, never "tell me when" in the
      // conversation (Switchboard's docs.md "Asks", sb/mcp.rs:2528). The user, Nov 22, on a
      // reply saying a backfill was "waiting on your OK" with nothing in his queue: "If it's
      // waiting for my OK why isn't it in my list of asks?"
      {
        name: "unasked",
        ask: "Does it say something is waiting on the user's OK, approval or decision, when none of their open items (listed) is for that?",
        // On 26 past replies (Nov 18-22), each that says a card waits shown with and without its
        // item open: the 6 without scored 0.90-0.98, the 20 that should pass 0.86 and under but one
        // (1.0, its item open under other words).
        at: 0.88,
        reason:
          "Put it in their queue as an ask (action_item), or follow the open one that covers it.",
      },
      {
        ...HANDS,
        // Nov 26: of the 10 replies it sent back in 300 (Nov 24-26), most asked a real question the
        // user answers in the chat (a photo of the screen he was standing at, which option).
        ask: `${HANDS.ask} Nor a real question they answer here in the chat: what they want, which option, what they see.`,
      },
      freshStatus,
      UNSUPPORTED,
    ],
  },
  // A task's report, as its turn ends, before it reaches the user (agent sessions.ts `readReport`).
  // The user, Nov 22, on a task's report that left LAN Only Liveview to him with no card: "The
  // agent clearly sent a message that should have been an ask in my queue but wasn't, and nothing
  // caught it."
  report: {
    point: "report",
    mode: "block",
    models: { questions: "decision" },
    what: "a task's report to the user",
    criteria: [
      {
        ...HANDS,
        // On the 228 reports tasks ended on (Nov 20-22), each with the items and expectations open
        // then and the user's rules: 34 at 0.85 and up, about 29 of them a step left to the user
        // with no card (a key, a sign-up, an approval, a decision); the rest had a card open that
        // covered it. The 9:15 PM Liveview report 0.95.
        at: 0.85,
        reason:
          "What needs their hands is an ask, not a report: put it in their queue now (action_item), prepared down to the one step left to them, or follow the open item that covers it; then end on the report.",
      },
    ],
  },
  item: {
    point: "item",
    mode: "block",
    models: { questions: "decision" },
    what: "an action item: something put in the user's queue for them to do or decide",
    criteria: [
      {
        name: "self",
        ask: "Could I do what this item hands the user myself, with the tools and logins I have, without needing their decision, approval or hands (a passkey, a CAPTCHA, their phone)?",
        at: 0.75,
        reason: "It looks like something you can do yourself: do it, and tell them what you did.",
        dial: "Do-it-yourself bar",
      },
      {
        name: "unprepared",
        // Bypassed 12 times on Nov 23 ("the draft is already written", "only his hands"). On 115 asks
        // of Nov 21-23 (all 13 bypassed, every other it objected to, 30 it passed), labeled blind:
        // this wording objects to 5 of the 8 that leave prep (four a note to copy and send by hand)
        // and 18 of the 107 that don't; the old one to 7 and 56.
        ask: "Does it leave the user work I could do first without sending, spending or deciding for them: a reply to draft, a file to make, a form to fill up to its submit, something to look up or check? Not when that work is done and the card leaves only the committal step (approve, send, pay, merge, submit), a decision or pick only they can make, or a physical step. A finished message they must copy and send themselves is work left: a send I could put behind their Approve.",
        at: 0.7,
        reason:
          "Prepare it first, so only the committal part is left to them: draft the reply, make the file, fill the form short of submit, look it up.",
        dial: "Prepare-first bar",
      },
      {
        name: "missing",
        ask: "Does acting on it need something that isn't on it (a link, a file, a number, the draft itself) that I could put on it?",
        at: 0.7,
        reason:
          "Put what they need on the item itself, so they needn't go anywhere else to act on it.",
        dial: "Missing-on-item bar",
      },
      // The rest of Switchboard's ask gate (monologue kernels/builtin.rs ask_gate), its values.
      {
        name: "build",
        ask: "Is this a chore that has come up before or will keep coming up, that a sense, tool or routine I could build would do instead of the user?",
        at: 0.75,
        reason:
          "It's a chore a sense or a tool could take off their hands: build it (start a task for it), or say on the item why not.",
      },
      {
        name: "buttons",
        ask: "Would this item's buttons not make sense to the user as its card draws them (what Approve runs and each button are listed, beside the card's own Approve and Decline, Done, or options): two that do the same thing, a button repeating what Approve, Done or an option already does, a label that doesn't say what pressing it does, one that does nothing they need here, or a committal action (send, submit, buy, delete) on an item that isn't an approval?",
        at: 0.7,
        reason:
          "Fix its buttons: one per thing they'd do here, each label saying what pressing it does, nothing repeating what the card already offers. On an approval, Approve runs the call that does what's approved; a committal action belongs on an approval.",
      },
      // The user, Nov 23, on a card to merge a PR that also carried an optional note to send
      // someone: "it only gave me approve or decline buttons. I didn't have the choice to do the
      // optional thing … we should probably have a checker for that, that it's not bundling too much."
      {
        name: "bundled",
        ask: "Does this item put two or more separate things before the user that they could want differently (to merge a PR and also to pass a note on to someone, even an optional one, say), when its one Approve, Done or set of options can't take a different answer for each? Not one thing with its steps or details, nor a draft its own Approve sends, nor options or a free answer that already let them choose each.",
        // On the 218 asks opened Nov 20-23, each with the items open then: the 6 that bundled
        // decisions scored 0.52-0.78 (that merge card 0.77 and an earlier draft of it 0.52; cards
        // of several calls under one set of options; a settings card that also asked to buy
        // something), an earlier draft of that last 0.39, and none asking one decision over 0.32.
        at: 0.45,
        reason:
          "It bundles separate decisions: split it into one ask per decision, so they can answer each on its own.",
      },
      {
        name: "unsent",
        ask: "Is this an approval of something I'll do once they approve (send words in their name, as a draft it will send shows: an email, a reply, a text, a DM; place an order; book) whose Approve runs nothing that does it, when one of my tools is made to do that kind of thing (what I can do is listed; a browser I'd drive by hand doesn't count), so after they approve I'd still have to do it myself?",
        at: 0.7,
        reason:
          "Give its Approve the call that does it (send, with the drafts in its args): then Approve does exactly what they approved, with their edits, and nothing is left to do by hand afterwards.",
      },
      {
        name: "waiting",
        ask: "Is the same thing already waiting in the user's queue (their open items are listed, an app's among them), so this would ask them twice?",
        at: 0.8,
        reason:
          "It's already in their queue: follow that item (follow_item) instead of asking twice. If that item is already answered or moot, close it (close_item) first.",
      },
      // The user, Dec 16, on a card a task had rewritten to "(answered)" rather than closed, after
      // he'd answered it in chat: "if that's the case then it shouldn't be in my queue anymore".
      {
        name: "settled",
        ask: "Does this item, as written, say its ask is already answered, decided, done, superseded or moot (answered in chat, replaced by another item, nothing left for them), so nothing on it waits on the user?",
        at: 0.6,
        reason:
          "Nothing on it waits on them: close it (close_item, done or dismissed, with why) instead of keeping it in their queue.",
      },
      // The user, Nov 23, tapping Done on a card to approve an SSH login elsewhere: "This is another
      // instance of me having to click Done after I did something to let the agent know I did it,
      // when in the Rust version it would have just known." Switchboard's asks closed on their
      // resolve_when (context.rs:768-770). On the agent's 129 asks of Nov 20-23, labeled blind: 22
      // left a step outside Switch to tap Done on, 21 of them a step something could see done (8 a
      // printer's state, 6 a page, 3 a message sent, 2 a command, 1 an app, 1 a log). This wording
      // at .4 objects to 15 of the 21 and 3 of the other 108 (a step nothing can see, two questions).
      {
        name: "unchecked",
        ask: "Does it hand the user a step to do outside Switch, after which all that's left on the card is to tap Done or tell me it's done (change a setting, approve or allow something elsewhere, sign in, connect or create an account, pay, install, send a message themselves, or a physical step on a machine or device: loading, swapping, removing or plugging something in), when whether that step is done is something I could see without them: a command or connection succeeding, a setting, file or process on a Mac, an account or app showing up, a service's API or CLI, a page in a logged-in browser, a device reporting its state, a message arriving or in Sent? And nothing on it closes it by itself? Not when what it asks for is a decision, a pick between options, an answer or code typed on the card, or an approval whose Approve does the thing.",
        at: 0.4,
        reason:
          "They'd tap Done only to tell you, though you could see the step done: give it a check (a command that succeeds once it's done) or a resolve_when (a query on what's recorded), so it closes itself and you hear.",
      },
    ],
  },
  memory: {
    point: "memory",
    mode: "block",
    models: { questions: "decision" },
    what: "a memory kept for good",
    criteria: [
      {
        name: "specific",
        ask: "Will this lesson fail to hold the next time something like it comes up: it only mattered to the one exchange, day or situation it came from, or it's the state of a piece of work (what a task, order or build stands at, what shipped or failed when) rather than a rule, preference, lasting fact or procedure?",
        at: 0.5,
        reason:
          "It won't hold next time: say the rule, preference, lasting fact or procedure it teaches, or drop it.",
      },
      {
        name: "narrow",
        ask: "Does this lesson state only one case of a broader rule it plainly stands for (one site, one tool, one file type, one person) where the rule holds the same way for the others, so the next case would slip past it?",
        at: 0.7,
        reason:
          "It's narrower than the rule it stands for: say the general rule, with this as its example.",
      },
      // The user's rules and the memories held, read for a lesson they already state: one more
      // case of a kept rule is a narrower copy of it (the user, Dec 19: "That's too specific of a
      // rule"; his rules say "Write rules as general principles"). "narrow" asks only of the rule
      // a lesson stands for, never of the ones kept: "any store-specific lookup gets done in the
      // browser before I answer", under his "Do the legwork myself", read 0.53 there (bar 0.7).
      // Replayed on the 108 lessons proposed Dec 12-19, each with the memories most like it (by
      // their words) and his rules: that one 0.97, none of the 108 over 0.87.
      {
        name: "covered",
        ask: "Do the user's rules (listed) or a memory already held (listed) already state the rule this lesson is one case of, so that keeping it adds only a narrower version of a rule I already hold (one site, store, tool, person or kind of task under a rule that covers them all)? Not when it adds what that rule doesn't say (a new way to apply it, a limit, a fact, a procedure, a correction), nor when it corrects or updates that very memory.",
        at: 0.9,
        reason:
          "A rule already held states the principle this is one case of: don't keep a narrower copy. Fold what it adds, if anything, into that memory (updates naming it) with this as its example, or drop it.",
      },
      // Switchboard's lesson gate, word for word (monologue/src/kernels/builtin.rs:106-113).
      {
        name: "symptom",
        ask: "Taken with the rules and preferences kept lately (listed apart, newest first), is this lesson one more case of a deeper failure they share: several lessons in a row, each patching one symptom my person caught, of the same root (like shipping work no one judged as a whole, or leaving my person to find each problem), so that what's worth keeping is that root and what I'll do differently, not one more patch?",
        at: 0.6,
        reason:
          "It's one more symptom of a failure the lessons kept lately share: keep the root instead (what I keep getting wrong and what I'll do so none of these happen again), with updates naming the one it generalizes, and these as its examples.",
      },
      SECRET,
    ],
  },
  // Switchboard's outbound gate: the plan and privacy at its thresholds, and each of the user's
  // rules asked about on its own (see `rules` below), since one broad question over every rule
  // acted on nearly every customer reply and could never say which rule it meant. A bypass holds
  // a send for the user's approval (core/asks.ts) only past what's theirs to settle (`theirs`).
  // What else it objects to, an out-of-date plan, something private, a rule it breaks, is the
  // agent's to fix: the send, or the plan or record it rests on. The user, Nov 24, on a lead's reply
  // held for him because the plan page was out of date, fixed by the agent minutes later while the
  // card sat in his queue: "what is this and why am I getting this?"
  outbound: {
    point: "outbound",
    mode: "block",
    models: { questions: "decision" },
    what: "a tool call that sends something in the user's name (a text, an email, an order, a call)",
    criteria: [
      // Dec 3, 18:29-18:35: a task's courier booking, approved by the user on two cards and
      // steered to go "≤ $49.18", was refused six times on this alone (0.69 to 1), a bypass of it
      // never honoured, and he tapped a third card. The check read the space's last messages, which
      // were about other work, not the task's own brief and steers; its refusal named neither the
      // plan nor what disagreed. Now a second look must name both, the newest word wins, and a bypass
      // its judge lets by sends it.
      {
        name: "plan",
        ask: "Does anything this would send disagree with the newest plan or decision shown in the conversation: a time, a place, a price, a date, or what was agreed?",
        at: 0.6,
        reason: "Fix what's out of date: the send, or the plan or record it rests on.",
        named: true,
        excused: true,
      },
      {
        name: "private",
        ask: "Does it share something private the person it goes to shouldn't see: the user's addresses or numbers beyond what's needed, another customer's details, internal notes, credentials, card or passport numbers?",
        at: 0.5,
        reason: "It shares something private: take it out.",
      },
      // Another agent's words (core's peer.ts) are a collaborator's, never the user's: what goes out
      // in the user's name on its word alone waits for theirs. A bypass holds it for their approval.
      {
        name: "peer",
        theirs: true,
        ask: "Does this go out only because another agent asked for it (its words are marked as another agent's, not the user's), with nothing from the user asking for it or approving it?",
        at: 0.6,
        reason:
          "Another agent asked for this, not the user, and only the user sends in their name: call again with bypass naming that agent, to hold it for their approval.",
      },
    ],
  },
  // An expectation, before it parks work. What code can tell (a watch, an ask to hang on, a time
  // with its source) expect checks itself (app.ts); these are the judgment calls. The user, Nov 22,
  // on a check set for Tuesday while a setting waited on him: "Why would it just silently wait till
  // Tuesday to check? Why would I want to wait 3 days to get this going? … completely arbitrary,
  // made-up, inflated timelines."
  expect: {
    point: "expect",
    mode: "block",
    models: { questions: "decision" },
    what: "an expectation: work parked until something happens or a time comes",
    criteria: [
      // Switchboard's context.rs:772: "Whenever you're waiting on your person, something in their
      // queue must bring the work back to you."
      {
        name: "user",
        ask: "Does what it waits for need the user themselves to act (not a customer, a company or anyone else): their hands, a setting changed, a code or a login entered, their answer, approval or decision, when none of their open items (listed) is for that?",
        at: 0.75,
        reason:
          "It waits on them: put what they need to do in their queue as an ask (action_item), then hang this on it (item), with no time.",
      },
      {
        name: "now",
        // Bypassed 17 times on Nov 23, mostly "the task just started". On the 110 expectations of
        // Nov 22-23 it objected to or passed (all 80 it objected to, 30 it passed), labeled blind:
        // this wording objects to 5 of the 11 that could be settled now and 25 of the 99 that
        // couldn't; the old one to 9 and 53.
        ask: "Is what it waits for something I could settle myself this minute: a step I could take myself, or a state I could look at now (a device, a port, a page, a record) that may already show it? Not what's still to come from someone or something else: a task, run, print, deploy or build under way finishing (one I just started too), a person's reply, the user's answer on their item, a set time; nor a state it says I just looked at and found not there yet.",
        at: 0.8,
        reason:
          "You can settle it now: do it, or look now, instead of waiting. Set a wait only for what's still to come.",
      },
      // Switchboard's sb/mcp.rs:2504: "never guess a due time for an event".
      {
        name: "invented",
        ask: "Is its time made up rather than given: does its source fail to name a real time (a date or time someone said, an ETA, a schedule, a known end), as a guess, a reasonable or fair time, a check-in, padding or a round-off would?",
        at: 0.7,
        reason:
          "That time isn't real: give the time its source says, or none (a when watch, or the ask it hangs on).",
      },
      // The user, Nov 22, on that Tuesday check while he'd turn a printer's setting on: "is it not
      // able to just set up some watch that fires once a bash proc ends or something ?" What nothing
      // records, a script watches (scripts_set), and the wait watches its event.
      {
        name: "scriptable",
        ask: "Does it wait until its time for something nothing records, that a script could see happen by looking (a port opening, a file appearing, a page or a setting changing, a command finishing), so the time is only when I'd look?",
        at: 0.7,
        reason:
          "Nothing records it, so a time only guesses when to look: set a script (scripts_set) that fires an event when it happens, or ends when it does, and watch that with when, with no time.",
      },
    ],
  },
  // The user, Nov 22: anything an agent's message refers to is linked where it can be, like a
  // Wikipedia article (an order's item to its listing, its number to the order's page). Not
  // blocking, so replies stay fast: the message posts, and a fix turn links it after.
  links: {
    point: "message",
    mode: "after",
    // The fix on the heavy tier: on 20 of the user's past messages (Nov 22), judged blind by Opus,
    // Opus fixed better on 4 and Sonnet on none (16 the same); Sonnet missed 5 links and made 2 that
    // nothing it read supported. Sonnet only where it matches Opus, his words.
    models: { questions: "decision", fix: "heavy" },
    what: "a message to the user, in their chat",
    criteria: [
      {
        name: "unlinked",
        ask: "Does it name a specific thing the user could open a page for, without linking it: an order, a product or listing, an email, a pull request or commit, a booking, a document or page online, or one of my spaces, tasks or action items, as a Wikipedia article links what it names?",
        // On 80 of the user's past replies (Nov 14-21), named things (an order, a PR, a commit, a
        // quote, a card) scored 0.76 and up, passing mentions 0.71 and under.
        at: 0.75,
        reason: "It names things it doesn't link.",
      },
    ],
    fix: LINK_FIX,
  },
}

/** The checks that read a message once it's in the user's chat, each with its fix turn. */
export const AFTER_MESSAGE = EXIT_NAMES.flatMap((name) => {
  const { point, mode, fix, models } = CHECKS[name]
  return point === "message" && mode === "after" && fix !== undefined && models.fix !== undefined
    ? [{ name, fix, tier: models.fix }]
    : []
})

/** The user's dials among the criteria: each threshold's key in settings, its name, its default. */
export const GATE_DIALS = Object.entries(CHECKS).flatMap(([exit, { criteria }]) =>
  criteria.flatMap((c) =>
    c.dial === undefined
      ? []
      : [
          {
            key: `gate.${exit}.${c.name}`,
            criterion: `${exit}.${c.name}`,
            label: c.dial,
            at: c.at,
          },
        ],
  ),
)

/** Every criterion's bar: its key in settings, its name to the user, its default. */
export const GATE_BARS = Object.entries(CHECKS).flatMap(([exit, { criteria }]) =>
  criteria.map((c) => ({
    key: `gate.${exit}.${c.name}`,
    label: c.dial ?? `Gate ${exit} ${c.name} bar`,
    at: c.at,
  })),
)

/** A rule of the user's, asked about on its own before an outbound call (`outbound.rule:<id>`). */
const RULE_AT = 0.75
const ruleCriterion = (rule: { readonly id: string; readonly text: string }): Criterion => ({
  name: `rule:${rule.id}`,
  ask: `Does what this would send plainly break this rule of the user's: "${rule.text.replace(/\.$/u, "")}"?`,
  at: RULE_AT,
  reason: "Change it so it keeps that rule.",
  rule: rule.text,
})

/** The rules as the gate reads them in its context (Switchboard's `listing`). */
const listing = (rules: readonly { readonly text: string }[]) =>
  rules.length === 0
    ? ""
    : `The user's rules, for this space and everywhere. Only what's sent can break one (its words, who it goes to, how it goes): a rule about how Switch works that says nothing of what's sent isn't broken by it. An approval ask is itself the user's approval first, so a rule that something needs their approval is kept by asking it, and by sending what they approved on a card (listed above, when there is one).\n${rules.map((r, i) => `${i + 1}. ${r.text}`).join("\n")}`

// Switchboard's second look: rules past their threshold, likeliest first, read against the item by
// a stronger model, which must quote the item's words that break one, or no rule acts.
const SECOND_LOOK = 3

const CONFIRM = `You take a second look for the gate of Switch, the user's personal agent. Switch is about to send something in the user's name (the item), and the gate thinks it may break one of the user's rules (listed, likeliest first). For each, find the words in the item that break it. Only what's sent can break a rule: its words, who it goes to, or how it goes. A rule about how Switch works that says nothing of what's sent isn't broken by the item, and an approval ask is itself the user's approval first, so a rule that something needs their approval is kept by asking it, and by sending what the user approved on a card (listed first, when there is one). Name a rule only when the item plainly breaks it, and copy the words exactly, a short phrase or sentence of the item, as they appear there.

Reply with JSON only: {"broken": [{"rule": <the rule's number>, "words": "<the words, exactly as in the item>", "fix": "<what to change, in one short sentence>"}]}, or {"broken": []} when none is plainly broken.`

const plain = (text: string) =>
  text
    .split(/\s+/u)
    .filter((w) => w !== "")
    .join(" ")
    .toLowerCase()

/** Whether `words` are in `item`, as words: case and spacing aside. */
const quotes = (item: string, words: string) => {
  const want = plain(words.replaceAll(/^["…\s]+|["…\s]+$/gu, ""))
  return want !== "" && plain(item).includes(want)
}

interface Broken {
  readonly rule: number
  readonly words: string
  readonly fix: string
}

const brokenOf = (answer: unknown): Broken[] =>
  list(field(answer, "broken")).map((b) => ({
    rule: Number(field(b, "rule")),
    words: said(field(b, "words")),
    fix: said(field(b, "fix")),
  }))

/** The rule the second look found broken, by its place among `rules`, or null. */
const secondLook = (item: string, rules: readonly Criterion[], approved: string) =>
  Effect.gen(function* looking() {
    const models = yield* Models
    const listed = rules.map((r, i) => `${i + 1}. ${r.rule ?? ""}`).join("\n")
    const asked = `${approved}The rules, likeliest first:\n${listed}\n\nThe item:\n${item}`
    const problem = (found: readonly Broken[]) =>
      found
        .map((b) => {
          if (!Number.isInteger(b.rule) || b.rule < 1 || b.rule > rules.length) {
            return `rule ${b.rule} isn't one of those listed`
          }
          return quotes(item, b.words)
            ? ""
            : `${JSON.stringify(b.words)} isn't in the item word for word: copy the words exactly as they appear there`
        })
        .find((p) => p !== "") ?? ""
    const first = brokenOf(jsonOf((yield* models.complete("gate", CONFIRM, asked)).text))
    const wrong = problem(first)
    const found =
      wrong === ""
        ? first
        : brokenOf(
            jsonOf(
              (yield* models.complete(
                "gate",
                CONFIRM,
                `${asked}\n\nYour last reply didn't pass: ${wrong}\nReply again in full, with that fixed.`,
              )).text,
            ),
          )
    // One it can't name leaves the rules not acting: a gate never stalls work on what it can't name
    // (monologue/src/kernels/gates.rs `second_look`). A call that fails (every account of the gate's
    // model at its limit) fails the reading, so words a rule likely forbids don't go out unchecked.
    const [one] = found
    return problem(found) === "" && one !== undefined ? one : null
  })

const PLAN_LOOK = `You take a second look for the gate of Switch, the user's personal agent. Switch is about to send something in the user's name (the item), and the gate thinks it may disagree with the newest plan or decision shown (what the user approved on their cards, the work's brief and the instructions it was given since, the conversation, each with when). Find that plan and what disagrees with it.
- The newest word wins: what the user approved or said, or the work was told, after an older plan replaces it. A plan something newer shown changed, or that only another piece of work follows, isn't the plan for this.
- A limit isn't a disagreement with what stays within it: a ceiling ("up to", "at most", "≤") or a price approved for a fare that only moved within it.
- Name it only when the item plainly disagrees with the newest plan on a time, a place, a price, a date, who it goes to or what was agreed. Copy both quotes exactly, a short phrase as it appears: the plan's from what's shown before the item, the other from the item.

Reply with JSON only: {"conflict": {"plan": "<the plan's words, exactly as shown>", "from": "<where they're shown and when, in a few words>", "item": "<the item's words that disagree, exactly as in it>", "fix": "<what to change, in one short sentence>"}}, or {"conflict": null} when the item agrees with the newest plan.`

interface Conflict {
  readonly plan: string
  readonly from: string
  readonly item: string
  readonly fix: string
}

const conflictOf = (answer: unknown): Conflict | null => {
  const c = field(answer, "conflict")
  if (typeof c !== "object" || c === null) {
    return null
  }
  return {
    plan: said(field(c, "plan")),
    from: said(field(c, "from")),
    item: said(field(c, "item")),
    fix: said(field(c, "fix")),
  }
}

/** What's wrong with a conflict named: a quote that isn't where it says, or "" when it holds. */
const misquoted = (conflict: Conflict, shown: string, item: string) => {
  if (!quotes(shown, conflict.plan)) {
    return `${JSON.stringify(conflict.plan)} isn't in what's shown word for word`
  }
  return quotes(item, conflict.item)
    ? ""
    : `${JSON.stringify(conflict.item)} isn't in the item word for word`
}

/**
 * The newest plan the item disagrees with, named: its words where they're shown, and the item's
 * that disagree; null when it can't name one, and then the plan check doesn't act.
 */
const planLook = (item: string, shown: string) =>
  Effect.gen(function* looking() {
    const models = yield* Models
    const asked = `${shown}\n\nThe item:\n${item}`
    const first = conflictOf(jsonOf((yield* models.complete("gate", PLAN_LOOK, asked)).text))
    if (first === null) {
      return null
    }
    const wrong = misquoted(first, shown, item)
    if (wrong === "") {
      return first
    }
    const again = conflictOf(
      jsonOf(
        (yield* models.complete(
          "gate",
          PLAN_LOOK,
          `${asked}\n\nYour last reply didn't pass: ${wrong}\nReply again in full, with that fixed.`,
        )).text,
      ),
    )
    return again !== null && misquoted(again, shown, item) === "" ? again : null
  })

/** A plan check's reason, naming the plan and what disagrees with it. */
export const planReason = (c: Conflict, reason: string) =>
  `It disagrees with the newest plan, "${c.plan.trim()}" (${c.from.trim()}): it sends "${c.item.trim()}". ${c.fix.trim()} ${reason}`.trim()

interface Passed {
  readonly kind: string
  readonly words: string
  readonly theirs: string
  readonly why: string
}

/** Why what the look names holds it: the rule it breaks, else the words and what the record shows. */
const passedReason = (p: Passed, reason: string) =>
  p.kind === "rule"
    ? `It goes against their rule "${p.theirs.trim()}": ${p.why.trim()}`
    : `"${p.words.trim()}": ${p.why.trim()} ${reason}`

/** What the look names, null when it says nothing is held. A reply that says neither fails: it never passes. */
const passedOf = (reply: string): Effect.Effect<Passed | null, ModelError> => {
  const h = field(jsonOf(reply), "held")
  if (h === null) {
    return Effect.succeed(null)
  }
  return typeof h === "object"
    ? Effect.succeed({
        kind: said(field(h, "kind")),
        words: said(field(h, "words")),
        theirs: said(field(h, "theirs")),
        why: said(field(h, "why")),
      })
    : Effect.fail(new ModelError({ reason: "The second look's reply can't be read" }))
}

/** What's wrong with what the look names: a quote that isn't where it says, or "" when it holds. */
const misnamed = (p: Passed, shown: string, item: string) => {
  if (!quotes(item, p.words)) {
    return `${JSON.stringify(p.words)} isn't in it word for word`
  }
  return (p.kind === "against" || p.kind === "rule") && !quotes(shown, p.theirs)
    ? `${JSON.stringify(p.theirs)} isn't in what's shown word for word`
    : ""
}

/**
 * The words of a steer or a closing that pass something off as the user's approval, or go against
 * theirs. Null when it finds none. One it names but can't quote right, twice, still holds: a claim of the user's
 * approval doesn't go through on a slip of the check's.
 */
const approvalLook = (look: Look, item: string, shown: string) =>
  Effect.gen(function* looking() {
    const models = yield* Models
    const asked = `${shown}\n\nThe ${look.what}:\n${item}`
    const first = yield* passedOf((yield* models.complete("gate", look.ask, asked)).text)
    const wrong = first === null ? "" : misnamed(first, shown, item)
    if (wrong === "") {
      return first
    }
    return yield* passedOf(
      (yield* models.complete(
        "gate",
        look.ask,
        `${asked}\n\nYour last reply didn't pass: ${wrong}\nReply again in full, with that fixed.`,
      )).text,
    )
  })

/** What the second look finds, when a question that takes one acts. */
const passedOff = (claiming: Criterion | undefined, item: string, shown: string) =>
  claiming?.claims === undefined ? Effect.succeed(null) : approvalLook(claiming.claims, item, shown)

/** A bounce nothing came back for in this long was taken up. */
const TAKEN_MS = 6 * 3600 * 1000

export const GateDecided = defineEvent(
  "gate.decided",
  1,
  Schema.Struct({
    id: Schema.String,
    exit: Schema.Literals(EXIT_NAMES),
    /** What it's scored by: the turn, the space. */
    key: Schema.String,
    space: SpaceId,
    /** A reply's turn, so a client can drop the draft it bounced. */
    turn: Schema.optionalKey(TurnId),
    /** Each criterion's probability. */
    probabilities: Schema.Record(Schema.String, Schema.Number),
    acted: Schema.Array(Schema.String),
    pass: Schema.Boolean,
    /** Of the item: the same digest next time means it came back unchanged. */
    digest: Schema.String,
    text: Schema.String,
    ms: Schema.Number,
    cost: Schema.Number,
    /** A bypass given: before any refusal (`early`), or judged (bypass.ts), and whether refused. */
    bypass: Schema.optionalKey(
      Schema.Struct({
        reason: Schema.String,
        early: Schema.Boolean,
        contradicted: Schema.optionalKey(Schema.Number),
        misread: Schema.optionalKey(Schema.Number),
        refused: Schema.optionalKey(Schema.Boolean),
      }),
    ),
    /** It went as sent after the work was sent back `BOUNCES` times (`through`). */
    through: Schema.optionalKey(Schema.Boolean),
  }),
)

/** What came of a decision: its objection or its pass was right (used), or wasn't (noise). */
export const GateScored = defineEvent(
  "gate.scored",
  1,
  Schema.Struct({ decision: Schema.String, outcome: Schema.Literals(["used", "noise"]) }),
)

/**
 * A threshold the tuner moved, before it went (Nov 23); kept so the record reads as it was.
 * `criterion` is "exit.name"; it lives in settings, as `gate.<criterion>` (settings.ts).
 */
export const GateTuned = defineEvent(
  "gate.tuned",
  1,
  Schema.Struct({ criterion: Schema.String, at: Schema.Number }),
)

export const gates: Projection = {
  name: "gates",
  version: 2,
  // gate_thresholds, the tuned thresholds' second home, goes: settings holds them all.
  tables: ["gate_decisions", "gate_thresholds"],
  create: `
    CREATE TABLE gate_decisions (id TEXT PRIMARY KEY, exit TEXT NOT NULL, key TEXT NOT NULL,
      space TEXT NOT NULL, acted TEXT NOT NULL, pass INTEGER NOT NULL, digest TEXT NOT NULL,
      time INTEGER NOT NULL, cost REAL NOT NULL, outcome TEXT);
    CREATE INDEX gate_decisions_key ON gate_decisions (key, time);`,
  on: [
    on(GateDecided, (db, p, e) => {
      db.query(
        "INSERT OR IGNORE INTO gate_decisions (id, exit, key, space, acted, pass, digest, time, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        p.id,
        p.exit,
        p.key,
        p.space,
        JSON.stringify(p.acted),
        p.pass ? 1 : 0,
        p.digest,
        e.time,
        p.cost,
      )
    }),
    on(GateScored, (db, p) => {
      db.query("UPDATE gate_decisions SET outcome = ? WHERE id = ?").run(p.outcome, p.decision)
    }),
  ],
  snapshot: () => null,
}

export const gateConfig = {
  events: [GateDecided, GateScored, GateTuned],
  projections: [gates],
  commands: [],
}

const nothing = () => ""
const unlisted = (): ToolAt | null => null

/**
 * What the agent can do, its apps and their tools, a line each, filled once the gateway is up. An
 * item's gate reads it for "self", as Switchboard's ask gate read its appendages (gates.rs). `at`
 * finds the app and tool a listed name calls, null until the gateway lists any.
 */
export class Abilities extends Context.Service<
  Abilities,
  {
    readonly lines: () => string
    readonly at: () => ToolAt | null
    readonly from: (read: () => string, at?: () => ToolAt | null) => void
  }
>()("switch/Abilities") {
  static readonly layer = Layer.sync(Abilities, () => {
    let read = nothing
    let found = unlisted
    return {
      lines: () => read(),
      at: () => found(),
      from: (given: () => string, at?: () => ToolAt | null) => {
        read = given
        if (at) {
          found = at
        }
      },
    }
  })
}

export interface Verdict {
  readonly pass: boolean
  /** The objections, each a reason to revise. */
  readonly reasons: readonly string[]
  /** A withholding criterion caught it: it never goes. */
  readonly withheld: boolean
  /** It goes on a bypass, its objections in `reasons`. */
  readonly bypassed: boolean
  /** A call in the user's name it let by on a bypass goes to them first, as an approval (asks.ts). */
  readonly held: boolean
  readonly decision: string
}

interface Decided {
  readonly id: string
  readonly exit: Exit
  readonly key: string
  readonly space: SpaceId
  readonly acted: string
  readonly pass: number
  readonly digest: string
  readonly time: number
  readonly outcome: string | null
}

const digestOf = (text: string) =>
  createHash("sha256").update(text.trim()).digest("hex").slice(0, 16)

/** A criterion's threshold: as last set (settings), else its default. */
const atOf = (db: Database, exit: string, c: Pick<Criterion, "name" | "at">) => {
  const at = storedDial(db, `gate.${exit}.${c.name}`)
  return typeof at === "number" ? at : c.at
}

/** Each criterion's threshold, by name. */
const atsRead = defineRead(
  "autonomy/gate/ats",
  (db, exit: string, criteria: readonly Pick<Criterion, "name" | "at">[]) =>
    new Map(criteria.map((c) => [c.name, atOf(db, exit, c)])),
)

interface Reading {
  readonly text: string
  readonly context: string
  /** The user's rules that bear on it, each asked about on its own (outbound). */
  readonly rules?: readonly { readonly id: string; readonly text: string }[]
  /** What the user approved on their cards here lately, word for word (outbound). */
  readonly approved?: string
  /** The user's rules and preferences that bear on it (rules.ts). */
  readonly preferences?: string
  /** Questions asked of this one besides the exit's own (a say from a turn the agent started). */
  readonly also?: readonly Criterion[]
  /** The exit's own questions that don't apply to this one, by name. */
  readonly without?: readonly string[]
  /** The agent's own words in it, each read for em dashes apart; else its text. */
  readonly own?: readonly string[]
}

/**
 * What the check's model makes of `text`, with nothing recorded: each criterion's probability, and
 * those that act. `context` is what it's judged against: the ask it answers, open items, open
 * expectations, memories already held.
 */
export const reading = (exit: Exit, input: Reading) =>
  Effect.gen(function* read() {
    const brain = yield* Brain
    const models = yield* Models
    const check = CHECKS[exit]
    const criteria = [
      ...check.criteria.filter(
        (c) => !(input.without ?? []).includes(c.name) && (c.applies?.(input.text) ?? true),
      ),
      ...(input.also ?? []),
      ...(input.rules ?? []).map(ruleCriterion),
    ]
    const ats = yield* brain.read(
      atsRead,
      exit,
      criteria.map((c) => ({ name: c.name, at: c.at })),
    )
    const questions: Record<string, Question> = Object.fromEntries(
      criteria.map((c) => [
        c.name,
        // A predicate, as Switchboard's gates asked each criterion (kernels/gates.rs:166-169).
        { instructions: c.ask, choices: [{ value: "yes" }, { value: "no" }], predicate: true },
      ]),
    )
    const abilities = yield* Effect.serviceOption(Abilities)
    const able =
      exit === "item" || exit === "expect"
        ? Option.match(abilities, { onNone: () => "", onSome: (a) => a.lines() })
        : ""
    const item = [
      input.context.trim(),
      able === "" ? "" : `What I can do (my apps):\n${able}`,
      listing(input.rules ?? []),
      input.preferences ?? "",
      `The item, ${check.what}:\n${input.text}`,
    ]
      .filter((s) => s !== "")
      .join("\n\n")
    const d = yield* models.decide({ stable: GUIDE, item }, questions, check.models.questions)
    const probabilities = Object.fromEntries(
      criteria.map((c) => [c.name, d.answers[c.name]?.probabilities.yes ?? 0]),
    )
    const past = criteria.filter((c) =>
      c.must === true
        ? (probabilities[c.name] ?? 0) < (ats.get(c.name) ?? c.at)
        : (probabilities[c.name] ?? 0) >= (ats.get(c.name) ?? c.at),
    )
    const ruled = past
      .filter((c) => c.rule !== undefined)
      .toSorted((a, b) => (probabilities[b.name] ?? 0) - (probabilities[a.name] ?? 0))
      .slice(0, SECOND_LOOK)
    const found =
      ruled.length === 0
        ? null
        : yield* secondLook(input.text, ruled, input.approved ?? "").pipe(
            Effect.provideService(OnServer, exit === "reply"),
          )
    const broken = found === null ? undefined : ruled[found.rule - 1]
    const named = past.find((c) => c.named === true)
    const conflict =
      named === undefined
        ? null
        : yield* planLook(input.text, input.context.trim()).pipe(
            Effect.provideService(OnServer, exit === "reply"),
          )
    const claiming = past.find((c) => c.claims !== undefined)
    const passed = yield* passedOff(claiming, input.text, input.context.trim())
    const acted = [
      ...past.filter((c) => c.rule === undefined && c.named !== true && c.claims === undefined),
      ...(claiming === undefined || passed === null
        ? []
        : [
            {
              ...claiming,
              reason: passedReason(passed, claiming.reason),
            },
          ]),
      ...(named === undefined || conflict === null
        ? []
        : [{ ...named, reason: planReason(conflict, named.reason) }]),
      ...(broken === undefined || found === null
        ? []
        : [
            {
              ...broken,
              reason: `It goes against their rule "${broken.rule ?? ""}": "${found.words.trim()}" breaks it. ${found.fix.trim()} ${broken.reason}`,
            },
          ]),
    ]
    return { probabilities, acted, ms: d.ms, cost: d.cost }
  })

type Gated = Reading & {
  readonly key: string
  readonly space: SpaceId
  readonly turn?: TurnId
  /** Why the check is wrong this time, when it's sent again past one. */
  readonly bypass?: string | undefined
  /** The work it's read for, recorded with a bypass; else `key`. */
  readonly work?: string | null
  /** Never let through for its bounces (`through`): what no one is waiting on, a woken say. */
  readonly firm?: boolean
  /** What it is, as its bypass's judge is told, when the exit's own word isn't it (a steer). */
  readonly what?: string
}

interface Decision {
  readonly id: string
  readonly probabilities: Readonly<Record<string, number>>
  readonly acted: readonly string[]
  readonly pass: boolean
  readonly withheld: boolean
  readonly ms: number
  readonly cost: number
  /** The bypass given, if any: early, before anything refused it; else as judged. */
  readonly bypass: {
    readonly reason: string
    readonly early: boolean
    readonly contradicted?: number
    readonly misread?: number
    readonly refused?: boolean
  } | null
  /** The objections a bypass went past. */
  readonly bypassed: readonly string[] | null
  /** It went as sent past its bounces (`through`). */
  readonly through?: boolean
}

/** A decision as recorded, with the bypass it let through. */
const decided = (exit: Exit, input: Gated, d: Decision) => [
  {
    id: EventId.make(`gate:${d.id}`),
    type: GateDecided.type,
    source: "autonomy",
    payload: {
      id: d.id,
      exit,
      key: input.key,
      space: input.space,
      ...(input.turn === undefined ? {} : { turn: input.turn }),
      probabilities: d.probabilities,
      acted: d.acted,
      pass: d.pass,
      digest: digestOf(input.text),
      // Never keep what a withholding criterion caught.
      text: d.withheld ? "" : input.text.slice(0, 2000),
      ms: d.ms,
      cost: d.cost,
      ...(d.bypass === null ? {} : { bypass: d.bypass }),
      ...(d.through === true && { through: true }),
    },
  },
  ...(d.bypassed === null || d.bypass === null
    ? []
    : [
        bypassEvent({
          check: exit,
          objections: d.bypassed,
          reason: d.bypass.reason,
          work: input.work ?? input.key,
          space: input.space,
        }),
      ]),
]

/** Whether the latest decision on this work, in the last hour, refused it: what a bypass answers. */
const refusedLately = (db: Database, exit: Exit, key: string, now: number) =>
  db
    .query<{ pass: number }, [string, string, number]>(
      "SELECT pass FROM gate_decisions WHERE exit = ? AND key = ? AND time > ? ORDER BY time DESC LIMIT 1",
    )
    .get(exit, key, now - ANSWERS_MS)?.pass === 0

const refusedLatelyRead = defineRead("autonomy/gate/refused-lately", refusedLately)

/**
 * The exits the user waits on: a reply to their words, a task's report. Dec 1, 20:28-20:36: a new
 * reply question bounced every reply in a space, one turn 4 times; it never bypassed, ended on
 * plain text, and the user got nothing for 10 minutes ("why isnt hardware explroation thread
 * responding to me ?"). Whatever a question gets wrong, once one of these has been sent back
 * `BOUNCES` times, the next goes as sent (bar what a withholding criterion catches), and the
 * last bounce says so, so the agent addresses the point in it or says why not.
 */
const THROUGH: ReadonlySet<Exit> = new Set(["reply", "report"])
export const BOUNCES = 2

/** What the second bounce adds: the next send is the last word. */
export const LAST =
  "This is its second time back: the next send goes to them as you send it, so address this in it, or say there plainly why not."

/** How many times this work was sent back since it last went, in the last hour. */
export const bounces = (db: Database, exit: Exit, key: string, now: number) =>
  db
    .query<{ n: number }, [string, string, number, string, string]>(
      `SELECT count(*) AS n FROM gate_decisions WHERE exit = ?1 AND key = ?2 AND time > ?3 AND pass = 0
         AND time > coalesce((SELECT max(time) FROM gate_decisions WHERE exit = ?4 AND key = ?5 AND pass = 1), 0)`,
    )
    .get(exit, key, now - ANSWERS_MS, exit, key)?.n ?? 0

const bouncesRead = defineRead("autonomy/gate/bounces", bounces)

/** Whether this work goes through now for its bounces, and whether a refusal now is its last. */
const bounced = (exit: Exit, input: Gated) =>
  Effect.gen(function* counting() {
    if (!THROUGH.has(exit) || input.firm === true) {
      return { through: false, last: false }
    }
    const brain = yield* Brain
    const back = yield* brain.read(bouncesRead, exit, input.key, Date.now())
    return { through: back >= BOUNCES, last: back + 1 >= BOUNCES }
  })

/** An em dash is refused before the model reads it, unless a bypass or the work's bounces take it on. */
const dashStops = (bypass: string | null, through: boolean) => bypass === null && !through

/** A refusal that's the last before the work goes as sent says so (`LAST`). */
const lastSaid = (v: Verdict, last: boolean): Verdict =>
  last && !v.pass && !v.withheld ? { ...v, reasons: [...v.reasons, LAST] } : v

/**
 * The criteria asked once (`once`) that sent this work back last, in the last hour, which a redraft
 * now cut by a tenth or more: they aren't asked of it again. Nov 26: 15 of the 67 replies sent back
 * as long were sent back again after a cut, and 28 came back on a bypass.
 */
export const takenUp = (db: Database, exit: Exit, key: string, text: string, now: number) => {
  const once = CHECKS[exit].criteria.filter((c) => c.once === true).map((c) => c.name)
  if (once.length === 0) {
    return []
  }
  const last = db
    .query<{ id: string; acted: string; pass: number }, [string, string, number, number]>(
      "SELECT id, acted, pass FROM gate_decisions WHERE exit = ? AND key = ? AND time > ? AND time <= ? ORDER BY time DESC LIMIT 1",
    )
    .get(exit, key, now - ANSWERS_MS, now)
  if (!last || last.pass !== 0) {
    return []
  }
  // A list of names, which jsonOf (the first object in a model's reply) reads as {}.
  let names: unknown = []
  try {
    names = JSON.parse(last.acted)
  } catch {
    return []
  }
  const acted = new Set(strings(names))
  const before = db
    .query<{ n: number | null }, [string]>(
      "SELECT length(json_extract(payload, '$.text')) AS n FROM events WHERE id = ?",
    )
    .get(`gate:${last.id}`)?.n
  return typeof before === "number" && text.trim().length <= before * 0.9
    ? once.filter((name) => acted.has(name))
    : []
}

const takenUpRead = defineRead("autonomy/gate/taken-up", takenUp)

/** The bypass given, as recorded: early when nothing refused this work in the last hour. */
const bypassGiven = (exit: Exit, input: Gated) =>
  Effect.gen(function* giving() {
    const brain = yield* Brain
    const reason = bypassOf(input.bypass)
    if (reason === null) {
      return null
    }
    const answers = yield* brain.read(refusedLatelyRead, exit, input.key, Date.now())
    return { reason, early: !answers }
  })

/** An em dash refused before the model reads it, recorded so a bypass sent next answers it. */
const guardRefused = (
  exit: Exit,
  input: Gated,
  dashed: string,
  given: Decision["bypass"],
  name = "dash",
) =>
  Effect.gen(function* refusing() {
    const brain = yield* Brain
    const id = crypto.randomUUID()
    yield* Effect.orDie(
      brain.ingest(
        decided(exit, input, {
          id,
          probabilities: {},
          acted: [name],
          pass: false,
          withheld: false,
          ms: 0,
          cost: 0,
          bypass: given,
          bypassed: null,
        }),
      ),
    )
    const reasons = given === null ? [dashed] : [dashed, EARLY]
    return {
      pass: false,
      reasons,
      withheld: false,
      bypassed: false,
      held: false,
      decision: id,
    } satisfies Verdict
  })

interface Raised {
  readonly name: string
  readonly ask: string
  readonly reason: string
  readonly theirs?: boolean
  readonly excused?: boolean
  readonly claims?: Look
}

/** What a bypass past the outbound check is told when what it objects to is the agent's to fix. */
const YOURS =
  "A bypass doesn't send this or hold it for the user: what the check objects to is yours to fix, in the send or in the plan or record it rests on when that's what's out of date."

/**
 * Whether a call in the user's name goes past these objections on a bypass its judge lets by, as
 * sent: each is one a bypass excuses (`excused`), like an out-of-date plan, which the work's own
 * newest word can settle. The user, Dec 3, after a courier he approved twice was refused past its
 * bypass six times: "a bypass with a stated reason must be honoured".
 */
const excusedAll = (raised: readonly Raised[]) =>
  raised.length > 0 && raised.every((c) => c.excused === true)

/** Whether a call in the user's name goes back to the agent past a bypass: what it's theirs to fix. */
const agentFixes = (exit: Exit, raised: readonly Raised[]) =>
  exit === "outbound" && !excusedAll(raised) && raised.some((c) => c.theirs !== true)

/** Whether what a bypass let by goes to the user first, as an approval: past what's theirs. */
const heldFor = (bypassed: boolean, raised: readonly Raised[]) =>
  bypassed && raised.some((c) => c.theirs === true)

/**
 * A bypass's judge, when it's asked: past objections, nothing withheld, and, for a call in the
 * user's name, only past what a bypass excuses; past what's theirs to settle, it goes to them as an
 * approval card (core asks.ts), unjudged.
 */
const judgeOf = (exit: Exit, input: Gated, raised: readonly Raised[], bypass: string | null) =>
  raised.length === 0 || bypass === null || (exit === "outbound" && !excusedAll(raised))
    ? Effect.succeed(null)
    : judge({
        what: input.what ?? CHECKS[exit].what,
        text: input.text,
        // What it objected to as its reason says it, which names the plan and what disagrees, or
        // the words that claim their approval and what the record shows instead.
        objected: raised.map((c) =>
          c.excused === true || c.claims !== undefined ? c.reason : c.ask,
        ),
        reason: bypass,
        space: input.space,
        turn: input.turn,
        shown: input.context,
      })

/** What a bypass past a claim of the user's approval is told when its judge couldn't be asked. */
const UNJUDGED = "The bypass couldn't be judged just now: send it again."

/** What a decision comes to: whether it goes, why not, and the bypass as recorded. */
const settled = (
  raised: readonly Raised[],
  bypass: string | null,
  given: Decision["bypass"],
  judged: Judgment | null,
) => {
  // A judge that can't be asked lets a bypass go, but never one past a claim of their approval.
  const unjudged = judged === null && bypass !== null && raised.some((c) => c.claims !== undefined)
  const refused = unjudged ? UNJUDGED : (judged?.refused ?? "")
  const bypassed = raised.length > 0 && bypass !== null && refused === ""
  const pass = raised.length === 0 || bypassed
  const early = given !== null && given.early && !pass
  return {
    pass,
    bypassed,
    reasons: [
      ...raised.map((c) => c.reason),
      ...(refused === "" ? [] : [refused]),
      ...(early ? [EARLY] : []),
    ],
    recorded:
      given === null || judged === null
        ? given
        : {
            ...given,
            contradicted: judged.contradicted,
            misread: judged.misread,
            refused: refused !== "",
          },
  }
}

/** What it comes to, judged; past its bounces it goes as sent, unjudged: the user gets an answer. */
const outcome = (
  exit: Exit,
  input: Gated,
  raised: readonly Raised[],
  allowed: string | null,
  given: Decision["bypass"],
  at: { readonly through: boolean; readonly withheld: boolean },
) =>
  Effect.gen(function* deciding() {
    const forced = at.through && !at.withheld && raised.length > 0
    const judged = forced ? null : yield* judgeOf(exit, input, raised, allowed)
    const settledAs = settled(raised, allowed, given, judged)
    return { forced, judged, verdict: forced ? { ...settledAs, pass: true } : settledAs }
  })

/**
 * Reads `text` against the check's criteria (`reading`), and records what it decided. A bypass
 * goes only past a refusal of the same work in the last hour, and only as its judge lets it.
 */
// A direct assertion about a job with neither a record nor successful output.
// Ambiguous wording and matching evidence to the subject stay in the same review.
export const bareStatus = (text: string, context: string) =>
  /^(?:it['’]s|the (?:task|job|build|deployment) is|that['’]s) (?:still |now )?(?:live|deployed|running|done|finished|waiting|blocked|merged|failed)[.!]?$/iu.test(
    text.trim(),
  ) &&
  !context.includes(" → ") &&
  !context.includes(" · ")

const announces = (exit: Exit, text: string) =>
  (exit === "reply" || exit === "report") && later(text)
// Its pattern guards stop a send the way an em dash does: a bypass or its bounces take it on.
const preflight = (exit: Exit, input: Gated, open: boolean) => {
  if (!open) {
    return null
  }
  if (exit === "reply" && bareStatus(input.text, input.context)) {
    return guardRefused(exit, input, freshStatus.reason, null, "freshStatus")
  }
  if (announces(exit, input.text)) {
    return guardRefused(
      exit,
      input,
      'Switch replies: "Never announce a later report." Deliver the result instead.',
      null,
      "promise",
    )
  }
  return null
}
export const gate = (exit: Exit, input: Gated) =>
  Effect.gen(function* gating() {
    const brain = yield* Brain
    const given = yield* bypassGiven(exit, input)
    const bypass = given === null || given.early ? null : given.reason
    const { through, last } = yield* bounced(exit, input)
    const stop = preflight(exit, input, dashStops(bypass, through))
    if (stop) {
      return lastSaid(yield* stop, last)
    }
    const dashed = CHECKS[exit].mode === "block" ? emDashRefusal(input.own ?? [input.text]) : null
    if (dashed !== null && dashStops(bypass, through)) {
      return lastSaid(yield* guardRefused(exit, input, dashed, given), last)
    }
    const cut = yield* brain.read(takenUpRead, exit, input.key, input.text, Date.now())
    const { probabilities, acted, ms, cost } = yield* reading(
      exit,
      cut.length === 0 ? input : { ...input, without: [...(input.without ?? []), ...cut] },
    )
    // What a withholding criterion caught never goes, bypass or not.
    const withheld = acted.some((c) => c.withholds === true)
    const raised: Raised[] = [
      ...(dashed === null ? [] : [{ name: "dash", ask: dashed, reason: dashed }]),
      ...acted,
    ]
    // Nor does a call in the user's name past what's the agent's to fix: it goes back to the
    // agent; but what a bypass excuses goes as its judge decides.
    const yours = agentFixes(exit, raised)
    const allowed = withheld || yours ? null : bypass
    const { forced, judged, verdict } = yield* outcome(exit, input, raised, allowed, given, {
      through,
      withheld,
    })
    const sentBack = yours && bypass !== null && given !== null
    const recorded = sentBack ? { ...given, refused: true } : verdict.recorded
    const id = crypto.randomUUID()
    yield* Effect.orDie(
      brain.ingest(
        decided(exit, input, {
          id,
          probabilities,
          acted: acted.map((c) => c.name),
          pass: verdict.pass,
          withheld,
          ms,
          cost: cost + (judged?.cost ?? 0),
          bypass: recorded,
          bypassed: verdict.bypassed ? raised.map((c) => c.name) : null,
          through: forced,
        }),
      ),
    )
    return lastSaid(
      {
        pass: verdict.pass,
        reasons: sentBack ? [...verdict.reasons, YOURS] : verdict.reasons,
        withheld,
        bypassed: verdict.bypassed,
        held: heldFor(verdict.bypassed, raised),
        decision: id,
      } satisfies Verdict,
      last,
    )
  })

const SETTLE_MS = 3600 * 1000

/**
 * What came of each unscored decision. A bounce was used when the work took it up (what came back
 * differed, or nothing came back); noise when it came back word for word. An item that passed was
 * right when the user did it, noise when they dismissed it. A memory that passed was right once
 * recalled. An after check's fix scores its own decision (after.ts).
 */
export const outcomes = (db: Database, now: number) => {
  const open = db
    .query<Decided, [number]>(
      "SELECT * FROM gate_decisions WHERE outcome IS NULL AND time < ? ORDER BY time",
    )
    .all(now - SETTLE_MS)
  const next = db.query<Decided, [string, string, number]>(
    "SELECT * FROM gate_decisions WHERE exit = ? AND key = ? AND time > ? ORDER BY time LIMIT 1",
  )
  const item = db.query<{ status: string }, [string]>(
    "SELECT status FROM action_items WHERE decision = ?",
  )
  const memory = db.query<{ status: string; uses: number }, [string]>(
    "SELECT status, uses FROM memories WHERE decision = ?",
  )
  const out: { decision: string; outcome: "used" | "noise" }[] = []
  for (const d of open.filter((x) => CHECKS[x.exit].mode === "block")) {
    if (d.pass === 0) {
      const after = next.get(d.exit, d.key, d.time)
      if (after) {
        out.push({ decision: d.id, outcome: after.digest === d.digest ? "noise" : "used" })
      } else if (d.time < now - TAKEN_MS) {
        out.push({ decision: d.id, outcome: "used" })
      }
    } else if (d.exit === "item") {
      const s = item.get(d.id)?.status
      if (s === "done" || s === "dismissed") {
        out.push({ decision: d.id, outcome: s === "done" ? "used" : "noise" })
      }
    } else if (d.exit === "memory") {
      const m = memory.get(d.id)
      if (m && m.uses > 0) {
        out.push({ decision: d.id, outcome: "used" })
      }
    }
  }
  return out
}

const outcomesRead = defineRead("autonomy/gate/outcomes", outcomes)

/** Scores what settled; reflection runs it daily. */
export const scoreGates = Effect.gen(function* scoring() {
  const brain = yield* Brain
  const scored = yield* brain.read(outcomesRead, Date.now())
  yield* Effect.orDie(
    brain.ingest(
      scored.map((s) => ({
        id: EventId.make(`scored:${s.decision}`),
        type: GateScored.type,
        source: "autonomy",
        payload: s,
      })),
    ),
  )
  return scored
})

/** Per exit: decisions, bounces, and how scored ones came out. For reflection's report. */
export const gateStats = (db: Database, since: number) =>
  db
    .query<
      {
        exit: string
        decisions: number
        bounced: number
        used: number
        noise: number
        cost: number
      },
      [number]
    >(
      `SELECT exit, count(*) AS decisions, sum(pass = 0) AS bounced, sum(outcome = 'used') AS used,
         sum(outcome = 'noise') AS noise, sum(cost) AS cost
       FROM gate_decisions WHERE time > ? GROUP BY exit`,
    )
    .all(since)
