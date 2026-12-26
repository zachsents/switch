# What ship.sh, backup.sh and restore.sh do differently on a Mac and on Linux, sourced by each from
# beside it (a release's folder, or scripts/). Plain sh; sets nothing but these functions and LOGS.
#   conf <key>             a key of ~/.switch/deploy.json ($S), "" when it has none
#   lk <secs|-> <file> …   runs the rest holding <file> locked: waiting up to secs (0: not at all), or
#                          as long as it takes (-); the lock file stays
#   behind …               at a priority below the core's (utility QoS; nice), every core still
#   background …           at background priority (CPU and disk)
#   uncached in|out <file> a whole file streamed past the file cache (stdout, or from stdin). A read
#                          with $SWITCH_GIVE_WAY, a lock file, stops with 75 once another has held it
#                          a second (longer than a watch's look at it takes)
#   scratch                a folder for a build's outputs before they're placed: in memory on Linux
#   place <path> <dir>     a file or folder moved from scratch into <dir>, written past the cache
#   size <file>            bytes, 0 when it isn't there
#   memory                 the machine's memory, in bytes
#   dev <path>             the device a path is on
#   days_ago <n>           the date n days back, as YYYYMMDD
#   weeks_ago <n>          the ISO week n weeks back, as YYYYWW
#   week_of <YYYYMMDD>     its ISO week, as YYYYWW
#   clone <from> <to>      a copy that shares the file's blocks when the disk can (APFS, btrfs, XFS)
#   refresh <from> <to>    <to> made the same as <from>, writing only the 1 MB blocks that differ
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
    perl -MFcntl=:flock -e 'my ($d, $p) = @ARGV; open(my $f, $d eq "in" ? "<" : ">", $p) or die "$p: $!\n";
      fcntl($f, 48, 1) or die "F_NOCACHE $p: $!\n"; binmode $f; binmode STDIN; binmode STDOUT;
      my ($i, $o) = $d eq "in" ? ($f, \*STDOUT) : (\*STDIN, $f);
      my $way = $d eq "in" && $ENV{SWITCH_GIVE_WAY};
      sub taken { open(my $w, ">>", $_[0]) or die "$_[0]: $!\n";
        for (1 .. 10) { flock($w, LOCK_SH | LOCK_NB) and return 0; select(undef, undef, undef, 0.1) } 1 }
      while (1) { exit 75 if $way && taken($way);
        my $n = sysread($i, my $b, 1 << 20); defined $n or die "read $p: $!\n"; last if !$n;
        for (my $at = 0; $at < $n;) { my $w = syswrite($o, $b, $n - $at, $at); defined $w or die "write $p: $!\n"; $at += $w } }
      close($f) or die "close $p: $!\n";' "$@"
  elif [ "$1" = in ]; then
    # A filesystem without O_DIRECT (tmpfs) keeps no cache of its own to spare: read as it is.
    python3 -c 'import fcntl, mmap, os, sys, time
rate = int(os.environ.get("SWITCH_BACKUP_MIB", "0")) << 20
due = time.monotonic()
way = os.environ.get("SWITCH_GIVE_WAY")
def taken():
    w = os.open(way, os.O_RDONLY | os.O_CREAT, 0o644)
    try:
        for _ in range(10):
            try:
                fcntl.flock(w, fcntl.LOCK_SH | fcntl.LOCK_NB)
                return False
            except BlockingIOError:
                time.sleep(0.1)
        return True
    finally:
        os.close(w)
try:
    f = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECT)
except OSError:
    f = os.open(sys.argv[1], os.O_RDONLY)
b = mmap.mmap(-1, 1 << 22)
while True:
    # No accumulated credit after a stall. One block at most ahead.
    if rate:
        time.sleep(max(0, due - time.monotonic()))
        due = time.monotonic()
    if way and taken():
        sys.exit(75)
    n = os.readv(f, [b])
    if rate:
        due += n / rate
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

