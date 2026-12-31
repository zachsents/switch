export { brainApp, widgetOf, WidgetGiven } from "./brain.ts"
export { extensionFailingConfig, fails } from "./failing.ts"
export { agentRoute, Gateway, inProcess, SPEAKS, stdio, toolLines, widgetRoute } from "./gateway.ts"
export type {
  Agent,
  Guard,
  Listed,
  Outbound,
  Pace,
  Paced,
  PictureReader,
  Plug,
  ExtensionConnections,
  Sent,
  SideAnswer,
  SideAsk,
} from "./gateway.ts"
export { listingConfig } from "./listing.ts"
export { Activity, makeIphone } from "./iphone/app.ts"
export type { IphoneOptions, Note } from "./iphone/app.ts"
export { plotIn } from "./jot/plot.ts"
export { AnswerWidget, JotActed, JotAsked, jotConfig, JotFaulted } from "./jot/records.ts"
export { inboxApp } from "./inbox/app.ts"
export { ContactOwners, ownerOf } from "./inbox/owners.ts"
export { clipWords, notificationText, plainText } from "./plain.ts"
export { Preview } from "./preview.ts"
export { peopleFor } from "./inbox/contacts.ts"
export type { Person } from "./inbox/contacts.ts"
export { messagesIn, mine, saidWith } from "./inbox/people.ts"
export { Pages, passkeyToken } from "./pages/pages.ts"
export { pagesConfig } from "./pages/records.ts"
export { pagesRoute } from "./pages/serve.ts"
