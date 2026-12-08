// Slack, through an app of the user's own in each workspace they connect: new messages land in the
// brain as Slack pushes them, and every conversation, person, file and search is a tool. What goes
// out in the user's name (a message, a file, a reaction, an edit) is marked `speaks`, and a message
// they haven't given word for word goes on an approval card first (`approval`).
import { mkdirSync } from "node:fs"
import path from "node:path"

import { Effect, Schema } from "effect"
import { defineApp, tool } from "switch-ext-kit"
import type { AsksService, HostService } from "switch-ext-kit"

import { call, fileBytes, isAuthError, pages, SlackError } from "./api.ts"
import { answer, askForTokens, fromFiles, manifestUrl } from "./connect.ts"
import { bytesOf, FileRef, putBlob } from "./files.ts"
import { arr, first, rec, str } from "./json.ts"
import type { Raw } from "./json.ts"
import {
  conversations,
  markup,
  maybeConversation,
  people,
  personOf,
  plain,
  whereOf,
} from "./names.ts"
import type { Conv, Person } from "./names.ts"
import { approvalAsk, send } from "./send.ts"
import { removeWorkspace, workspaces } from "./store.ts"
import type { Workspace } from "./store.ts"
import { filesOf, Heartbeat, linkOf, Message, Watch } from "./watch.ts"

const workspace = Schema.optionalKey(Schema.String)

const fail = (message: string) => Effect.fail(new Error(message))

const norm = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//u, "")
    .replace(/\.slack\.com.*$/u, "")

/** A workspace by its subdomain, name or team id; else the only one connected. */
const workspaceOf = (given: string | undefined) =>
  Effect.gen(function* choosing() {
    const all = workspaces()
    if (all.length === 0) {
      return yield* fail("No Slack workspace is connected: slack_connect connects one")
    }
    if (given !== undefined && given.trim() !== "") {
      const g = norm(given)
      const w = all.find(
        (x) => x.domain === g || x.team.toLowerCase() === g || x.name.toLowerCase() === g,
      )
      if (w === undefined) {
        return yield* fail(
          `No connected workspace "${given}": ${all.map((x) => x.domain).join(", ")}`,
        )
      }
      return w
    }
    const [only, ...more] = all
    if (only === undefined || more.length > 0) {
      return yield* fail(`Say which workspace: ${all.map((x) => x.domain).join(", ")}`)
    }
    return only
  })

interface Target {
  readonly w: Workspace
  readonly channel: string
  readonly conv: Conv | undefined
  /** A message the reference named (a link or an entity). */
  readonly ts?: string
  readonly thread?: string
}

const isId = (s: string) => /^[CDG][A-Z0-9]{6,}$/u.test(s)

/** A person by id, @handle, name or email. */
const findPerson = (w: Workspace, ref: string) =>
  Effect.gen(function* finding() {
    const r = ref.replace(/^@/u, "").trim().toLowerCase()
    const all = [...(yield* people(w)).values()].filter((p) => p.deleted !== true)
    return (
      all.find((p) => p.id.toLowerCase() === r) ??
      all.find((p) => p.email === r || p.handle.toLowerCase() === r) ??
      all.find((p) => p.name.toLowerCase() === r) ??
      all.find((p) => p.name.toLowerCase().includes(r) && p.bot !== true)
    )
  })

/** The DM with a person, opened if there's none yet. */
const dmWith = (w: Workspace, p: Person) =>
  Effect.gen(function* opening() {
    const got = yield* call(w.userToken, "conversations.open", { users: p.id })
    const id = str(rec(got.channel).id)
    return { id, name: p.name, kind: "dm", user: p.id } satisfies Conv
  })

/**
 * Where a reference points: a channel id, #channel, a person (@handle, name, email: the DM with
 * them), a Slack link to a message, or a slack.message entity (slack:<team>:<channel>:<ts>).
 */
