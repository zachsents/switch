// The writer test's writer thread: its brain's parts, then served.
import { serveWrites } from "@switch/brain"

import { parts } from "./brain-writes.fixture.ts"

serveWrites(parts)
