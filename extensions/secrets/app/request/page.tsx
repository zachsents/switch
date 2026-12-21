// The page itself: the asker's brand, the request's heading and message, then a row for each field:
// its label and hint, whether it's saved (and when) or not yet, never its value, a box to type it
// in and its own Save, which seals just that value in this browser before it leaves. Any row can be
// saved again to replace what it holds.
import { Button } from "@ui-sdk/react/button"
import { Field, FieldDescription, FieldLabel } from "@ui-sdk/react/field"
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from "@ui-sdk/react/password-input"
import { Textarea } from "@ui-sdk/react/textarea"
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip"
import { useState } from "react"

import type { PageBrand, PageConfig, PageField, SendReply } from "../../src/request-config.ts"
import { ArrowUpRight, CircleCheck, Clock, Eye, EyeSlash, Lock, TriangleWarning } from "./icons.tsx"
import { seal } from "./seal.ts"

const BOX =
  "w-full rounded-row border border-hair bg-paper px-3 text-read text-ink outline-none focus-visible:border-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"

const Header = ({ brand }: { brand: PageBrand }) =>
  brand.name === "" && brand.logo === "" ? null : (
    <header className="mb-6 flex items-center gap-3">
      {brand.logo !== "" && (
        <img src={brand.logo} alt={brand.name === "" ? "Logo" : ""} className="h-8 w-auto" />
      )}
      {brand.name !== "" && (
        <span className="text-read font-semibold tracking-[0.01em] text-ink">{brand.name}</span>
      )}
    </header>
  )

/** A link's words: its host, or a mailto's address. */
const siteName = (site: string) => {
  const url = URL.parse(site)
  return url === null || url.host === "" ? site.replace(/^mailto:/u, "") : url.host
}

const Footer = ({ brand }: { brand: PageBrand }) =>
  brand.footer === "" && brand.site === "" ? null : (
    <footer className="mt-6 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-small text-ink2">
      {brand.footer !== "" && <span className="select-text">{brand.footer}</span>}
      {brand.site !== "" && (
        <a
          href={brand.site}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-ink2 underline underline-offset-2 hover:text-ink"
        >
          {brand.name === "" ? siteName(brand.site) : brand.name}
          <ArrowUpRight size={12} />
        </a>
      )}
    </footer>
  )

const Shell = ({ brand, children }: { brand: PageBrand; children: React.ReactNode }) => (
  <main className="mx-auto w-full max-w-[720px] px-4 pt-8 pb-12 sm:pt-16">
    <Header brand={brand} />
    {children}
    <Footer brand={brand} />
  </main>
)

const Card = ({ children }: { children: React.ReactNode }) => (
  <section className="rounded-card border border-hair bg-paper p-5 sm:p-7">{children}</section>
)

/** What a filled box shows in place of its value, which never comes back to the page. */
const DOTS = "\u2022".repeat(12)

const Secret = ({
  field,
  value,
  onValue,
}: {
  field: PageField
  value: string
  onValue: (v: string) => void
}) => {
  const [visible, setVisible] = useState(false)
  const typing = value !== ""
  // Shown only while it's being typed: an emptied box starts hidden again.
  if (!typing && visible) {
    setVisible(false)
  }
  const name = `${visible ? "Hide" : "Show"} what you typed for ${field.label}`
  return (
    <PasswordInput
      value={value}
      onValueChange={onValue}
      visible={visible && typing}
      onVisibleChange={setVisible}
      autoComplete="off"
      className="relative flex items-center"
    >
      <PasswordInputControl
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        placeholder={field.saved > 0 ? DOTS : ""}
        className={`${BOX} h-[44px] ${typing ? "pr-[48px]" : ""}`}
      />
      {typing && (
        <Tooltip>
          <TooltipTrigger
            render={<PasswordInputToggle aria-label={name} />}
            className="absolute right-px flex h-[42px] w-[44px] items-center justify-center rounded-r-[5px] text-ink2 outline-none hover:bg-wash hover:text-ink focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent"
          >
            {visible ? <EyeSlash /> : <Eye />}
          </TooltipTrigger>
          <TooltipContent
            side="top"
            sideOffset={6}
            className="rounded-chip bg-overlay px-2 py-1 text-small text-on-overlay"
          >
            {visible ? "Hide" : "Show"}
          </TooltipContent>
        </Tooltip>
      )}
    </PasswordInput>
  )
}

const Control = ({
  field,
  value,
  onValue,
}: {
  field: PageField
  value: string
  onValue: (v: string) => void
}) =>
  field.input === "text" ? (
    <Textarea
      value={value}
      onValueChange={onValue}
      autoResize
      placeholder={field.saved > 0 ? DOTS : ""}
      className={`${BOX} min-h-[44px] max-h-60 py-2.5`}
    />
  ) : (
    <Secret field={field} value={value} onValue={onValue} />
  )

const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })

type RowSaid =
  | { readonly ok: true; readonly at: number }
  | { readonly ok: false; readonly text: string }

const Status = ({ saved, said }: { saved: number; said: RowSaid | null }) => {
  if (said !== null && !said.ok) {
    return (
      <span role="alert" className="inline-flex items-center gap-1.5 text-small text-red">
        <TriangleWarning />
        {said.text}
      </span>
    )
  }
  if (said?.ok === true) {
    return (
      <span className="inline-flex items-center gap-1.5 text-small text-go">
        <CircleCheck />
        Saved just now
      </span>
    )
  }
  return saved > 0 ? (
    <span className="inline-flex items-center gap-1.5 text-small text-go">
      <CircleCheck />
      <span>
        Saved <span className="text-ink2">· updated {when(saved)}</span>
      </span>
    </span>
  ) : (
    <span className="text-small text-ink3">Not filled in yet</span>
  )
}

