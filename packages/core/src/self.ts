// This program, to run it again: the compiled `switch` (its entry inside it, under `/$bunfs/` on
// macOS and Linux, `B:/~BUN/` on Windows), or bun with main.ts.
export const compiled = Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/")
export const self = compiled ? [process.execPath] : [process.execPath, Bun.main]
