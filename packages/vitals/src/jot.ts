// The vitals widget in Jot, beside its page (page.ts): the machine's name on a black plate and three
// meters, its picture, and memory's three meters with a battery's or the CPU's temperature under
// them. The meters' names, figures and scales are the page's own (view.ts).
import type { Picture } from "./drawing.ts"

/** Swap counts as high from here, as in view.ts. */
const SWAP_HIGH_GB = 6

/** `text` inside a Jot string. */
const quoted = (text: string) =>
  `"${text.replaceAll(/\s+/gu, " ").replaceAll(/["\\]/gu, String.raw`\$&`)}"`
/** The same where Jot reads what's in braces as a value. */
const worded = (text: string) => quoted(text.replaceAll("{", '{"{"}'))

const indented = (text: string, by: string) =>
  text
    .split("\n")
    .map((line) => `${by}${line}`)
    .join("\n")

/** The widget's Jot for a machine named `name`, drawn as `picture`, with or without a fourth meter on
 * the right. Its picture's canvas is as high as the page's picture is, beside three meters or four. */
export const vitalsJot = (name: string, picture: Picture, fourth: boolean) => `
grid cols:[28fr_44fr_28fr] gap:0
  col gap:2.4
    badge ${worded(name)} w:[fit-content]
    meter @cpu max:100 "CPU" segments:20 fmt:int suffix:% alert:@alerting.cpu
    meter @load max:@cores "Load" segments:20 fmt:short alert:@alerting.load
    meter 100 - @diskUsedPct max:100 "Disk free" segments:20 figure:@diskFreeGb fmt:short suffix:GB alert:@alerting.disk
  canvas ratio:${fourth ? 1.326 : 1.397} label:${quoted(name)}
    \`\`\`js
${indented(picture.script, "    ")}
    \`\`\`
  col gap:2.4
    meter @memoryPct max:100 "Memory" segments:20 fmt:int suffix:% alert:@alerting.memory
    meter @pressure normal | warn | critical "Pressure" segments:3 alert:@alerting.pressure
    meter @swapGb max:${SWAP_HIGH_GB} "Swap" segments:20 fmt:short suffix:GB alert:@alerting.swap
    meter @battery.pct max:100 "Battery" segments:20 suffix:% alert:@alerting.battery when:@battery
    meter @temp.c max:@temp.critC "Temp" segments:20 fmt:int suffix:°C alert:@alerting.temp when:@temp
`
