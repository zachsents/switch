// Posting in Slack as the user: once per key, files uploaded with it, read back after it's posted,
// and the approval card that sends it.
import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"

import { Effect } from "effect"
import { writeFileAtomic } from "switch-ext-kit"

import { call, upload } from "./api.ts"
import { arr, first, parse, rec, str } from "./json.ts"
import type { Raw } from "./json.ts"
import { markup, people, whereOf } from "./names.ts"
import type { FileRef } from "./files.ts"
import type { Conv } from "./names.ts"
import type { Workspace } from "./store.ts"

/** Where each send's key is kept, so a second press answers the first instead of posting again. */
const SENT = "sent.json"
const KEEP = 1000
/** How long the same words to the same place count as the same send when no key is given. */
const SAME_FOR = 60 * 60_000

interface Sent {
  at: number
  state: "pending" | "sent"
  team: string
  channel: string
  thread_ts: string | null
  digest: string
  auto: boolean
  ts?: string
  permalink?: string
  text?: string
}

const isSent = (v: unknown): v is Sent => {
  const r = rec(v)
  return (
    typeof r.at === "number" &&
    (r.state === "pending" || r.state === "sent") &&
    typeof r.channel === "string" &&
    typeof r.digest === "string"
  )
}

const load = (): Map<string, Sent> => {
  try {
    const all = rec(parse(readFileSync(SENT, "utf-8")))
    return new Map(Object.entries(all).filter((e): e is [string, Sent] => isSent(e[1])))
  } catch {
    return new Map()
  }
}

const save = (all: ReadonlyMap<string, Sent>) => {
  const kept = [...all.entries()].toSorted(([, a], [, b]) => b.at - a.at).slice(0, KEEP)
  writeFileAtomic(SENT, `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`)
}

const digestOf = (team: string, channel: string, thread: string, text: string, files: string) =>
  createHash("sha256")
    .update(`${team}\n${channel}\n${thread}\n${text}\n${files}`)
    .digest("hex")
    .slice(0, 24)

const unescape = (text: string) =>
  text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")

/** A file to send: its bytes from the brain's blob store or a path on this machine. */
export interface FileIn {
  readonly name: string
  readonly bytes: Uint8Array
}

/** The message at `ts`, as Slack has it, with its permalink. */
const readBack = (w: Workspace, channel: string, ts: string, thread: string) =>
  Effect.gen(function* reading() {
    const params = { channel, latest: ts, oldest: ts, inclusive: true, limit: 2 }
    const got =
      thread === ""
        ? yield* call(w.userToken, "conversations.history", params)
        : yield* call(w.userToken, "conversations.replies", { ...params, ts: thread })
    const m = arr(got.messages).find((x) => str(x.ts) === ts)
    const link = yield* call(w.userToken, "chat.getPermalink", { channel, message_ts: ts })
    return { m, permalink: str(link.permalink) }
  })

/** A message of the user's in `channel` since `after` (seconds) with these words, if any. */
const findMine = (w: Workspace, channel: string, thread: string, after: number, text: string) =>
  Effect.gen(function* finding() {
    const params = { channel, oldest: after.toFixed(6), limit: 100 }
    const got =
      thread === ""
        ? yield* call(w.userToken, "conversations.history", params)
        : yield* call(w.userToken, "conversations.replies", { ...params, ts: thread })
    return arr(got.messages).find(
      (m) => str(m.user) === w.user && unescape(str(m.text)).trim() === text.trim(),
    )
  })

export interface SendArgs {
  readonly w: Workspace
  readonly channel: string
  readonly conv: Conv | undefined
  readonly text: string
  readonly threadTs: string | undefined
  readonly broadcast: boolean
  readonly files: readonly FileIn[]
  readonly key: string | undefined
  readonly dryRun: boolean
}

const whereText = (channel: string, c: Conv | undefined) => (c === undefined ? channel : whereOf(c))

/** Posts the words (and files) and reads it back. */
const post = (a: SendArgs, text: string) =>
  Effect.gen(function* posting() {
    const thread = a.threadTs ?? ""
    const who = yield* people(a.w)
    const body = markup(text, who)
    let ts = ""
    if (a.files.length > 0) {
      const ups = []
      for (const f of a.files) {
        ups.push(yield* upload(a.w.userToken, f))
      }
      yield* call(a.w.userToken, "files.completeUploadExternal", {
        files: JSON.stringify(ups),
        channel_id: a.channel,
        ...(body !== "" && { initial_comment: body }),
        ...(thread !== "" && { thread_ts: thread }),
      })
      // The upload's message: the user's newest there.
      const mine = yield* Effect.option(
        findMine(a.w, a.channel, thread, Date.now() / 1000 - 120, text),
      )
      ts = mine._tag === "Some" ? str(mine.value?.ts) : ""
    } else {
      const posted = yield* call(a.w.userToken, "chat.postMessage", {
        channel: a.channel,
        text: body,
        ...(thread !== "" && { thread_ts: thread }),
        ...(thread !== "" && a.broadcast && { reply_broadcast: true }),
      })
      ts = str(posted.ts)
    }
    if (ts === "") {
      return { ts, permalink: "", read_back: false, said: text }
    }
    const back = yield* Effect.orElseSucceed(readBack(a.w, a.channel, ts, thread), () => ({
      m: undefined as Raw | undefined,
      permalink: "",
    }))
    return {
      ts,
      permalink: first(
        back.permalink,
        `https://${a.w.domain}.slack.com/archives/${a.channel}/p${ts.replace(".", "")}`,
      ),
      read_back: back.m !== undefined,
      said: back.m === undefined ? text : unescape(str(back.m.text)),
    }
  })

