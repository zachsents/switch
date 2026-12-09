// On a Mac, what keeps an agent from booting an iPhone simulator while the Mac is busy, however it
// asks: PATH stand-ins for `xcrun` and `xcodebuild`, first on every turn's PATH and sourced before
// each shell command, so a script deep down (an old checkout's, a harness's) goes through them too.
// A call that would boot one (`simctl boot`, `simctl bootstatus -b`, `xcodebuild test` against a
// simulator that isn't up) runs only once scripts/sim-gate.sh says the Mac has eased, else exits 75
// at once, and none boots while the shared one is shut down for overloading the Mac (its
// \`tripped\`); scripts/simulator.sh waits on the same gate before it boots. Scripts get them too. The reverse too: a `cargo`
// stand-in holds a release build back while a simulator is up, waiting for it to go down (10 min at
// most, then 75), since the two together don't fit a Mac's memory.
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
    # Shut down for overloading the Mac (scripts/simulator.sh's watcher): only its \`up\` boots it
    # again, past the gate. A harness's walks each booted it again here for 26 min on Dec 9.
    tripped=\${SWITCH_DIR:-$HOME/.switch}/simulator/tripped
    if [ -f "$tripped" ]; then
      echo "simulator: it was shut down for overloading this Mac ($(cut -d' ' -f3- "$tripped")). Don't boot it here: come back in a later turn (a watch), and boot it only with scripts/simulator.sh up." >&2
      exit 75
    fi
    sh "$here/sim-gate.sh" 0 || exit 75
  fi
fi
exec "$name" "$@"
`

// Release builds wait while a simulator is up (its launchd_sim runs).
const cargoStandIn = (dir: string) => `#!/bin/sh
# Put first on PATH on a Mac (packages/core/src/sim-gate.ts): a release build waits while a
# simulator is up.
here=${shq(dir)}
PATH=$(printf '%s' "$PATH" | tr ':' '\\n' | grep -vxF "$here" | paste -sd: -)
export PATH
command -v cargo > /dev/null 2>&1 || [ ! -x "$HOME/.cargo/bin/cargo" ] || PATH="$PATH:$HOME/.cargo/bin"
release=
case " $* " in *" --profile release "*) release=1 ;; esac
for arg in "$@"; do
  case "$arg" in
    --release | -r | --profile=release | install) release=1 ;;
    clean | metadata | tree | pkgid | locate-project | fmt) release= ; break ;;
  esac
done
up() { ps -axo comm= 2> /dev/null | grep -q 'launchd_sim$'; }
if [ -n "$release" ] && up; then
  wait_s=\${SWITCH_HEAVY_WAIT:-600}
  waited=0
  echo "cargo: an iPhone simulator is up; this release build waits for it to go down, $((wait_s / 60)) min at most." >&2
  while up; do
    if [ "$waited" -ge "$wait_s" ]; then
      echo "cargo: the simulator stayed up, so this release build didn't start (both don't fit in memory). Don't retry now: come back in a later turn (a watch)." >&2
      exit 75
    fi
    sleep 15
    waited=$((waited + 15))
  done
fi
exec cargo "$@"
`

const write = (file: string, text: string) => {
  if (!existsSync(file) || readFileSync(file, "utf-8") !== text) {
    const partial = `${file}.new`
    writeFileSync(partial, text)
    chmodSync(partial, 0o755)
    renameSync(partial, file)
  }
}

/**
 * Writes the stand-ins into `dir` and returns it, to put first on PATH; `cargo`'s only with
 * `cargo` (where builds are kept off, the kit's stand-in refusing them takes its place).
 */
export const simGate = (dir: string, cargo: boolean): string => {
  mkdirSync(dir, { recursive: true })
  write(path.join(dir, "sim-gate.sh"), gate)
  const script = standIn(dir)
  for (const name of ["xcrun", "xcodebuild"]) {
    write(path.join(dir, name), script)
  }
  if (cargo) {
    write(path.join(dir, "cargo"), cargoStandIn(dir))
  }
  return dir
}
