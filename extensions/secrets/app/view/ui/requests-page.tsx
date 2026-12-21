// The secret requests: each one's title, brand, state and end, its link to copy while open, and
// which fields have come (by label, never a value). Closing one is the extension's request_close,
// the same call the agent makes.
import { useMutation, useSuspenseQuery } from "@tanstack/react-query"
import { Button } from "@ui-sdk/react/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip"

import { CircleCheck, CircleDashed, Copy } from "../../request/icons.tsx"
import type { RequestRow } from "../../shared/rpc.ts"
import { when } from "../format.ts"
import { closeRequestMutation, copyTextMutation } from "../mutations.ts"
import { requestsQuery } from "../queries.ts"
import { Stop } from "./marks.tsx"
import { Section } from "./parts.tsx"

const STATE: Record<string, string> = {
  open: "Open",
  complete: "Complete",
  expired: "Expired",
  closed: "Closed",
}

const optional = (yes: boolean) => (yes ? "Optional" : "")

const Request = ({ r }: { r: RequestRow }) => {
  const close = useMutation(closeRequestMutation)
  const copy = useMutation(copyTextMutation)
  const got = r.fields.filter((f) => f.received !== false).length
  return (
    <li className="hairline-b last:after:hidden">
      <div className="flex min-h-line items-center gap-3 px-inset py-1.5">
        <span className="selectable min-w-0 flex-1 truncate text-ui font-semibold text-ink">
          {r.title}
        </span>
        {r.brand !== "" && (
          <span className="flex-none truncate text-small text-ink2">{r.brand}</span>
        )}
        <span className="flex-none font-mono text-data text-ink3">
          {got}/{r.fields.length}
        </span>
        <span className="w-[150px] flex-none text-right font-mono text-data text-ink3">
          {r.state === "open"
            ? when(Date.parse(r.expires))
            : `${STATE[r.state] ?? r.state} ${when(Date.parse(r.closed ?? r.expires))}`}
        </span>
        {r.link !== undefined && (
          <span className="flex flex-none items-center gap-1">
            <Tooltip delay={0}>
              <TooltipTrigger
                render={<Button />}
                aria-label="Copy link"
                className="key px-1.5"
                onClick={() => {
                  copy.mutate(r.link ?? "")
                }}
              >
                <Copy />
              </TooltipTrigger>
              <TooltipContent
                side="bottom"
                sideOffset={6}
                className="rounded-chip bg-overlay px-2 py-1 text-small text-ink shadow-float"
              >
                Copy link
              </TooltipContent>
            </Tooltip>
            <Button
              className="key"
              disabled={close.isPending}
              onClick={() => {
                close.mutate(r.id)
              }}
            >
              Close
            </Button>
          </span>
        )}
      </div>
      {close.error && (
        <div className="flex items-center gap-2 px-inset pb-1.5 text-small text-ink">
          <Stop size={12} />
          <span className="min-w-0 flex-1 truncate">{close.error.message}</span>
        </div>
      )}
      <ul className="m-0 list-none px-0 pb-2">
        {r.fields.map((f) => (
          <li
            key={`${f.label}-${f.item}`}
            className="flex h-7 items-center gap-2.5 pr-inset pl-[calc(var(--spacing-inset)+4px)] text-small"
          >
            <span className={f.received === false ? "text-ink3" : "text-go-top"}>
              {f.received === false ? <CircleDashed size={14} /> : <CircleCheck size={14} />}
            </span>
            <span className="min-w-0 flex-1 truncate text-ink">{f.label}</span>
            <span className="flex-none truncate font-mono text-data text-ink3">{f.item}</span>
            <span className="w-[150px] flex-none text-right font-mono text-data text-ink3">
              {f.received === false ? optional(f.optional) : when(Date.parse(f.received))}
            </span>
          </li>
        ))}
      </ul>
    </li>
  )
}

export const RequestsPage = () => {
  const { data: all } = useSuspenseQuery(requestsQuery)
  const open = all.filter((r) => r.state === "open")
  const done = all.filter((r) => r.state !== "open")
  return (
    <article className="min-h-full bg-paper">
      {all.length === 0 && (
        <Section label="Requests">
          <li className="flex h-line items-center px-inset text-ui text-ink3">Nothing</li>
        </Section>
      )}
      {open.length > 0 && (
        <Section label="Open" count={open.length}>
          {open.map((r) => (
            <Request key={r.id} r={r} />
          ))}
        </Section>
      )}
      {done.length > 0 && (
        <Section label="Closed" count={done.length}>
          {done.map((r) => (
            <Request key={r.id} r={r} />
          ))}
        </Section>
      )}
    </article>
  )
}