/** Posts `text` once per key, then reads it back. */
export const send = (a: SendArgs) =>
  Effect.gen(function* sending() {
    const text = a.text.trim()
    if (text === "" && a.files.length === 0) {
      return yield* Effect.fail(new Error("Nothing to send"))
    }
    if (/\{\{\s*draft:/u.test(text)) {
      return yield* Effect.fail(new Error("The draft's words weren't filled in"))
    }
    const thread = a.threadTs ?? ""
    const fileSig = a.files
      .map((f) => `${f.name}:${createHash("sha256").update(f.bytes).digest("hex")}`)
      .join(",")
    const digest = digestOf(a.w.team, a.channel, thread, text, fileSig)
    const key = a.key ?? `auto:${digest}`
    const where = whereText(a.channel, a.conv)
    const all = load()
    const old = all.get(key)
    const before = old !== undefined && old.auto && Date.now() - old.at > SAME_FOR ? undefined : old
    if (before?.state === "sent") {
      return {
        sent: true,
        already: true,
        where,
        ts: before.ts,
        permalink: before.permalink,
        text: before.text,
        note: `Already posted with key ${key}: nothing sent again.`,
      }
    }
    if (before !== undefined && before.digest !== digest) {
      return yield* Effect.fail(
        new Error(`Key ${key} was used for different words or another place: give a new key`),
      )
    }
    if (a.dryRun) {
      return {
        sent: false,
        dry_run: true,
        as: a.w.userName,
        workspace: a.w.name,
        where,
        channel: a.channel,
        thread_ts: thread === "" ? null : thread,
        text,
        files: a.files.map((f) => f.name),
        key,
      }
    }
    if (before !== undefined) {
      // A send cut off before it was recorded: whether it went after all.
      const found = yield* findMine(a.w, a.channel, thread, before.at / 1000 - 5, text)
      if (found !== undefined) {
        const ts = str(found.ts)
        const back = yield* readBack(a.w, a.channel, ts, thread)
        all.set(key, { ...before, state: "sent", ts, permalink: back.permalink, text })
        save(all)
        return { sent: true, already: true, where, ts, permalink: back.permalink, text }
      }
    }
    const entry: Sent = {
      at: Date.now(),
      state: "pending",
      team: a.w.team,
      channel: a.channel,
      thread_ts: thread === "" ? null : thread,
      digest,
      auto: a.key === undefined,
    }
    all.set(key, entry)
    save(all)
    const p = yield* Effect.tapError(post(a, text), (e) =>
      Effect.sync(() => {
        // Slack refused it (its own error code): nothing went, so the key is free again.
        if (/failed: [a-z_]+$/u.test(e.message)) {
          const now = load()
          now.delete(key)
          save(now)
        }
      }),
    )
    const now = load()
    now.set(key, { ...entry, state: "sent", ts: p.ts, permalink: p.permalink, text })
    save(now)
    return {
      sent: true,
      where,
      workspace: a.w.name,
      channel: a.channel,
      thread_ts: thread === "" ? null : thread,
      ts: p.ts,
      permalink: p.permalink,
      read_back: p.read_back,
      text: p.said,
      ...(a.files.length > 0 && { files: a.files.map((f) => f.name) }),
      key,
    }
  })

export interface ApprovalArgs {
  readonly w: Workspace
  readonly channel: string
  readonly conv: Conv | undefined
  readonly text: string
  readonly title: string
  readonly why: string
  readonly name: string | undefined
  readonly label: string | undefined
  readonly threadTs: string | undefined
  readonly files: readonly FileRef[]
}

/** The approval ask that posts one message once approved, and closes once it's in Slack. */
export const approvalAsk = (a: ApprovalArgs) => {
  const at = Date.now()
  const name = (a.name ?? "reply").replaceAll(/[^A-Za-z0-9_-]+/gu, "-")
  const where = whereText(a.channel, a.conv)
  const thread = a.threadTs ?? ""
  const link = `https://${a.w.domain}.slack.com/archives/${a.channel}${thread === "" ? "" : `/p${thread.replace(".", "")}`}`
  const args: Record<string, unknown> = {
    conversation: a.channel,
    workspace: a.w.domain,
    text: `{{draft:${name}}}`,
    key: `approval:${randomUUID()}`,
    ...(thread !== "" && { thread_ts: thread }),
    ...(a.files.length > 0 && { files: a.files }),
  }
  return {
    ask: {
      type: "approval",
      title: a.title,
      text: `${a.why} It goes in Slack as you, in ${where} (${a.w.name}).`,
      drafts: [{ name, label: a.label ?? `To ${where} on Slack`, text: a.text }],
      assists: [
        { label: "Send", tool: "slack_send", args },
        { label: "Open in Slack", url: link },
      ],
      // Any message of the user's landing there from now on: from this card or typed in Slack.
      resolve_when: `stream("comms/slack") | where at > ${String(at)} and body.facts.team == "${a.w.team}" and body.facts.channel == "${a.channel}" and body.facts.from_me == true${thread === "" ? "" : ` and body.facts.thread_ts == "${thread}"`}`,
    },
  }
}
