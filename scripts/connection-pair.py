"""Linux deploy backups: carry only the connection service across a swap."""
import hashlib
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import sys

service = os.environ.get("SWITCH_KEYCHAIN", "switch-connections").encode().hex()
key = "connections.key"
envelope = key + ".wrapped"


def require(ok):
    if not ok:
        raise ValueError()


def present(path):
    require(not path.is_symlink())
    return path.exists()


def private(path, kind):
    s = path.lstat()
    require(kind(s.st_mode) and s.st_uid == os.getuid() and not s.st_mode & 0o077)


def sealed(db):
    with sqlite3.connect(db.absolute().as_uri() + "?mode=ro", uri=True) as conn:
        return bool(conn.execute(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='connection_secrets'"
        ).fetchone())


def fingerprint(folder, encrypted, live=False):
    require(service and not folder.is_symlink())
    require(not present(folder / (key + ".pending")))
    require(present(folder / key) == (live and encrypted))
    if not live:
        require(not any(folder.glob(key + ".*.tmp")))
    require(present(folder / envelope) == encrypted)
    retired = folder / (service + ".retiring")
    if present(retired):
        require(retired.is_dir() and not any(retired.iterdir()))
    legacy = folder / service
    digest = hashlib.sha256(service.encode())
    files = []
    if encrypted:
        require(not present(legacy))
        files = [folder / envelope]
    elif present(legacy):
        private(legacy, stat.S_ISDIR)
        digest.update(b"legacy")
        files = sorted(legacy.iterdir())
        for f in files:
            require(bytes.fromhex(f.name).hex() == f.name)
    for f in files:
        private(f, stat.S_ISREG)
        require(f.stat().st_size > 0)
        digest.update(f.name.encode() + b"\0" + hashlib.sha256(f.read_bytes()).digest())
    return digest.hexdigest()


def copy_service(src, dst):
    if present(src / service):
        shutil.copytree(src / service, dst / service, symlinks=True)
    if present(src / envelope):
        shutil.copy2(src / envelope, dst / envelope, follow_symlinks=False)


def capture(root, pair):
    encrypted = sealed(root / "brain.db")
    src = root / "keychain"
    expected = fingerprint(src, encrypted, live=True)
    pair.mkdir(mode=0o700)
    copy_service(src, pair)
    require(fingerprint(pair, encrypted) == expected)
    (pair / "state").write_text(pair.name + " " + expected)


# In the existing paced compression and validation pipes, never another brain read.
def stream(receipt):
    digest = hashlib.sha256()
    while chunk := sys.stdin.buffer.read(1024 * 1024):
        digest.update(chunk)
        sys.stdout.buffer.write(chunk)
    sys.stdout.buffer.flush()
    value = digest.hexdigest()
    if receipt.parent.name.endswith(".db.connections"):
        value = receipt.parent.joinpath("state").read_text() + " " + value
    receipt.write_text(value)


def publish(pair, files, receipt):
    private(pair, stat.S_ISDIR)
    encrypted = present(pair / envelope)
    expected = fingerprint(pair, encrypted)
    checksum = receipt.read_text()
    require((pair / "brain").read_text() == f"{pair.name} {expected} {checksum}")
    dst = files / "keychain"
    require(not dst.is_symlink())
    dst.mkdir(mode=0o700, exist_ok=True)
    copy_service(pair, dst)
    require(fingerprint(dst, encrypted) == expected)
    print(expected, checksum)


def verify(root, record):
    expected, checksum = record.split()
    require(fingerprint(root / "keychain", sealed(root / "brain.db")) == expected)
    digest = hashlib.sha256()
    with (root / "brain.db.zst").open("rb") as f:
        while chunk := f.read(1024 * 1024):
            digest.update(chunk)
    require(digest.hexdigest() == checksum)


try:
    os.umask(0o077)
    action, *args = sys.argv[1:]
    if action == "verify":
        verify(Path(args[0]), args[1])
    else:
        {"capture": capture, "stream": stream, "publish": publish}[action](*map(Path, args))
except Exception:
    sys.exit("Connection snapshot mismatch")
