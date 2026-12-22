Jot: UI in a few lines. One element a line, two spaces of indent nest, nothing closes. `data` holds what it reads.

```
col gap:3
  title "Filament this week"
  row
    input #find kind:search placeholder:"Find a spool" grow
    caption "{@rows} spools" fmt:count
  table @rows filter:#find
    column "Spool" ^name
    column "Left, g" ^grams fmt:int align:end
  bars @rows x:name y:grams suffix:" g" h:[160px]
  row align:end
    button "Remind me" !remind
    button "Order more" tone:accent ?order
```

On a line: `"words"` (a second string is the subtitle; `{#id}`, `{^field}`, `{@name}` and small math fill in; inline Markdown). `#id` state that keeps its last value on every device; `=value` its default. `@name` reads `data` (`@line.label`): a container (list, table, col, row, wrap, grid, a chart) repeats its children for each row, a value element shows it. `^field` a field of the row. `a | b | c` options, `0..10` a range. `key:value` a prop or style, `w:[360px]` an exact value, a bare word a flag. `:checked tone:accent` applies in that state. `when:^x` and `unless:^x` show or hide any element; `or:"None"` stands in for an empty value; `tip:"…"` adds a tooltip.
`+trait` adds a behavior to a list: `+sortable +roving +typeahead +select +multiselect +swipe +editable +stick`, `+transfer group:board` between lists.
Style: `tone:` neutral accent positive warning danger info muted. `size:` xs sm md lg xl 2xl. `variant:` solid soft outline ghost. `gap pad w h` in 4 px steps. `align:` start center end between. Flags `grow mono center truncate strike`. `fmt:` usd (any currency) pct int compact 0 to 9 (decimals) mmss date time short count plural:thread, with `prefix:` and `suffix:`.

Parts. Layout: col row grid (`cols:2` or `min:220`) wrap stack section card tabs (with `tab "Name"`) split scroll divider spacer. Words: text title heading caption badge icon avatar image link code markdown diff kv (with `item "Label" "value"`) stat. Controls: button switch checkbox slider segmented select radio checks toggles input textarea number date time color rating file tokens combobox, each with its label as its words, or in a `field "Email" "why"` (`required`, `kind:email`), which a `!submit` button waits on. Lists: list item table (with `column`) tree timeline (with `event`) pagination. Over: dialog alert drawer popover menu tooltip (opened by `trigger:"…"` or a button's `toggles:#id`) accordion collapsible carousel stepper toast. Charts: bars lines area scatter donut histogram sparkline heatmap (a day a square), from rows (`x: y: color:`) or wide (`labels:@days series:@series`), with `stack horizontal labels limit:90 max:100`. Meters: meter progress. Switch's: status (a line with `mark: detail: values: progress: ends:`), mark (running needs ringing stop warn conflict done), timer (`left: elapsed: running: asof:` or `ends:`), feed (a camera), model (`src:` a GLB or STL), gallery (`slider` for a sequence), swatch, empty, `widget src:app/name input:@x` (another widget, live).

What's pressed: `!action` comes to you as a message with its row and the state. `?action` waits for you: answer it with answer_widget. A change you can make in the widget needs no action: `toggles:#id`, `inc:#n`, `href:`, `copy:`. A control on a row's field (`checkbox ^done ^label`) keeps what's set in that row, on every device.

A block is a fence under its element, for what the parts can't say:
- `chart @rows h:[200px]` with ```vega-lite: strict JSON, no `data`, `width` or `height`.
- `canvas h:[200px]` (or `ratio:1`) with ```js. It has only these. When: `frame(t => …)` (seconds), `still(() => …)` for what doesn't move, `pointer(p => …)` (`p.type p.x p.y`), `on`, `state`, `set`. Values, not calls: `w`, `h`, `mouse.x mouse.y mouse.down`. Drawing: `rect(x, y, w, h, color, radius)`, `circle(x, y, r, color, strokeWidth)` (filled without one), `line(x1, y1, x2, y2, color, width)`, `path([[x, y], …], color, width)` (a smooth stroke), `shape([[x, y], …], color)` or `shape("M0 0 L9 9 Z", color)`, `text(words, x, y, color, size, "center")`. Where the color goes you can give options: `{ fill, stroke, width, alpha }`, or `{ color, width, alpha }` for a line, path or text. `linear(x0, y0, x1, y1, [color, color])`, `radial(x, y, r, [color, color])`, `save restore translate rotate scale alpha clear dots grid hsl`. Colors by name (`"accent"`, `"fg"`, `"line"`) or CSS. There's no `ctx`, `document`, `fill()` or `arc`.
- ```js alone: `state`, `set(id, v)`, `push`, `on("action", e => …)`, `derive(id, s => …)`, `every(ms, fn)`, `after(ms, fn)`. No network, DOM, timers of its own or `Intl` (use `fmt:`). It runs again each time the widget's opened, `state` as it was left: `set("n", state.n ?? 1)`.
- `shader h:[200px]` with ```wgsl: `fn frag(uv: vec2f) -> vec4f`, `u.time u.mouse u.res`, each numeric #id as `u.id`, helpers `centered(uv)` and `palette(t: f32)` alone. Types are strict: `f32(i)`, `2.0`; no ternary, no `mod()`; never name a value `active filter target type set get pass move`.
- `image`, ```html (no scripts) and ```css (this widget's) as needed. A block that fails comes back to you with its line: fix only it, with fix_widget.

In Switch: it's drawn in the app's own look, on the chat's background, at its width (about 400 px on a phone). No outer card, no page width, no colors of your own but a tone or data's, no title that says what your message says. Prefer parts to blocks, one thing at a time, and put rows in `data`, never in the Jot. Images are `sha256:…` blobs or https.
