#!/bin/sh
# Bare addresses are found the same way on every surface: the iPhone's (Swift) against
# scripts/autolink-cases.json here; the desktop's (Rust) is its `cargo test autolink`, which reads
# the same file.
{
  set -eu
  cd "$(dirname "$0")/.."
  out=$(mktemp -d)
  trap 'rm -rf "$out"' EXIT
  # Top-level code runs only from a main.swift.
  cp scripts/autolink-cases.swift "$out/main.swift"
  swiftc -O -o "$out/cases" apps/iphone/Switchboard/Core/AutoLink.swift "$out/main.swift"
  "$out/cases" scripts/autolink-cases.json
  exit
}
