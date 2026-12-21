// The digest of what a request's page is built from (app/request, its config and the shape it's
// given), kept beside the build so a test notices a page changed without building it again.
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"

export const pageSource = (root: string) => {
  const files = [
    ...readdirSync(path.join(root, "app", "request")).map((f) => path.join("app", "request", f)),
    "vite.request.config.ts",
    path.join("src", "request-config.ts"),
  ].toSorted()
  const hash = createHash("sha256")
  for (const f of files) {
    hash
      .update(f)
      .update("\0")
      .update(readFileSync(path.join(root, f)))
      .update("\0")
  }
  return hash.digest("hex")
}
