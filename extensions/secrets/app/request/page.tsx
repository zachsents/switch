// The page itself: the asker's brand, the request's heading and message, a field for each secret
// still wanted, and one send that seals every filled one in this browser before it leaves.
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
  "w-full rounded-row border border-hair bg-paper px-3 text-read text-ink outline-none focus-visible:border-accent focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent"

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
  <main className="mx-auto w-full max-w-[520px] px-4 pt-8 pb-12 sm:pt-16">
    <Header brand={brand} />
    {children}
    <Footer brand={brand} />
  </main>
)

const Card = ({ children }: { children: React.ReactNode }) => (
  <section className="rounded-card border border-hair bg-paper p-5 sm:p-7">{children}</section>
)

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
  const name = `${visible ? "Hide" : "Show"} ${field.label}`
  return (
    <PasswordInput
      value={value}
      onValueChange={onValue}
      visible={visible}
      onVisibleChange={setVisible}
      autoComplete="off"
      className="relative flex items-center"
    >
      <PasswordInputControl
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        className={`${BOX} h-11 pr-11 font-mono`}
      />
      <Tooltip>
        <TooltipTrigger
          render={<PasswordInputToggle aria-label={name} />}
          className="absolute right-1 flex size-9 items-center justify-center rounded-row text-ink2 outline-none hover:bg-wash hover:text-ink focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent"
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
    </PasswordInput>
  )
}

const Got = () => (
  <div className="flex h-11 items-center gap-2 rounded-row border border-hair bg-wash px-3 text-ui text-go">
    <CircleCheck />
    <span>Received</span>
  </div>
)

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
      className={`${BOX} min-h-24 max-h-72 py-2.5`}
    />
  ) : (
    <Secret field={field} value={value} onValue={onValue} />
  )

const Row = ({
  field,
  value,
  onValue,
}: {
  field: PageField
  value: string
  onValue: (v: string) => void
}) => (
  <Field name={field.id} className="flex flex-col gap-1.5">
    <div className="flex items-baseline justify-between gap-3">
      <FieldLabel className="text-ui font-semibold text-ink">{field.label}</FieldLabel>
      {field.optional && !field.received && <span className="text-small text-ink3">Optional</span>}
    </div>
    {field.help !== "" && (
      <FieldDescription className="text-small text-ink2 select-text">{field.help}</FieldDescription>
    )}
    {field.received ? <Got /> : <Control field={field} value={value} onValue={onValue} />}
  </Field>
)

const ends = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })

const Meta = ({ until }: { until: number }) => (
  <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-small text-ink2">
    <span className="inline-flex items-center gap-1.5">
      <Lock />
      End-to-end encrypted
    </span>
    <span className="inline-flex items-center gap-1.5">
      <Clock />
      Open until {ends(until)}
    </span>
  </div>
)

const isReply = (x: unknown): x is SendReply => typeof x === "object" && x !== null

type Said = { readonly ok: boolean; readonly text: string } | null

const send = async (cfg: PageConfig, values: Readonly<Record<string, string>>) => {
  const fields: Record<string, { enc: string; ct: string }> = {}
  for (const [id, value] of Object.entries(values)) {
    fields[id] = await seal(cfg.key, cfg.binding, id, value.trim())
  }
  const res = await fetch(location.href, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  })
  const body: unknown = await res.json().catch(() => ({}))
  return { ok: res.ok, reply: isReply(body) ? body : {} }
}

const Form = ({ cfg }: { cfg: PageConfig }) => {
  const [values, setValues] = useState<Record<string, string>>({})
  const [got, setGot] = useState<ReadonlySet<string>>(
    () => new Set(cfg.fields.filter((f) => f.received).map((f) => f.id)),
  )
  const [said, setSaid] = useState<Said>(null)
  const [done, setDone] = useState(false)

  const fields = cfg.fields.map((f) => ({ ...f, received: got.has(f.id) }))

  const go = async () => {
    const filled = Object.fromEntries(
      Object.entries(values).filter(([id, v]) => v.trim() !== "" && !got.has(id)),
    )
    if (Object.keys(filled).length === 0) {
      setSaid({ ok: false, text: "Nothing to send" })
      return
    }
    setSaid(null)
    try {
      const { ok, reply } = await send(cfg, filled)
      if (!ok) {
        setSaid({ ok: false, text: reply.error ?? "Not sent, try again" })
        return
      }
      setValues({})
      const next = new Set(got)
      for (const id of Object.keys(filled)) {
        if (id !== "notes") {
          next.add(id)
        }
      }
      setGot(next)
      if (reply.closed === true) {
        setDone(true)
        return
      }
      setSaid({ ok: true, text: `Received: ${(reply.received ?? []).join(", ")}` })
    } catch {
      setSaid({
        ok: false,
        text: "This browser can't encrypt. Use a current Chrome, Safari, Edge or Firefox",
      })
    }
  }

  if (done) {
    return (
      <Card>
        <div className="flex flex-col items-center gap-3 py-6 text-center">
          <span className="text-go">
            <CircleCheck size={40} />
          </span>
          <h1
            tabIndex={-1}
            ref={(el) => {
              el?.focus()
            }}
            className="text-title font-semibold text-ink outline-none"
          >
            All received
          </h1>
          <p className="m-0 text-read text-ink2">{cfg.title}</p>
        </div>
      </Card>
    )
  }

  return (
    <Card>
      <h1 className="m-0 text-title font-semibold text-balance text-ink">{cfg.title}</h1>
      {cfg.message !== "" && (
        <p className="mt-2 mb-0 text-read whitespace-pre-line text-ink2 select-text">
          {cfg.message}
        </p>
      )}
      <form
        className="mt-6 flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault()
        }}
      >
        {fields.map((f) => (
          <Row
            key={f.id}
            field={f}
            value={values[f.id] ?? ""}
            onValue={(v) => {
              setValues((was) => ({ ...was, [f.id]: v }))
            }}
          />
        ))}
        <Button
          onClick={go}
          pendingAnnouncement="Sending"
          className="mt-1 flex h-11 w-full items-center justify-center gap-2 rounded-row bg-accent text-read font-semibold text-on-accent outline-none hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-40 data-pending:opacity-70"
        >
          <span className="in-data-pending:hidden">Send</span>
          <span className="hidden in-data-pending:inline">Sending</span>
        </Button>
      </form>
      <output aria-live="polite" className="mt-3 block empty:mt-0">
        {said !== null && (
          <span
            className={`inline-flex items-center gap-1.5 text-ui ${said.ok ? "text-go" : "text-red"}`}
          >
            {said.ok ? <CircleCheck /> : <TriangleWarning />}
            {said.text}
          </span>
        )}
      </output>
      <Meta until={cfg.ends} />
    </Card>
  )
}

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
