// An official, checksum-verified Node runtime makes SDK workers independent of the host's PATH.
import { chmod, mkdir, readdir, rename, rm } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

const VERSION = "v22.23.5"
const BASE = `https://nodejs.org/dist/${VERSION}`
const STALL_MS = 60_000

export const stageNode = async (destination: string, platform: string, architecture: string) => {
  const os = platform === "win32" ? "win" : platform
  if (!["darwin", "linux", "win"].includes(os) || !["arm64", "x64"].includes(architecture)) {
    throw new Error("Unsupported SDK runtime platform")
  }
  const stem = `node-${VERSION}-${os}-${architecture}`
  const filename = `${stem}.${os === "win" ? "zip" : "tar.gz"}`
  await mkdir(destination, { recursive: true })
  const archive = await cachedArchive(filename)
  try {
    const binary = path.join(destination, os === "win" ? "node.exe" : "node")
    const member = `${stem}/${os === "win" ? "node.exe" : "bin/node"}`
    const child = Bun.spawn(
      [
        "python3",
        "-c",
        `import sys,tarfile,zipfile,shutil,os,pathlib
archive,member,target=sys.argv[1:]
if archive.endswith('.zip'):
 with zipfile.ZipFile(archive) as z:
  with z.open(member) as src, open(target,'wb') as dst: shutil.copyfileobj(src,dst)
  prefix=member.split('/')[0]+'/node_modules/npm/'
  for entry in z.infolist():
   if not entry.filename.startswith(prefix): continue
   suffix=pathlib.PurePosixPath(entry.filename[len(prefix):])
   if '..' in suffix.parts or suffix.is_absolute(): raise ValueError('Unsafe npm runtime')
   output=os.path.join(os.path.dirname(target),'npm',*suffix.parts)
   if entry.is_dir(): os.makedirs(output,exist_ok=True)
   else:
    os.makedirs(os.path.dirname(output),exist_ok=True)
    with z.open(entry) as src, open(output,'wb') as dst: shutil.copyfileobj(src,dst)
else:
 with tarfile.open(archive) as t:
  m=t.getmember(member)
  if not m.isfile() or m.size > 128*1024*1024: raise ValueError('Invalid Node binary')
  with t.extractfile(m) as src, open(target,'wb') as dst: shutil.copyfileobj(src,dst)
  prefix=member.split('/')[0]+'/lib/node_modules/npm/'
  for entry in t:
   if not entry.name.startswith(prefix): continue
   suffix=pathlib.PurePosixPath(entry.name[len(prefix):])
   if '..' in suffix.parts or suffix.is_absolute(): raise ValueError('Unsafe npm runtime')
   output=os.path.join(os.path.dirname(target),'npm',*suffix.parts)
   if entry.isdir(): os.makedirs(output,exist_ok=True)
   elif entry.isfile():
    os.makedirs(os.path.dirname(output),exist_ok=True)
    with t.extractfile(entry) as src, open(output,'wb') as dst: shutil.copyfileobj(src,dst)
   else: raise ValueError('Unexpected npm runtime link')
`,
        archive,
        member,
        binary,
      ],
      { stdout: "ignore", stderr: "ignore" },
    )
    if ((await child.exited) !== 0) {
      throw new Error("Node extraction failed")
    }
    await chmod(binary, 0o755)
    await Bun.write(path.join(destination, "node-version"), VERSION)
  } catch (error) {
    // A cached archive that won't unpack goes, so the next build fetches it again.
    await rm(archive, { force: true })
    throw error
  }
}

// The verified archive, kept across releases so a ship needs nodejs.org only when the version
// moves (Dec 9: a slow fetch of the 50 MB archive outran a 120 s cap and failed a deploy).
const cachedArchive = async (filename: string) => {
  const home =
    process.env.SWITCH_SHIP_DIR ?? process.env.SWITCH_DIR ?? path.join(homedir(), ".switch")
  const cache = path.join(home, "cache", "node")
  await mkdir(cache, { recursive: true })
  const expected = await checksum(cache, filename)
  const archive = path.join(cache, filename)
  const kept = await Bun.file(archive).exists()
  if (!kept || (await sha256(archive)) !== expected) {
    await download(`${BASE}/${filename}`, archive, expected)
  }
  const names = await readdir(cache)
  const stale = names.filter(
    (name) => !name.startsWith(`${VERSION}-`) && !name.startsWith(`node-${VERSION}-`),
  )
  await Promise.all(
    stale.map(async (name) => {
      await rm(path.join(cache, name), { force: true, recursive: true })
    }),
  )
  return archive
}

const checksum = async (cache: string, filename: string) => {
  const sums = path.join(cache, `${VERSION}-SHASUMS256.txt`)
  let text = ""
  if (await Bun.file(sums).exists()) {
    text = await Bun.file(sums).text()
  } else {
    const chunks: Uint8Array[] = []
    await streamWithStall(`${BASE}/SHASUMS256.txt`, (chunk) => {
      chunks.push(chunk)
    })
    text = Buffer.concat(chunks).toString("utf-8")
  }
  const expected = text
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .find((parts) => parts[1] === filename)?.[0]
  if (expected === undefined || !/^[a-f0-9]{64}$/u.test(expected)) {
    throw new Error("Node checksum missing")
  }
  await Bun.write(sums, text)
  return expected
}

// A fetch's body, failing once no byte has come for a minute, however long a slow link takes in all.
const streamWithStall = async (url: string, onChunk: (chunk: Uint8Array) => void) => {
  const controller = new AbortController()
  const stall = () =>
    setTimeout(() => {
      controller.abort(new Error(`${url}: nothing for ${STALL_MS / 1000} s`))
    }, STALL_MS)
  let timer = stall()
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok || response.body === null) {
      throw new Error(`${url}: ${response.status}`)
    }
    const body: ReadableStream<Uint8Array> = response.body
    for await (const chunk of body) {
      clearTimeout(timer)
      timer = stall()
      onChunk(chunk)
    }
  } finally {
    clearTimeout(timer)
  }
}

const download = async (url: string, target: string, expected: string) => {
  const part = `${target}.part`
  const writer = Bun.file(part).writer()
  const hash = new Bun.CryptoHasher("sha256")
  let size = 0
  try {
    await streamWithStall(url, (chunk) => {
      size += chunk.length
      if (size > 128 * 1024 * 1024) {
        throw new Error("Node archive exceeds 128 MiB")
      }
      hash.update(chunk)
      void writer.write(chunk)
    })
    await writer.end()
    if (hash.digest("hex") !== expected) {
      throw new Error("Node archive checksum mismatch")
    }
    await rename(part, target)
  } finally {
    await writer.end()
    await rm(part, { force: true })
  }
}

const sha256 = async (file: string) => {
  const hash = new Bun.CryptoHasher("sha256")
  const body: ReadableStream<Uint8Array> = Bun.file(file).stream()
  for await (const chunk of body) {
    hash.update(chunk)
  }
  return hash.digest("hex")
}
