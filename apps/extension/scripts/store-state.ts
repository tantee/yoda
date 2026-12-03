// Whether the Yoda Tester store package changed since the version last sent to each store, and the record of what was
// sent (docs/releasing.md, "Only when the extension changed"). The release workflow's stores job and the Stores
// workflow upload a release's store zip only when its content differs from the last one a store accepted for review:
// the manifest's version follows the Yoda release, so without this every Yoda release would start a store review.
//
// The content hash covers every file of the unpacked store zip, with manifest.json minus `version` and
// `version_name` (the only fields the Yoda version changes). The build is reproducible (scripts/build.ts: sorted
// entries, fixed mtimes), and the hash reads the files, not the zip bytes, so the same code always hashes the same.
//
// The record is extension-store-state.json, a GitHub Release asset (never a secret): each run reads the one on the
// newest final release that has it and writes the new one to the newest of that release and the one it sends.
//
//   tsx scripts/store-state.ts hash <store zip>   prints the content hash (the release workflow logs it)
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'

export const STATE_ASSET = 'extension-store-state.json'
export const STORES = ['chrome', 'edge'] as const
export type Store = (typeof STORES)[number]
export const STORE_NAMES: Record<Store, string> = { chrome: 'Chrome Web Store', edge: 'Edge Add-ons' }

/** A store package: the Yoda version it was built for and its content hash. */
export type Package = { version: string; hash: string }
/** What one store did with a run's package. `unchanged`: not uploaded, the store already has this content. */
export type Outcome = 'published' | 'in-review' | 'skipped' | 'failed' | 'unchanged' | 'older'
export type StoreState = {
  /** The last package a store accepted (submitted for review); null before the first. */
  sent: (Package & { at: string }) | null
  /** A changed package not sent yet (an earlier submission was in review, or the upload failed): the next run sends. */
  pending: Package | null
  last: Outcome | null
}
export type State = { schema: 1; package: Package; updatedAt: string; stores: Record<Store, StoreState> }

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

/** JSON with sorted keys: the hash must not depend on key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`
  return JSON.stringify(v)
}

/** The content hash of a store zip: every file, manifest.json without its version fields. */
export function packageHash(zip: Uint8Array): string {
  const files = unzipSync(zip)
  const names = Object.keys(files)
    .filter((n) => !n.endsWith('/'))
    .sort()
  if (!names.includes('manifest.json')) throw new Error('the store zip has no manifest.json')
  const lines = names.map((name) => {
    let data: Uint8Array | string = files[name]!
    if (name === 'manifest.json') {
      const m = JSON.parse(Buffer.from(data).toString('utf8')) as Record<string, unknown>
      delete m.version
      delete m.version_name
      data = canonical(m)
    }
    return `${name}\0${sha256(data)}\n`
  })
  return `sha256:${sha256(lines.join(''))}`
}

/** -1, 0 or 1: final release versions (x.y.z) only. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1
  return 0
}

const emptyStore = (): StoreState => ({ sent: null, pending: null, last: null })

/** A state file's content, or null for none; anything unreadable is an error (never silently "changed"). */
export function parseState(text: string | null): State | null {
  if (text === null || !text.trim()) return null
  const s = JSON.parse(text) as Partial<State>
  if (s.schema !== 1 || !s.stores || typeof s.stores !== 'object') throw new Error(`${STATE_ASSET}: not a schema 1 state file`)
  const stores = {} as Record<Store, StoreState>
  for (const k of STORES) stores[k] = { ...emptyStore(), ...(s.stores[k] ?? {}) }
  return { schema: 1, package: s.package!, updatedAt: s.updatedAt ?? '', stores }
}

export type Decision = { upload: true; reason: string } | { upload: false; outcome: 'unchanged' | 'older'; reason: string }

/** Whether a store gets this package. `force` uploads regardless (the Stores workflow's input). */
export function decide(store: StoreState | undefined, pkg: Package, force = false): Decision {
  const sent = store?.sent
  if (force) return { upload: true, reason: 'forced' }
  if (!sent) return { upload: true, reason: 'no version sent to this store yet' }
  if (sent.hash === pkg.hash) return { upload: false, outcome: 'unchanged', reason: `Yoda Tester unchanged since ${sent.version}` }
  if (compareVersions(pkg.version, sent.version) <= 0)
    return { upload: false, outcome: 'older', reason: `the store already has ${sent.version}, newer than ${pkg.version}` }
  return { upload: true, reason: `changed since ${sent.version}` }
}

/** A store's state after a run. */
export function next(prev: StoreState | undefined, pkg: Package, outcome: Outcome, at: string): StoreState {
  const p = prev ?? emptyStore()
  switch (outcome) {
    case 'published':
      return { sent: { ...pkg, at }, pending: null, last: outcome }
    case 'in-review':
    case 'failed':
      return { sent: p.sent, pending: pkg, last: outcome }
    case 'unchanged':
      return { sent: p.sent, pending: null, last: outcome }
    default:
      // skipped (the store is not set up) and older: nothing changes.
      return { ...p, last: outcome }
  }
}

/** One line per store for the release notes, the job summary and the log. */
export function summaryLine(store: Store, pkg: Package, d: Decision, outcome: Outcome, prev: StoreState | undefined): string {
  const name = STORE_NAMES[store]
  switch (outcome) {
    case 'unchanged':
      return `Yoda Tester unchanged since ${prev?.sent?.version}; ${name} not updated.`
    case 'older':
      return `${name}: not updated, ${d.reason}.`
    case 'published':
      return `${name}: Yoda Tester ${pkg.version} submitted for review (${d.reason}).`
    case 'in-review':
      return `${name}: an earlier submission is still in review; Yoda Tester ${pkg.version} is pending and goes up with the next release or the Stores workflow.`
    case 'failed':
      return `${name}: the upload of Yoda Tester ${pkg.version} failed (see the run); it is pending.`
    case 'skipped':
      return `${name}: not set up, skipped.`
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, zip, ...rest] = process.argv.slice(2)
  if (cmd !== 'hash' || !zip || rest.length) {
    console.error('usage: store-state.ts hash <store zip>')
    process.exit(2)
  }
  console.log(packageHash(readFileSync(zip)))
}