# A build's outputs (a release's binaries, archives and runtimes, 1-1.5 GB) written through the
# file cache sat dirty until the kernel flushed them, a few hundred MB at once, and the live core's
# page reads queued behind that burst on the disk: its thread waited 0.5-2.5 s, the event loop
# stalled (Dec 10 08:41, 10:17, and 10:18 as the build's pages expired 30 s after it). Written
# O_DIRECT at the disk's full speed it still held them 0.3-1 s (its SSD serves reads slowly while
# it writes); paced to 40 MB/s, 4 MB at a time, they stayed under 0.3 s and the core's thread didn't
# wait. So on Linux a build writes into memory (tmpfs), and each output is placed in the release
# that way, folder or file: a 1 GB release in some 25 s more.
# A copy of the brain (the canary's) brought up to date with it in place: each 1 MB block of both is
# read, and only those that differ are written. A fresh copy wrote all 8 GB every deploy, and the
# live core's page reads waited behind those writes for some 3 minutes (its thread held 36 s in all,
# core.stalled 1.3 s, Dec 10 13:01-13:05): this SSD serves reads slowly while it writes, not while
# it reads. Read and written past the file cache (O_DIRECT where the filesystem has it), the writes
# paced as place's are. Whatever the copy's user changed in it (a canary's migration), or a copy cut
# short, differs from the source and is put back. Says how much it wrote. On a Mac, a clone.
refresh() {
  if [ "$OS" = Darwin ]; then rm -f "$2" && cp -c "$1" "$2" && echo "cloned"; return; fi
  python3 -c 'import mmap, os, sys, time
B = 1 << 20
RATE = 40 << 20
def opened(path, flags):
    try:
        return os.open(path, flags | os.O_DIRECT, 0o644)
    except OSError:
        return os.open(path, flags, 0o644)
src = opened(sys.argv[1], os.O_RDONLY)
dst = opened(sys.argv[2], os.O_RDWR | os.O_CREAT)
size = os.fstat(src).st_size
a, b = mmap.mmap(-1, B), mmap.mmap(-1, B)
due = time.monotonic()
written = 0
at = 0
while at < size:
    n = os.preadv(src, [a], at)
    if n == 0:
        break
    m = os.preadv(dst, [b], at)
    if m < n or a[:n] != b[:n]:
        w = 4096 * -(-n // 4096)
        if w > n:
            a[n:w] = bytes(w - n)
        os.pwritev(dst, [memoryview(a)[:w]], at)
        written += w
        due = max(due, time.monotonic() - 1) + w / RATE
        if due > time.monotonic():
            time.sleep(due - time.monotonic())
    at += n
    if n < B:
        break
os.ftruncate(dst, at)
os.fsync(dst)
print(f"{written >> 20} of {at >> 20} MB written")' "$1" "$2"
}

scratch() {
  if [ "$OS" != Darwin ] && [ -d /dev/shm ] &&
    [ "$(df -k /dev/shm 2>/dev/null | awk 'NR==2 { print $4 }')" -gt 2097152 ] 2>/dev/null; then
    mktemp -d /dev/shm/switch-build.XXXXXX
  else
    mktemp -d "${TMPDIR:-/tmp}/switch-build.XXXXXX"
  fi
}

place() {
  if [ "$OS" = Darwin ]; then
    [ ! -d "$1" ] || rm -rf "$2/$(basename "$1")"
    mv -f "$1" "$2/"
    return
  fi
  python3 -c 'import mmap, os, shutil, stat, sys, time
B = 1 << 22
RATE = 40 << 20
v = memoryview(mmap.mmap(-1, B))
due = time.monotonic()
def pace(n):
    global due
    due = max(due, time.monotonic() - 1) + n / RATE
    if due > time.monotonic():
        time.sleep(due - time.monotonic())
def put(src, dst):
    st = os.lstat(src)
    mode = stat.S_IMODE(st.st_mode)
    if stat.S_ISLNK(st.st_mode):
        os.symlink(os.readlink(src), dst)
        return
    if stat.S_ISDIR(st.st_mode):
        os.mkdir(dst, 0o700)
        for name in sorted(os.listdir(src)):
            put(os.path.join(src, name), os.path.join(dst, name))
        os.chmod(dst, mode)
        return
    i = os.open(src, os.O_RDONLY)
    try:
        o = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_DIRECT, 0o600)
    except OSError:
        o = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    total = 0
    while True:
        n = 0
        while n < B:
            r = os.readv(i, [v[n:]])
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
            at += os.write(o, v[at:w])
        total += n
        pace(w)
        if n < B:
            break
    os.ftruncate(o, total)
    os.close(o)
    os.close(i)
    os.chmod(dst, mode)
    os.utime(dst, ns=(st.st_atime_ns, st.st_mtime_ns))
src, into = sys.argv[1:]
name = os.path.basename(src.rstrip("/"))
dst = os.path.join(into, name)
part = os.path.join(into, "." + name + ".part")
def gone(p):
    if os.path.lexists(p):
        shutil.rmtree(p) if os.path.isdir(p) and not os.path.islink(p) else os.remove(p)
gone(part)
put(src, part)
if os.path.isdir(dst) and not os.path.islink(dst):
    gone(dst)
os.replace(part, dst)
gone(src)' "$1" "$2"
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

# Receipt for a Linux swap's compressed brain, on the already limited stream.
pair_stream() {
  if [ "$OS" = Linux ]; then
    python3 "$(dirname "$0")/connection-pair.py" stream "$1"
  else
    cat
  fi
}
