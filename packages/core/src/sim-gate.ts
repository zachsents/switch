// On a Mac, what keeps an agent from booting an iPhone simulator while the Mac is busy, however it
// asks: PATH stand-ins for `xcrun` and `xcodebuild`, first on every turn's PATH and sourced before
// each shell command, so a script deep down (an old checkout's, a harness's) goes through them too.
// A call that would boot one (`simctl boot`, `simctl bootstatus -b`, `xcodebuild test` against a
// simulator that isn't up) runs only once scripts/sim-gate.sh says the Mac has eased, else exits 75
// at once; scripts/simulator.sh waits on the same gate before it boots.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import gate from "../../../scripts/sim-gate.sh" with { type: "text" }

const shq = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

const standIn = (dir: string) => `#!/bin/sh
# Put first on PATH on a Mac (packages/core/src/sim-gate.ts): a simulator boots only once the Mac
# has eased.
here=${shq(dir)}
name=\${0##*/}
PATH=$(printf '%s' "$PATH" | tr ':' '\\n' | grep -vxF "$here" | paste -sd: -)
export PATH
tool=$name
[ "$name" = xcrun ] && tool=\${1:-}
boots=
target=
case "$tool" in
  simctl)
    case "\${2:-}" in
      boot) boots=1 ;;
      bootstatus) case " $* " in *" -b "*) boots=1 ;; esac ;;
    esac
    target=\${3:-}
    ;;
  xcodebuild)
    for arg in "$@"; do
      case "$arg" in
        test | test-without-building | -xctestrun) boots=1 ;;
        *platform=macOS*) target=mac ;;
        *id=*) target=\${arg#*id=}; target=\${target%%,*} ;;
      esac
    done
    [ "$target" != mac ] || boots=
    ;;
esac
if [ -n "$boots" ]; then
  # One that's up already boots nothing more.
  if [ -z "$target" ] || ! xcrun simctl list devices booted 2> /dev/null | grep -qF "($target)"; then
    sh "$here/sim-gate.sh" 0 || exit 75
  fi
fi
exec "$name" "$@"
`

const write = (file: string, text: string) => {
  if (!existsSync(file) || readFileSync(file, "utf-8") !== text) {
    const partial = `${file}.new`
    writeFileSync(partial, text)
    chmodSync(partial, 0o755)
    renameSync(partial, file)
  }
}

/** Writes the stand-ins into `dir` and returns it, to put first on PATH. */
export const simGate = (dir: string): string => {
  mkdirSync(dir, { recursive: true })
  write(path.join(dir, "sim-gate.sh"), gate)
  const script = standIn(dir)
  for (const name of ["xcrun", "xcodebuild"]) {
    write(path.join(dir, name), script)
  }
  return dir
}