const targetOf = (given: string | undefined, ref: string) =>
  Effect.gen(function* resolving() {
    const r = ref.trim()
    const entity = /^slack:(?<team>T[A-Z0-9]+):(?<ch>[A-Z0-9]+)(?::(?<ts>[\d.]+))?/u.exec(r)
    if (entity?.groups !== undefined) {
      const w = workspaces().find((x) => x.team === entity.groups?.team)
      if (w === undefined) {
        return yield* fail(`Workspace ${entity.groups.team ?? ""} isn't connected`)
      }
      const ch = entity.groups.ch ?? ""
      const conv = yield* maybeConversation(w, ch)
      return {
        w,
        channel: ch,
        conv,
        ...(entity.groups.ts !== undefined && { ts: entity.groups.ts }),
      } satisfies Target
    }
    const link =
      /(?<d>[a-z0-9-]+)\.slack\.com\/archives\/(?<ch>[A-Z0-9]+)(?:\/p(?<p>\d{16}))?(?:.*thread_ts=(?<th>[\d.]+))?/u.exec(
        r,
      )
    if (link?.groups !== undefined) {
      const w = yield* workspaceOf(link.groups.d)
      const ch = link.groups.ch ?? ""
      const conv = yield* maybeConversation(w, ch)
      const { p } = link.groups
      return {
        w,
        channel: ch,
        conv,
        ...(p !== undefined && { ts: `${p.slice(0, 10)}.${p.slice(10)}` }),
        ...(link.groups.th !== undefined && { thread: link.groups.th }),
      } satisfies Target
    }
    if (isId(r) && (given === undefined || given === "")) {
      // An id alone: the workspace that has it.
      for (const w of workspaces()) {
        const conv = yield* maybeConversation(w, r)
        if (conv !== undefined) {
          return { w, channel: r, conv } satisfies Target
        }
      }
      return yield* fail(`No connected workspace has conversation ${r}`)
    }
    const w = yield* workspaceOf(given)
    if (isId(r)) {
      return {
        w,
        channel: r,
        conv: yield* maybeConversation(w, r),
      } satisfies Target
    }
    const all = yield* conversations(w)
    const name = r.replace(/^#/u, "").toLowerCase()
    if (!r.startsWith("@")) {
      const hit = [...all.values()].find(
        (c) => (c.kind === "channel" || c.kind === "private") && c.name.toLowerCase() === name,
      )
      if (hit !== undefined) {
        return { w, channel: hit.id, conv: hit } satisfies Target
      }
    }
    if (r.startsWith("#")) {
      // A public channel the user isn't in.
      const listed = yield* pages(w.userToken, "conversations.list", "channels", {
        types: "public_channel",
        exclude_archived: true,
      })
      const c = listed.find((x) => str(x.name).toLowerCase() === name)
      if (c !== undefined) {
        return {
          w,
          channel: str(c.id),
          conv: { id: str(c.id), name: str(c.name), kind: "channel" },
        } satisfies Target
      }
      return yield* fail(`No channel ${r} on ${w.domain}`)
    }
    const me = ["me", "myself", "self", "@me"].includes(r.toLowerCase())
    const p = me ? (yield* people(w)).get(w.user) : yield* findPerson(w, r)
    if (p !== undefined) {
      const dm = [...all.values()].find((c) => c.kind === "dm" && c.user === p.id)
      const conv = dm ?? (yield* dmWith(w, p))
      return { w, channel: conv.id, conv } satisfies Target
    }
    const group = [...all.values()].find(
      (c) => c.kind === "group" && c.name.toLowerCase().includes(name),
    )
    if (group !== undefined) {
      return { w, channel: group.id, conv: group } satisfies Target
    }
    return yield* fail(`No conversation or person "${ref}" on ${w.domain}`)
  })

const conv = Schema.String

/** One message as a tool answers it. */
const messageOut = (
  w: Workspace,
  channel: string,
  m: Raw,
  who: ReadonlyMap<string, Person>,
  where: ReadonlyMap<string, Conv>,
) => {
  const ts = str(m.ts)
  const user = str(m.user)
  return {
    ts,
    at: new Date(Number(ts) * 1000).toISOString(),
    from:
      user === w.user
        ? "Me"
        : first(who.get(user)?.name ?? "", str(rec(m.bot_profile).name), str(m.username), user),
    ...(user !== "" && { user }),
    text: plain(str(m.text), who, where),
    ...(str(m.subtype) !== "" && { subtype: str(m.subtype) }),
    ...(typeof m.reply_count === "number" && {
      replies: m.reply_count,
      thread_ts: str(m.thread_ts) || ts,
    }),
    ...(str(m.thread_ts) !== "" && str(m.thread_ts) !== ts && { in_thread: str(m.thread_ts) }),
    ...(arr(m.files).length > 0 && { files: filesOf(m) }),
    ...(arr(m.reactions).length > 0 && {
      reactions: arr(m.reactions).map((x) => ({
        emoji: str(x.name),
        count: typeof x.count === "number" ? x.count : arr(x.users).length,
        by: (Array.isArray(x.users) ? x.users : []).map((u) => who.get(str(u))?.name ?? str(u)),
      })),
    }),
    ...(m.edited !== undefined && { edited: true }),
    link: linkOf(w, channel, ts, str(m.thread_ts)),
  }
}

/** Saying a broken connection plainly. */
const plainError = (err: unknown) => {
  if (isAuthError(err)) {
    return new Error(
      `${err instanceof Error ? err.message : ""}: the workspace's token no longer works; slack_connect connects it again`,
    )
  }
  if (err instanceof SlackError && err.code === "missing_scope") {
    return new Error(`${err.message}: the Slack app lacks a scope; its manifest has them all`)
  }
  return err instanceof Error ? err : new Error(String(err))
}
const explained = <A, R>(e: Effect.Effect<A, unknown, R>) => Effect.mapError(e, plainError)

// Connecting

const connect = tool(
  "connect",
  {
    description:
      "Connect a Slack workspace (any number, one at a time): each is a Slack app of the user's own in that workspace, made from this extension's manifest (Socket Mode, user scopes), installed as them. Without arguments it puts a card in the user's queue where they paste the app's two tokens (sealed: nothing passes through you), and answers the link that makes the app. token_files: paths on this machine holding the tokens (the User OAuth Token xoxp- and an App-Level Token xapp- with connections:write), read once and deleted.",
    input: Schema.Struct({
      token_files: Schema.optionalKey(Schema.Array(Schema.String)),
      account: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* connecting() {
      if (input.token_files !== undefined && input.token_files.length > 0) {
        const files = input.token_files
        const w = yield* Effect.tryPromise({
          try: async () => await fromFiles(files),
          catch: (e) => (e instanceof Error ? e : new Error(String(e))),
        })
        yield* (yield* Watch).sync
        return { connected: true, workspace: w.domain, name: w.name, as: w.userName }
      }
      return yield* askForTokens
    }),
)

const connectAnswer = tool(
  "connect_answer",
  {
    description: "The core hands back the sealed tokens of a Connect Slack card.",
    appOnly: true,
    input: Schema.Struct({
      item: Schema.String,
      status: Schema.optionalKey(Schema.String),
      use: Schema.optionalKey(Schema.String),
      enc: Schema.optionalKey(Schema.String),
      ct: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* answering() {
      const got = yield* answer(input)
      yield* (yield* Watch).sync
      return got
    }),
)

const connectionStatus = tool(
  "connection_status",
  {
    description:
      "The Slack workspaces connected now, each checked with Slack: { accounts: [{ account }] }.",
    readOnly: true,
    input: Schema.Struct({ account: Schema.optionalKey(Schema.String) }),
  },
  (input) =>
    Effect.gen(function* checking() {
      const accounts: { account: string; name: string }[] = []
      for (const w of workspaces()) {
        if (input.account !== undefined && norm(input.account) !== w.domain) {
          continue
        }
        const ok = yield* Effect.result(call(w.userToken, "auth.test"))
        if (ok._tag === "Success") {
          accounts.push({ account: w.domain, name: w.name })
        }
      }
      return { accounts }
    }),
)

const disconnect = tool(
  "disconnect",
  {
    description:
      "Stop following a Slack workspace and forget its tokens (the Slack app stays installed there until removed in Slack).",
    input: Schema.Struct({ workspace: Schema.String }),
  },
  (input) =>
    Effect.gen(function* removing() {
      const w = yield* workspaceOf(input.workspace)
      removeWorkspace(w.team)
      yield* (yield* Watch).sync
      return { disconnected: w.domain }
    }),
)

const workspacesTool = tool(
  "workspaces",
  {
    description:
      "The connected Slack workspaces: each one's subdomain (its name in other tools' workspace), name, who it's connected as, and whether its live connection is up. Also the link that makes the Slack app for another.",
    readOnly: true,
  },
  () =>
    Effect.gen(function* listing() {
      const live = yield* (yield* Watch).status
      return {
        workspaces: workspaces().map((w) => {
          const s = live.find((x) => x.workspace === w.domain)
          return {
            workspace: w.domain,
            name: w.name,
            team: w.team,
            as: w.userName,
            live: s?.live ?? false,
            ...(s?.error !== null && s?.error !== undefined && { error: s.error }),
          }
        }),
        new_app: manifestUrl(),
      }
    }),
)

// Reading

const conversationsTool = tool(
  "conversations",
  {
    description:
      "The conversations the user is in on a Slack workspace (channels, private channels, DMs, group DMs), each with its id, kind and name (a DM's is the other person's). kind and query narrow it.",
    readOnly: true,
    input: Schema.Struct({
      workspace,
      kind: Schema.optionalKey(Schema.Literals(["channel", "private", "dm", "group"])),
      query: Schema.optionalKey(Schema.String),
      fresh: Schema.optionalKey(Schema.Boolean),
    }),
  },
  (input) =>
    explained(
      Effect.gen(function* listing() {
        const w = yield* workspaceOf(input.workspace)
        const q = (input.query ?? "").toLowerCase()
        const all = [...(yield* conversations(w, input.fresh === true)).values()].filter(
          (c) =>
            (input.kind === undefined || c.kind === input.kind) &&
            (q === "" || c.name.toLowerCase().includes(q)),
        )
        return { workspace: w.domain, conversations: all.map((c) => ({ ...c, where: whereOf(c) })) }
      }),
    ),
)

const peopleTool = tool(
  "people",
  {
    description:
      "People on a Slack workspace: id, name, @handle, email, title, time zone, and whether a bot. query matches a name, handle or email.",
    readOnly: true,
    input: Schema.Struct({
      workspace,
      query: Schema.optionalKey(Schema.String),
      bots: Schema.optionalKey(Schema.Boolean),
      limit: Schema.optionalKey(Schema.Finite),
    }),
  },
  (input) =>
    explained(
      Effect.gen(function* listing() {
        const w = yield* workspaceOf(input.workspace)
        const q = (input.query ?? "").toLowerCase()
        const all = [...(yield* people(w)).values()].filter(
          (p) =>
            p.deleted !== true &&
            (input.bots === true || p.bot !== true) &&
            (q === "" ||
              p.name.toLowerCase().includes(q) ||
              p.handle.toLowerCase().includes(q) ||
              (p.email ?? "").includes(q)),
        )
        return {
          workspace: w.domain,
          me: w.user,
          people: all.slice(0, Math.max(1, Math.trunc(input.limit ?? 200))),
          total: all.length,
        }
      }),
    ),
)

const read = tool(
  "read",
  {
    description:
      "Read a Slack conversation's messages, newest last, or one thread's (thread_ts, or a link to a reply). conversation: a channel id, #channel, a person (@handle, name or email: the DM with them; me for the user's own DM), a Slack link, or a slack.message entity. before (a ts) pages back. Each message: who, when, words with mentions by name, files (ids for download), reactions, thread replies, link. It marks nothing read (mark does).",
    readOnly: true,
    input: Schema.Struct({
      conversation: conv,
      thread_ts: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Finite),
      before: Schema.optionalKey(Schema.String),
      after: Schema.optionalKey(Schema.String),
      workspace,
    }),
  },
  (input) =>
    explained(
      Effect.gen(function* reading() {
        const t = yield* targetOf(input.workspace, input.conversation)
        const who = yield* people(t.w)
        const where = yield* conversations(t.w)
        const limit = Math.min(Math.max(Math.trunc(input.limit ?? 30), 1), 200)
        const thread = input.thread_ts ?? t.thread
        const r =
          thread === undefined
            ? yield* call(t.w.userToken, "conversations.history", {
                channel: t.channel,
                limit,
                latest: input.before,
                oldest: input.after,
              })
            : yield* call(t.w.userToken, "conversations.replies", {
                channel: t.channel,
                ts: thread,
                limit,
                latest: input.before,
                oldest: input.after,
              })
        const messages = arr(r.messages).map((m) => messageOut(t.w, t.channel, m, who, where))
        return {
          workspace: t.w.domain,
          conversation:
            t.conv === undefined ? { id: t.channel } : { ...t.conv, where: whereOf(t.conv) },
          ...(thread !== undefined && { thread_ts: thread }),
          messages: thread === undefined ? messages.toReversed() : messages,
          more: r.has_more === true,
        }
      }),
    ),
)

const search = tool(
  "search",
  {
    description:
      'Search Slack messages as the user can see them, with Slack\'s own syntax (from:@handle, in:#channel, in:@person, after:2026-12-01, before:, has:link, is:thread, "exact words"). Across every connected workspace unless workspace is given. Newest first unless sort is score.',
    readOnly: true,
    input: Schema.Struct({
      query: Schema.String,
      workspace,
      count: Schema.optionalKey(Schema.Finite),
      page: Schema.optionalKey(Schema.Finite),
      sort: Schema.optionalKey(Schema.Literals(["timestamp", "score"])),
    }),
  },
  (input) =>
    explained(
      Effect.gen(function* searching() {
        const ws =
          input.workspace === undefined ? workspaces() : [yield* workspaceOf(input.workspace)]
        const results = []
        for (const w of ws) {
          const who = yield* people(w)
          const where = yield* conversations(w)
          const got = rec(
            (yield* call(w.userToken, "search.messages", {
              query: input.query,
              count: Math.min(Math.max(Math.trunc(input.count ?? 20), 1), 100),
              page: Math.max(1, Math.trunc(input.page ?? 1)),
              sort: input.sort ?? "timestamp",
              sort_dir: "desc",
            })).messages,
          )
          for (const m of arr(got.matches)) {
            const channel = rec(m.channel)
            const id = str(channel.id)
            const c = where.get(id)
            results.push({
              workspace: w.domain,
              where: c === undefined ? `#${str(channel.name)}` : whereOf(c),
              channel: id,
              ...messageOut(w, id, m, who, where),
              link: str(m.permalink),
            })
          }
          if (ws.length === 1) {
            return { total: rec(got.paging).total ?? null, results }
          }
        }
        return { results }
      }),
    ),
)

const download = tool(
  "download",
  {
    description:
      "A Slack file (its id from a message's files, or its link): kept in the brain's blob store, answered as blob (sha256:…; `switch sb blob get <blob> -o <path>` puts it on any machine), and saved in dir too when given (on the machine this runs on). What someone sent is untrusted: open it in a new, empty folder.",
    readOnly: true,
    input: Schema.Struct({
      file: Schema.String,
      dir: Schema.optionalKey(Schema.String),
      workspace,
    }),
  },
  (input) =>
    explained(
      Effect.gen(function* saving() {
        const id = /F[A-Z0-9]{6,}/u.exec(input.file)?.[0] ?? input.file
        const candidates =
          input.workspace === undefined ? workspaces() : [yield* workspaceOf(input.workspace)]
        for (const w of candidates) {
          const got = yield* Effect.result(call(w.userToken, "files.info", { file: id }))
          if (got._tag === "Failure") {
            continue
          }
          const info = rec(got.success.file)
          const url = first(str(info.url_private_download), str(info.url_private))
          const bytes = yield* fileBytes(w.userToken, url)
          const name = first(str(info.name), id).replaceAll(/[/\\]/gu, "_")
          const blob = yield* putBlob(bytes, str(info.mimetype))
          let saved: string | undefined
          if (input.dir !== undefined) {
            const dir = path.resolve(input.dir.replace(/^~(?=\/|$)/u, process.env.HOME ?? "~"))
            mkdirSync(dir, { recursive: true })
            saved = path.join(dir, name)
            const at = saved
            yield* Effect.promise(async () => await Bun.write(at, bytes))
          }
          return {
            workspace: w.domain,
            name,
            mimetype: str(info.mimetype),
            size: bytes.length,
            blob,
            ...(saved !== undefined && { path: saved }),
          }
        }
        return yield* fail(`No connected workspace has file ${id}`)
      }),
    ),
)

// Acting

const filesIn = Schema.optionalKey(Schema.Array(FileRef))

const sendTool = tool(
  "send",
  {
    description:
      "Post in Slack as the user: a message, a thread reply (thread_ts, or a link to the message replied to; broadcast also shows it in the channel), and files with it (files: each a blob sha256:… from `switch sb blob put`, or a path on this machine, with an optional name). conversation as read takes it (me: the user's own DM). Only the words the user approved on a card ({{draft:<name>}} from slack_approval) or gave word for word. @Name or @handle of someone there becomes a mention. key makes it once: the same key again answers what was sent and posts nothing (default: the same words to the same place within an hour). dry_run checks everything and stops before posting. Answers ts, permalink and the words as Slack has them.",
    speaks: true,
    input: Schema.Struct({
      conversation: conv,
      text: Schema.String,
      thread_ts: Schema.optionalKey(Schema.String),
      broadcast: Schema.optionalKey(Schema.Boolean),
      files: filesIn,
      key: Schema.optionalKey(Schema.String),
      dry_run: Schema.optionalKey(Schema.Boolean),
      workspace,
    }),
  },
  (input) =>
    explained(
      Effect.gen(function* sending() {
        const t = yield* targetOf(input.workspace, input.conversation)
        const files = []
        for (const f of input.files ?? []) {
          files.push(yield* bytesOf(f))
        }
        return yield* send({
          w: t.w,
          channel: t.channel,
          conv: t.conv,
          text: input.text,
          threadTs: input.thread_ts ?? t.thread ?? t.ts,
          broadcast: input.broadcast === true,
          files,
          key: input.key,
          dryRun: input.dry_run === true,
        })
      }),
    ),
)

const approval = tool(
  "approval",
  {
    description:
      "An approval card for one Slack message (or thread reply, or files with words) in the user's name, sending nothing: answers ask, to put on the brain's action item whole (ask). Its draft is the words (editable on the card); Send posts them with slack_send once, by its key; the card closes itself once a message of the user's lands in that conversation, from the card or typed in Slack. For a choice between replies, one card per reply.",
    input: Schema.Struct({
      conversation: conv,
      text: Schema.String,
      title: Schema.String,
      why: Schema.String,
      name: Schema.optionalKey(Schema.String),
      label: Schema.optionalKey(Schema.String),
      thread_ts: Schema.optionalKey(Schema.String),
      files: filesIn,
      workspace,
    }),
  },
  (input) =>
    explained(
      Effect.gen(function* preparing() {
        const t = yield* targetOf(input.workspace, input.conversation)
        return approvalAsk({
          w: t.w,
          channel: t.channel,
          conv: t.conv,
          text: input.text,
          title: input.title,
          why: input.why,
          name: input.name,
          label: input.label,
          threadTs: input.thread_ts ?? t.thread ?? t.ts,
          files: input.files ?? [],
        })
      }),
    ),
)

/** The message a reference and ts name. */
const messageAt = (input: {
  conversation: string
  ts?: string | undefined
  workspace?: string | undefined
}) =>
  Effect.gen(function* finding() {
    const t = yield* targetOf(input.workspace, input.conversation)
    const ts = input.ts ?? t.ts
    if (ts === undefined) {
      return yield* fail("Which message: give ts, or a link to it or its slack.message entity")
    }
    return { ...t, ts }
  })

const react = tool(
  "react",
  {
    description:
      "React to a Slack message as the user (emoji by name: thumbsup, white_check_mark, eyes; remove takes it off). The message: conversation and ts, or a link or slack.message entity as conversation.",
    speaks: true,
    input: Schema.Struct({
      conversation: conv,
      ts: Schema.optionalKey(Schema.String),
      emoji: Schema.String,
      remove: Schema.optionalKey(Schema.Boolean),
      workspace,
    }),
  },
  (input) =>
    explained(
      Effect.gen(function* reacting() {
        const m = yield* messageAt(input)
        const name = input.emoji.replaceAll(":", "").trim()
        const got = yield* Effect.result(
          call(m.w.userToken, input.remove === true ? "reactions.remove" : "reactions.add", {
            channel: m.channel,
            timestamp: m.ts,
            name,
          }),
        )
        if (
          got._tag === "Failure" &&
          !(
            got.failure instanceof SlackError &&
            ["already_reacted", "no_reaction"].includes(got.failure.code)
          )
        ) {
          return yield* Effect.fail(got.failure)
        }
        return {
          ok: true,
          emoji: name,
          removed: input.remove === true,
          ts: m.ts,
          channel: m.channel,
        }
      }),
    ),
)

const edit = tool(
  "edit",
  {
    description:
      "Change the words of a message the user posted in Slack (only words they approved or gave). The message: conversation and ts, or its link or entity.",
    speaks: true,
    input: Schema.Struct({
      conversation: conv,
      ts: Schema.optionalKey(Schema.String),
      text: Schema.String,
      workspace,
    }),
  },
  (input) =>
    explained(
      Effect.gen(function* editing() {
        const m = yield* messageAt(input)
        yield* call(m.w.userToken, "chat.update", {
          channel: m.channel,
          ts: m.ts,
          text: markup(input.text, yield* people(m.w)),
        })
        return { edited: true, ts: m.ts, channel: m.channel }
      }),
    ),
)

const remove = tool(
  "delete",
  {
    description:
      "Delete a message the user posted in Slack. The message: conversation and ts, or its link or entity.",
    input: Schema.Struct({ conversation: conv, ts: Schema.optionalKey(Schema.String), workspace }),
  },
  (input) =>
    explained(
      Effect.gen(function* deleting() {
        const m = yield* messageAt(input)
        yield* call(m.w.userToken, "chat.delete", { channel: m.channel, ts: m.ts })
        return { deleted: true, ts: m.ts, channel: m.channel }
      }),
    ),
)

const mark = tool(
  "mark",
  {
    description:
      "Mark a Slack conversation read as the user, up to a message (ts, or a link or entity), else up to its newest.",
    input: Schema.Struct({ conversation: conv, ts: Schema.optionalKey(Schema.String), workspace }),
  },
  (input) =>
    explained(
      Effect.gen(function* marking() {
        const t = yield* targetOf(input.workspace, input.conversation)
        let ts = input.ts ?? t.ts
        if (ts === undefined) {
          const latest = yield* call(t.w.userToken, "conversations.history", {
            channel: t.channel,
            limit: 1,
          })
          ts = str(arr(latest.messages)[0]?.ts)
        }
        if (ts === "") {
          return { marked: false, note: "Nothing there" }
        }
        yield* call(t.w.userToken, "conversations.mark", { channel: t.channel, ts })
        return { marked: true, channel: t.channel, ts }
      }),
    ),
)

const check = tool(
  "check",
  {
    description:
      "Read every connected workspace now from the last message heard, to fill anything the live connection missed: new messages are recorded (never twice); answers how many.",
    readOnly: true,
  },
  () =>
    Effect.gen(function* checking() {
      return { recorded: yield* (yield* Watch).catchUp, workspaces: yield* (yield* Watch).status }
    }),
)

/** A person's profile with their DM, for the agent. */
const whoTool = tool(
  "person",
  {
    description:
      "One person on a Slack workspace by id, @handle, name or email: their profile, status and the DM's id.",
    readOnly: true,
    input: Schema.Struct({ person: Schema.String, workspace }),
  },
  (input) =>
    explained(
      Effect.gen(function* finding() {
        const w = yield* workspaceOf(input.workspace)
        const p = yield* findPerson(w, input.person)
        if (p === undefined) {
          return yield* fail(`No one "${input.person}" on ${w.domain}`)
        }
        const info = rec((yield* call(w.userToken, "users.info", { user: p.id })).user)
        const profile = rec(info.profile)
        const dm = [...(yield* conversations(w)).values()].find(
          (c) => c.kind === "dm" && c.user === p.id,
        )
        return {
          workspace: w.domain,
          ...personOf(info),
          ...(str(profile.status_text) !== "" && {
            status: `${str(profile.status_emoji)} ${str(profile.status_text)}`.trim(),
          }),
          ...(str(profile.phone) !== "" && { phone: str(profile.phone) }),
          ...(dm !== undefined && { dm: dm.id }),
        }
      }),
    ),
)

export const slackApp = defineApp<Watch | HostService | AsksService>({
  name: "slack",
  version: "2",
  instructions:
    "The user's Slack, in every workspace they connected (each through a Slack app of their own there, slack_connect). New messages in channels, DMs, group DMs and threads land as slack.message records in comms/slack within seconds (who, where, words, files, mention, link; facts.wakes on DMs and mentions from others). read, search, conversations, people and person look; download keeps a file as a blob. send posts as the user (a message, a thread reply, files), only words they approved on a card (approval makes the card: pass its ask whole) or gave word for word; react, edit, delete and mark act as them. With several workspaces, say which (workspace: its subdomain), or point at a message by its link or entity.",
  tools: [
    connect,
    connectAnswer,
    connectionStatus,
    disconnect,
    workspacesTool,
    conversationsTool,
    peopleTool,
    whoTool,
    read,
    search,
    download,
    sendTool,
    approval,
    react,
    edit,
    remove,
    mark,
    check,
  ],
  events: [Message, Heartbeat],
})
