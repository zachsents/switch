// The brain's writer thread (the brain's writer.ts): every projection and command the core has,
// then the writes it's asked for, off the core's event loop.
import { serveWrites } from "@switch/brain"

import { brainParts } from "./server.ts"

serveWrites({
  projections: brainParts.flatMap((p) => p.projections),
  commands: brainParts.flatMap((p) => p.commands),
})
