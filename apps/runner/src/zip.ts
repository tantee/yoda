import { lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { inflateRawSync } from 'node:zlib'

/** CRC-32 (IEEE), as zip entries need it. */
const TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/**
 * A safe entry name: relative, `/`-separated, no empty, `.` or `..` segment, and no backslash, colon or control
 * character (each of those means something else on some system that unzips it: a drive, a stream, a folder).
 */
export function safeEntryName(path: string): boolean {
  if (!path || path.length > 400 || path.startsWith('/')) return false
  if (/[\\:\u0000-\u001f\u007f]/.test(path)) return false
  return path.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

/**
 * A zip archive of `files` (path → bytes), stored without compression (screenshots and prototypes are small, and
 * every unzip tool reads it). Paths use `/`; names are UTF-8 (flag bit 11).
 */
export function zipStore(files: { path: string; data: Uint8Array }[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const f of files) {
    if (!safeEntryName(f.path)) throw new Error(`unsafe zip entry name: ${JSON.stringify(f.path)}`)
    const name = Buffer.from(f.path, 'utf8')
    const crc = crc32(f.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(0, 10)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(f.data.length, 18)
    local.writeUInt32LE(f.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, Buffer.from(f.data))
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(0, 12)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(f.data.length, 20)
    central.writeUInt32LE(f.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + f.data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

/** Every file under `dir` (no hidden ones, no symlinks), as `prefix/relative/path`, at most `max` files and `maxBytes`. */
export async function zipDir(dir: string, prefix: string, max = 500, maxBytes = 18 * 1024 * 1024): Promise<Buffer> {
  const files: { path: string; data: Uint8Array }[] = []
  let total = 0
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (depth > 8) return
    for (const e of await readdir(join(dir, rel), { withFileTypes: true }).catch(() => [])) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue
      const p = rel ? `${rel}/${e.name}` : e.name
      // A name another system would read differently (a backslash, a colon, a control character) is left out.
      if (!safeEntryName(`${prefix}/${p}`)) continue
      if (e.isDirectory()) await walk(p, depth + 1)
      else if (e.isFile() && files.length < max) {
        const size = (await stat(join(dir, p))).size
        if (total + size > maxBytes) continue
        total += size
        files.push({ path: `${prefix}/${p}`, data: await readFile(join(dir, p)) })
      }
    }
  }
  await walk('', 0)
  files.sort((a, b) => a.path.localeCompare(b.path))
  return zipStore(files)
}

export type UnzipResult = { written: string[]; skipped: string[] }

/**
 * Unpacks a zip (stored or deflated entries) into `dest`, which must be an empty or new folder the runner made: only
 * regular files, each name checked (`safeEntryName`) and kept inside `dest`, no symlinks or devices, never over an
 * existing file, at most `maxFiles` files and `maxBytes` in all (the sizes are checked again while inflating). With
 * `strip`, entries must start with that folder (the runner's own `prototype/`), which is taken off. Throws on a damaged
 * archive; skips (and lists) entries it will not write.
 */
export async function unzipSafe(zip: Buffer, dest: string, opts: { strip?: string; maxFiles?: number; maxBytes?: number } = {}): Promise<UnzipResult> {
  const maxFiles = opts.maxFiles ?? 500
  const maxBytes = opts.maxBytes ?? 18 * 1024 * 1024
  const out: UnzipResult = { written: [], skipped: [] }
  // The end of central directory record: the last one in the final 64 KiB + 22 bytes.
  let eocd = -1
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('not a zip archive')
  const count = zip.readUInt16LE(eocd + 10)
  let p = zip.readUInt32LE(eocd + 16)
  const root = resolve(dest)
  await mkdir(root, { recursive: true })
  let total = 0
  for (let n = 0; n < count; n++) {
    if (p + 46 > zip.length || zip.readUInt32LE(p) !== 0x02014b50) throw new Error('damaged zip archive (central directory)')
    const flags = zip.readUInt16LE(p + 8)
    const method = zip.readUInt16LE(p + 10)
    const crc = zip.readUInt32LE(p + 16)
    const csize = zip.readUInt32LE(p + 20)
    const usize = zip.readUInt32LE(p + 24)
    const nameLen = zip.readUInt16LE(p + 28)
    const extraLen = zip.readUInt16LE(p + 30)
    const commentLen = zip.readUInt16LE(p + 32)
    const madeBy = zip.readUInt16LE(p + 4) >> 8
    const external = zip.readUInt32LE(p + 38)
    const localAt = zip.readUInt32LE(p + 42)
    const raw = zip.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x0800 ? 'utf8' : 'latin1')
    p += 46 + nameLen + extraLen + commentLen
    if (raw.endsWith('/')) continue
    // Unix-made entries may carry their file type: only regular files (no symlinks, devices or fifos).
    const type = madeBy === 3 ? (external >>> 16) & 0o170000 : 0
    if (type && type !== 0o100000) {
      out.skipped.push(raw)
      continue
    }
    let name = raw
    if (opts.strip) {
      if (!name.startsWith(`${opts.strip}/`)) {
        out.skipped.push(raw)
        continue
      }
      name = name.slice(opts.strip.length + 1)
    }
    if (!safeEntryName(name) || flags & 0x0001 || (method !== 0 && method !== 8)) {
      out.skipped.push(raw)
      continue
    }
    if (out.written.length >= maxFiles || total + usize > maxBytes) {
      out.skipped.push(raw)
      continue
    }
    if (localAt + 30 > zip.length || zip.readUInt32LE(localAt) !== 0x04034b50) throw new Error('damaged zip archive (local header)')
    const dataAt = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28)
    if (dataAt + csize > zip.length) throw new Error('damaged zip archive (entry data)')
    const body = zip.subarray(dataAt, dataAt + csize)
    const data = method === 0 ? body : inflateRawSync(body, { maxOutputLength: Math.max(1, maxBytes - total) })
    if (data.length !== usize || crc32(data) !== crc) throw new Error(`damaged zip archive (${raw})`)
    const target = resolve(root, ...name.split('/'))
    const rel = relative(root, target)
    if (!rel || rel.startsWith('..') || rel.split(sep).includes('..')) {
      out.skipped.push(raw)
      continue
    }
    // Every folder on the way is one this unzip made (or the destination): never through a symlink.
    let dir = root
    for (const seg of rel.split(sep).slice(0, -1)) {
      dir = join(dir, seg)
      const st = await lstat(dir).catch(() => null)
      if (!st) await mkdir(dir)
      else if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`unsafe folder in the destination: ${seg}`)
    }
    await writeFile(target, data, { flag: 'wx' })
    total += data.length
    out.written.push(name)
  }
  return out
}
