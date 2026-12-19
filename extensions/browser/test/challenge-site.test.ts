// browser_challenge given its site as an address (https://cloud.digitalocean.com, as a caller wrote
// it Dec 19) compared it to the tab's host and threw, and the throw came back only as "An error
// occurred in Effect.tryPromise". The site is taken as a host either way, and what the challenge
// throws comes back as its own words: the caller's mistakes as refusals saying how to fix them.
import { expect, test } from "bun:test"
import { Rejected } from "switch-ext-kit"

import { CallerError, failureOf } from "../src/caller-error.ts"
import { siteHost } from "../src/challenge.ts"

test("a site is its host, given as one or as its address", () => {
  expect(siteHost("https://cloud.digitalocean.com")).toBe("cloud.digitalocean.com")
  expect(siteHost("https://cloud.digitalocean.com/login?x=1")).toBe("cloud.digitalocean.com")
  expect(siteHost("Cloud.DigitalOcean.com")).toBe("cloud.digitalocean.com")
  expect(siteHost("cloud.digitalocean.com/login")).toBe("cloud.digitalocean.com")
  expect(() => siteHost("http://cloud.digitalocean.com")).toThrow(CallerError)
})

test("what a challenge throws keeps its words", () => {
  const refused = failureOf(new CallerError("The page shows no verification code field to answer"))
  expect(refused instanceof Rejected ? refused.reason : "").toContain("no verification code field")
  expect(failureOf(new Error("Chrome made no isolated world")).message).toBe(
    "Chrome made no isolated world",
  )
})
