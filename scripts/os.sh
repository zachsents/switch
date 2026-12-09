# What ship.sh, backup.sh and restore.sh do differently on a Mac and on Linux, sourced by each from
# beside it (a release's folder, or scripts/). Plain sh; sets nothing but these functions and LOGS.
#   conf <key>             a key of ~/.switch/deploy.json ($S), "" when it has none
#   lk <secs|-> <file> …   runs the rest holding <file> locked: waiting up to secs (0: not at all), or
#                          as long as it takes (-); the lock file stays
#   behind …               at a priority below the core's (utility QoS; nice), every core still
#   background …           at background priority (CPU and disk)
#   uncached in|out <file> a whole file streamed past the file cache (stdout, or from stdin)
#   size <file>            bytes, 0 when it isn't there
#   memory                 the machine's memory, in bytes
#   dev <path>             the device a path is on
#   days_ago <n>           the date n days back, as YYYYMMDD
#   weeks_ago <n>          the ISO week n weeks back, as YYYYWW
#   week_of <YYYYMMDD>     its ISO week, as YYYYWW
#   clone <from> <to>      a copy that shares the file's blocks when the disk can (APFS, btrfs, XFS)
#   free_port              a free TCP port on 127.0.0.1
#   tailscale_cli          the Tailscale CLI's path
#   tailnet_self           this machine's DNS name on its tailnet, without the last dot
OS=$(uname -s)
case $OS in
  Darwin) LOGS=$HOME/Library/Logs/switch ;;
  *) LOGS=${XDG_STATE_HOME:-$HOME/.local/state}/switch/logs ;;
esac

json_key() {
  python3 -c 'import json, sys
try:
    v = json.load(open(sys.argv[1])).get(sys.argv[2])
except Exception:
    v = None
print("" if v is None else v)' "$1" "$2" 2>/dev/null || true
}

conf() {
  if [ "$OS" = Darwin ]; then
    plutil -extract "$1" raw -o - "$S/deploy.json" 2>/dev/null || true
  else
    json_key "$S/deploy.json" "$1"
  fi
}

lk() {
  t=$1 f=$2
  shift 2
  if [ "$OS" = Darwin ]; then
    if [ "$t" = - ]; then lockf -k "$f" "$@"; else lockf -t "$t" "$f" "$@"; fi
  else
    # -o: what the command starts in the background (a ship's lanes) doesn't hold the lock after it.
    case $t in
      -) flock -o "$f" "$@" ;;
      0) flock -n -o "$f" "$@" ;;
      *) flock -w "$t" -o "$f" "$@" ;;
    esac
  fi
}

behind() {
  if [ "$OS" = Darwin ]; then /usr/sbin/taskpolicy -c utility "$@"; else nice -n 10 "$@"; fi
}

background() {
  if [ "$OS" = Darwin ]; then /usr/sbin/taskpolicy -b "$@"; else nice -n 19 ionice -c 3 "$@"; fi
}

# A clone or copy of the brain is a file of its own in the cache, so reading one of brain size
# through it (a backup's compress, its test, a copy) fills memory with a second brain and pushes the
# live one's pages out, right as a new core warms after a swap: the core's next writes then read
# them back from a disk the copy saturates, and stalled it for seconds (84 s once). On a Mac,
# F_NOCACHE. On Linux, a read is O_DIRECT, which leaves the cache as it was: dd's nocache drops what
# it read, and the live brain read that way (the canary's copy, the swap's backup) was pushed out
# of memory whole, so every core after a swap started on a cold disk (a 0.2 s read took 10-20 s).
# A write is O_DIRECT as well (below). A pipeline of it runs under pipefail, so a
# reader cut short fails the step, not a short backup.
uncached() {
  if [ "$OS" = Darwin ]; then
    perl -e 'my ($d, $p) = @ARGV; open(my $f, $d eq "in" ? "<" : ">", $p) or die "$p: $!\n";
      fcntl($f, 48, 1) or die "F_NOCACHE $p: $!\n"; binmode $f; binmode STDIN; binmode STDOUT;
      my ($i, $o) = $d eq "in" ? ($f, \*STDOUT) : (\*STDIN, $f);
      while (1) { my $n = sysread($i, my $b, 1 << 20); defined $n or die "read $p: $!\n"; last if !$n;
        for (my $at = 0; $at < $n;) { my $w = syswrite($o, $b, $n - $at, $at); defined $w or die "write $p: $!\n"; $at += $w } }
      close($f) or die "close $p: $!\n";' "$@"
  elif [ "$1" = in ]; then
    # A filesystem without O_DIRECT (tmpfs) keeps no cache of its own to spare: read as it is.
    python3 -c 'import mmap, os, sys
try:
    f = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECT)
except OSError:
    f = os.open(sys.argv[1], os.O_RDONLY)
b = mmap.mmap(-1, 1 << 22)
while True:
    n = os.readv(f, [b])
    if not n:
        break
    v = memoryview(b)[:n]
    while v:
        v = v[os.write(1, v):]' "$2"
  else
    # O_DIRECT too: a buffered write of brain size (dd dropping it after) piled up dirty pages
    # faster than the disk took them, and the core's own small writes queued behind their writeback
    # and the journal, its thread held in the kernel for 1-6 s at a time (every canary's clone).
    # The tail, short of a block, goes in whole and is cut back to its length.
    python3 -c 'import mmap, os, sys
B = 1 << 22
try:
    f = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_DIRECT, 0o644)
except OSError:
    f = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
b = mmap.mmap(-1, B)
v = memoryview(b)
total = 0
while True:
    n = 0
    while n < B:
        r = os.readv(0, [v[n:]])
        if not r:
            break
        n += r
    if n == 0:
        break
    w = 4096 * -(-n // 4096)
    if w > n:
        v[n:w] = bytes(w - n)
    at = 0
    while at < w:
        at += os.write(f, v[at:w])
    total += n
    if n < B:
        break
os.ftruncate(f, total)
os.fsync(f)
os.close(f)' "$2"
  fi
}

size() {
  if [ "$OS" = Darwin ]; then stat -f %z "$1" 2>/dev/null || echo 0; else stat -c %s "$1" 2>/dev/null || echo 0; fi
}

memory() {
  if [ "$OS" = Darwin ]; then sysctl -n hw.memsize; else awk '/^MemTotal:/ { print $2 * 1024 }' /proc/meminfo; fi
}

dev() {
  if [ "$OS" = Darwin ]; then stat -f %d "$1"; else stat -c %d "$1"; fi
}

days_ago() {
  if [ "$OS" = Darwin ]; then date -v-"$1"d +%Y%m%d; else date -d "$1 days ago" +%Y%m%d; fi
}

weeks_ago() {
  if [ "$OS" = Darwin ]; then date -v-"$1"w +%G%V; else date -d "$1 weeks ago" +%G%V; fi
}

week_of() {
  if [ "$OS" = Darwin ]; then date -j -f %Y%m%d "$1" +%G%V 2>/dev/null; else date -d "$1" +%G%V 2>/dev/null; fi
}

clone() {
  if [ "$OS" = Darwin ]; then cp -c "$1" "$2"; else cp --reflink=auto "$1" "$2"; fi
}

free_port() {
  python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'
}

tailscale_cli() {
  for t in /Applications/Tailscale.app/Contents/MacOS/Tailscale /usr/local/bin/tailscale /opt/homebrew/bin/tailscale /usr/bin/tailscale; do
    [ -x "$t" ] && { echo "$t"; return 0; }
  done
  echo tailscale
}

tailnet_self() {
  "$(tailscale_cli)" status --self --json | python3 -c 'import json, sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))'
}
