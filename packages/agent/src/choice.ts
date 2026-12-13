const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** A call's tool as the agent named it: through the gateway's `call_tool`, or an MCP tool's own name. */
const toolOf = (name: string, input: unknown) => {
  if (name.endsWith("call_tool")) {
    return isRecord(input) && typeof input.name === "string" ? input.name : ""
  }
  return name.split("__").at(-1) ?? name
}

/**
 * The calls that end a turn on an explicit choice: saying something, reacting, putting up an item,
 * showing something in the chat, or choosing nothing. His words: "I want things said to me to be
 * explicit … if it literally doesn't do anything, it has to use the explicit `do nothing` tool call.
 * Otherwise it gets an automatic error back to it."
 */
const CHOICES = new Set([
  "autonomy_say",
  "autonomy_nothing",
  "brain_react",
  "autonomy_action_item",
  "brain_show_widget",
])

/** Whether a call is an explicit choice to end on (agent-made UI shown in the chat counts too). */
export const choosesEnd = (name: string, input: unknown) => {
  const tool = toolOf(name, input)
  return CHOICES.has(tool) || tool.endsWith("_show")
}

/** The error back to a turn that ended without an explicit choice. */
export const UNCHOSEN =
  "You ended this turn without an explicit choice. End it on one: say what the user should hear (say), react to their message, put up an item, or call nothing if there's nothing for them."

/** The error back to a turn answering the user's words that ended on plain text without a choice. */
export const UNSAID =
  "Your last words reached no one: plain text isn't shown to the user. To answer them, call say with those words now; otherwise react, put up an item, or call nothing."

/** The error back to a turn that ended on a say the reply check refused, with nothing said since. */
export const UNSENT =
  "Your reply never reached the user: the check sent it back and nothing went since. Send it now with say: address what the check said, or say plainly in it why not. They are waiting on an answer."

/** What a call said to the user, if it said anything. */
export const posted = (name: string, input: unknown) => {
  if (toolOf(name, input) !== "autonomy_say" || !isRecord(input)) {
    return ""
  }
  const args = isRecord(input.arguments) ? input.arguments : input
  return typeof args.text === "string" ? args.text : ""
}
