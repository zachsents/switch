#!/bin/sh
# Lines show as they were written on every surface, each against scripts/line-cases.json: pages'
# (TypeScript) and the iPhone's (Swift) here; the desktop's (Rust) is its `cargo test lines`, which
# reads the same file.
{
  set -eu
  cd "$(dirname "$0")/.."
  (cd packages/gateway && bun test src/pages/lines.test.ts)
  out=$(mktemp -d)
  trap 'rm -rf "$out"' EXIT
  # Top-level code runs only from a main.swift.
  cp scripts/line-cases.swift "$out/main.swift"
  swiftc -swift-version 6 -O -o "$out/cases" apps/iphone/Switchboard/Views/Blocks.swift "$out/main.swift"
  "$out/cases" scripts/line-cases.json
  exit
}