const isReply = (x: unknown): x is SendReply => typeof x === "object" && x !== null

const NO_CRYPTO =
  "This browser can't save this safely. Please try a newer Chrome, Safari, Edge or Firefox"

/** Seals one value in this browser and sends it; answers when it was saved, or why not. */
const send = async (cfg: PageConfig, id: string, value: string): Promise<RowSaid> => {
  let sealed: { enc: string; ct: string }
  try {
    sealed = await seal(cfg.key, cfg.binding, id, value.trim())
  } catch {
    return { ok: false, text: NO_CRYPTO }
  }
  try {
    const res = await fetch(location.href, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { [id]: sealed } }),
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    })
    const body: unknown = await res.json().catch(() => ({}))
    const reply = isReply(body) ? body : {}
    if (!res.ok) {
      return { ok: false, text: reply.error ?? "Not saved, please try again" }
    }
    return { ok: true, at: reply.saved?.[id] ?? Date.now() }
  } catch {
    return { ok: false, text: "Not saved: check your connection and try again" }
  }
}

const Row = ({ cfg, field }: { cfg: PageConfig; field: PageField }) => {
  const [value, setValue] = useState("")
  const [saved, setSaved] = useState(field.saved)
  const [said, setSaid] = useState<RowSaid | null>(null)
  const typed = value.trim() !== ""

  const save = async () => {
    if (!typed) {
      setSaid({ ok: false, text: "Type a value first" })
      return
    }
    const sent = value
    const done = await send(cfg, field.id, sent)
    setSaid(done)
    if (done.ok) {
      setValue((now) => (now === sent ? "" : now))
      setSaved(done.at)
    }
  }

  return (
    <li className="py-4 first:pt-0 last:pb-0">
      <Field
        name={field.id}
        className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]"
      >
        <div className="col-span-2 flex min-w-0 flex-col gap-0.5 sm:col-span-1 sm:pt-2.5">
          <FieldLabel className="text-ui font-semibold text-ink">
            {field.label}
            {field.optional && <span className="ml-1.5 font-normal text-ink3">Optional</span>}
          </FieldLabel>
          {field.help !== "" && (
            <FieldDescription className="text-small text-ink2 select-text">
              {field.help}
            </FieldDescription>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          <Control
            field={{ ...field, saved }}
            value={value}
            onValue={(v) => {
              setValue(v)
              setSaid(null)
            }}
          />
          <output aria-live="polite" className="block min-h-4">
            <FieldDescription className="m-0">
              <Status saved={saved} said={said} />
            </FieldDescription>
          </output>
        </div>
        <Button
          onClick={save}
          pendingAnnouncement={`Saving ${field.label}`}
          className={`flex h-[44px] min-w-[76px] items-center justify-center rounded-row border px-4 text-ui font-semibold outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent data-pending:opacity-70 ${
            typed
              ? "border-accent bg-accent text-on-accent hover:opacity-90"
              : "border-hair bg-paper text-ink hover:bg-wash"
          }`}
        >
          <span className="in-data-pending:hidden">
            Save<span className="sr-only"> {field.label}</span>
          </span>
          <span className="hidden in-data-pending:inline">
            Saving<span className="sr-only"> {field.label}</span>
          </span>
        </Button>
      </Field>
    </li>
  )
}

const ends = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })

const Form = ({ cfg }: { cfg: PageConfig }) => (
  <Card>
    <h1 className="m-0 text-title font-semibold text-balance text-ink">{cfg.title}</h1>
    {cfg.message !== "" && (
      <p className="mt-2 mb-0 text-read whitespace-pre-line text-ink2 select-text">{cfg.message}</p>
    )}
    <p className="mt-4 mb-0 flex items-start gap-1.5 text-small text-ink2">
      <Lock />
      <span className="pt-px">
        What you save is encrypted on this device and can&apos;t be read back on this page.
      </span>
    </p>
    <ul className="mt-5 mb-0 list-none divide-y divide-hair border-t border-hair p-0 pt-4">
      {cfg.fields.map((f) => (
        <Row key={f.id} cfg={cfg} field={f} />
      ))}
    </ul>
    <p className="mt-5 mb-0 flex items-center gap-1.5 border-t border-hair pt-4 text-small text-ink2">
      <Clock />
      Open until {ends(cfg.ends)}
    </p>
  </Card>
)

const Gone = ({ cfg }: { cfg: PageConfig }) => (
  <Card>
    <div className="flex flex-col gap-2">
      <h1 className="m-0 text-title font-semibold text-ink">
        {cfg.state === "closed" ? "This link is closed" : "Link not found"}
      </h1>
      {cfg.state === "closed" && cfg.title !== "" && (
        <p className="m-0 text-read text-ink2">{cfg.title}</p>
      )}
    </div>
  </Card>
)

export const Page = ({ cfg }: { cfg: PageConfig }) => (
  <Shell brand={cfg.brand}>{cfg.state === "open" ? <Form cfg={cfg} /> : <Gone cfg={cfg} />}</Shell>
)
