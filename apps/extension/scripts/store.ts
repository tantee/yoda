// The Yoda Tester (formerly Yoda Reporter) store and self-hosting helpers the release workflow runs (docs/releasing.md, "Yoda Reporter in
// the stores"):
//
//   tsx scripts/store.ts updates-xml <yoda version> <crx url>   Chrome's update manifest for the self-hosted CRX
//   tsx scripts/store.ts chrome <store zip>                       upload and publish to the Chrome Web Store
//   tsx scripts/store.ts edge <store zip>                         upload and publish to Microsoft Edge Add-ons
//   tsx scripts/store.ts send <store zip> <yoda version> <previous state file or -> <out dir> [--force]
//                                                                 both stores, each only when the package changed
//                                                                 since the version last sent to it (store-state.ts)
//
// `send` writes <out dir>/extension-store-state.json (the new record, for the release asset), <out dir>/summary.md
// (one line per store, for the job summary) and <out dir>/notes.md (the same without a store that is not set up, for
// the release notes), even when a store fails; it exits 1 after writing them when one did.
//
// `chrome` reads CWS_EXTENSION_ID, CWS_PUBLISHER_ID and CWS_SERVICE_ACCOUNT_KEY (the service account's JSON key) and
// uses the Chrome Web Store API v2 with a service-account token. `edge` reads EDGE_PRODUCT_ID, EDGE_CLIENT_ID and
// EDGE_API_KEY and uses the Edge Add-ons API v1.1. When any of its variables is unset or empty, each prints which
// names are missing (never a value) and exits 0: the store is simply not set up yet. A store that cannot take an
// update because a submission is still in review (Chrome: NOT_UPDATEABLE; Edge: InProgressSubmission) prints a
// GitHub warning and exits 0: nothing is wrong, the version goes up by hand once the review ends (the Stores
// workflow, docs/releasing.md). Any other error exits 1 with the store's message. Secret values are never printed;
// the access token stays in memory.
import { createSign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { manifestVersion, OFFICIAL_EXTENSION_ID } from '@yoda/shared'
import { decide, next, type Outcome, packageHash, parseState, STATE_ASSET, type State, type Store, STORES, summaryLine } from './store-state'

export type Env = Record<string, string | undefined>
export type Deps = { fetch: typeof fetch; sleep: (ms: number) => Promise<void>; log: (line: string) => void; now: () => number; warn?: (line: string) => void }
/** What a store did with this release. */
export type StoreResult = 'skipped' | 'published' | 'in-review'

const defaults: Deps = {
  fetch: (...a) => fetch(...a),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (line) => console.log(line),
  now: () => Date.now(),
  // A GitHub Actions warning annotation: shown on the run, without failing it.
  warn: (line) => console.log(`::warning::${line}`),
}

const warnOf = (deps: Deps) => deps.warn ?? ((line: string) => deps.log(`::warning::${line}`))

/** Chrome Web Store: the item has a submission in review (google.rpc.ErrorInfo reason NOT_UPDATEABLE). */
export function cwsInReview(text: string): boolean {
  return /NOT_UPDATEABLE/.test(text) || /item that is in review/i.test(text)
}

const CWS_IN_REVIEW =
  'Chrome Web Store: an earlier submission of this item is still in review, so this version was not uploaded. Nothing is wrong: once the review ends, upload it by hand with Actions → Stores → Run workflow, tag v<version> (docs/releasing.md).'
const EDGE_IN_REVIEW =
  'Edge Add-ons: an earlier submission is still in certification, so this version was not submitted. Once it ends, run Actions → Stores → Run workflow with this tag (docs/releasing.md).'

export const CHROME_ENV = ['CWS_EXTENSION_ID', 'CWS_PUBLISHER_ID', 'CWS_SERVICE_ACCOUNT_KEY'] as const
export const EDGE_ENV = ['EDGE_PRODUCT_ID', 'EDGE_CLIENT_ID', 'EDGE_API_KEY'] as const

/** The names (never the values) of the variables a store needs that are unset or empty. */
export function missing(env: Env, names: readonly string[]): string[] {
  return names.filter((n) => !env[n]?.trim())
}

export class StoreError extends Error {}

const xmlAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

/** The update manifest of the self-hosted CRX (ExtensionInstallForcelist / ExtensionSettings `update_url`). */
export function updatesXml(yodaVersion: string, crxUrl: string, id: string | null = OFFICIAL_EXTENSION_ID): string {
  if (!id) throw new StoreError('no official extension ID')
  if (!/^https:\/\//.test(crxUrl)) throw new StoreError(`the CRX URL must be https: ${crxUrl}`)
  return [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>",
    `  <app appid='${xmlAttr(id)}'>`,
    `    <updatecheck codebase='${xmlAttr(crxUrl)}' version='${xmlAttr(manifestVersion(yodaVersion).version)}' />`,
    '  </app>',
    '</gupdate>',
    '',
  ].join('\n')
}

async function body(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 2000)
  } catch {
    return ''
  }
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url')

// --- Chrome Web Store (API v2, service account) ------------------------------------------------------------------

const CWS = 'https://chromewebstore.googleapis.com'
export const CWS_SCOPE = 'https://www.googleapis.com/auth/chromewebstore'

/** An access token for the service account (OAuth 2.0 JWT bearer grant), from its JSON key. */
export async function serviceAccountToken(keyJson: string, deps: Deps = defaults): Promise<string> {
  let key: { client_email?: string; private_key?: string; token_uri?: string }
  try {
    key = JSON.parse(keyJson) as typeof key
  } catch {
    throw new StoreError('CWS_SERVICE_ACCOUNT_KEY is not JSON: store the whole JSON key file of the service account')
  }
  if (!key.client_email || !key.private_key) throw new StoreError('CWS_SERVICE_ACCOUNT_KEY has no client_email or private_key: is it a service account key?')
  const tokenUri = key.token_uri || 'https://oauth2.googleapis.com/token'
  const iat = Math.floor(deps.now() / 1000)
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iss: key.client_email, scope: CWS_SCOPE, aud: tokenUri, iat, exp: iat + 3600 }))}`
  let signature: string
  try {
    signature = createSign('RSA-SHA256').update(unsigned).sign(key.private_key, 'base64url')
  } catch {
    throw new StoreError('CWS_SERVICE_ACCOUNT_KEY: its private_key cannot sign')
  }
  const res = await deps.fetch(tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }).toString(),
  })
  if (!res.ok) throw new StoreError(`Google refused the service account (HTTP ${res.status}): ${await body(res)}`)
  const token = ((await res.json()) as { access_token?: string }).access_token
  if (!token) throw new StoreError('Google answered without an access token')
  return token
}

type CwsUpload = { uploadState?: string; crxVersion?: string; lastAsyncUploadState?: string }

/** Uploads the store zip as the item's new draft, waits for it, then publishes it (review first, as the store decides). */
export async function publishChrome(zipPath: string, env: Env, deps: Deps = defaults): Promise<StoreResult> {
  const gaps = missing(env, CHROME_ENV)
  if (gaps.length) {
    deps.log(`Chrome Web Store: skipped, not set up (missing ${gaps.join(', ')}; docs/releasing.md).`)
    return 'skipped'
  }
  const id = env.CWS_EXTENSION_ID!.trim()
  const publisher = env.CWS_PUBLISHER_ID!.trim()
  if (!/^[a-p]{32}$/.test(id)) throw new StoreError('CWS_EXTENSION_ID is not a 32-letter extension ID (a-p): use the item ID from the Developer Dashboard')
  const token = await serviceAccountToken(env.CWS_SERVICE_ACCOUNT_KEY!, deps)
  const auth = { authorization: `Bearer ${token}` }
  const item = `publishers/${encodeURIComponent(publisher)}/items/${id}`

  const up = await deps.fetch(`${CWS}/upload/v2/${item}:upload`, { method: 'POST', headers: { ...auth, 'content-type': 'application/zip' }, body: readFileSync(zipPath) })
  if (!up.ok) {
    const text = await body(up)
    if (cwsInReview(text)) {
      warnOf(deps)(CWS_IN_REVIEW)
      return 'in-review'
    }
    throw new StoreError(`Chrome Web Store refused the upload (HTTP ${up.status}): ${text}`)
  }
  let state = ((await up.json()) as CwsUpload).uploadState
  for (let i = 0; state === 'IN_PROGRESS' && i < 30; i++) {
    await deps.sleep(10_000)
    const st = await deps.fetch(`${CWS}/v2/${item}:fetchStatus`, { headers: auth })
    if (!st.ok) throw new StoreError(`Chrome Web Store status check failed (HTTP ${st.status}): ${await body(st)}`)
    state = ((await st.json()) as CwsUpload).lastAsyncUploadState
  }
  if (state !== 'SUCCEEDED') throw new StoreError(`Chrome Web Store upload ended ${state ?? 'without a state'}`)
  deps.log('Chrome Web Store: uploaded.')

  const pub = await deps.fetch(`${CWS}/v2/${item}:publish`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ publishType: 'DEFAULT_PUBLISH' }) })
  if (!pub.ok) {
    const text = await body(pub)
    if (cwsInReview(text)) {
      warnOf(deps)(CWS_IN_REVIEW.replace('this version was not uploaded', 'this version was uploaded as a draft but not submitted'))
      return 'in-review'
    }
    throw new StoreError(`Chrome Web Store refused to publish (HTTP ${pub.status}): ${text}`)
  }
  const out = (await pub.json()) as { state?: string; warningInfo?: { warnings?: { reason?: string; description?: string }[] } }
  for (const w of out.warningInfo?.warnings ?? []) deps.log(`Chrome Web Store warning: ${w.reason ?? ''} ${w.description ?? ''}`.trim())
  if (out.state === 'REJECTED' || out.state === 'CANCELLED') throw new StoreError(`Chrome Web Store: the submission is ${out.state}`)
  deps.log(`Chrome Web Store: submitted (${out.state ?? 'state unknown'}); it goes live once review passes.`)
  return 'published'
}

// --- Microsoft Edge Add-ons (API v1.1, API key) ---------------------------------------------------------------------

const EDGE = 'https://api.addons.microsoftedge.microsoft.com/v1'

type EdgeOperation = { status?: string; message?: string; errorCode?: string; errors?: { message?: string }[] }

/** The operation ID from a 202's Location header (a bare ID or a path ending in it). */
export function operationId(location: string | null): string {
  const id = location?.trim().split('/').filter(Boolean).pop()
  if (!id) throw new StoreError('Edge Add-ons answered without an operation ID (Location header)')
  return id
}

async function edgeWait(url: string, headers: Record<string, string>, what: string, deps: Deps): Promise<EdgeOperation> {
  for (let i = 0; i < 60; i++) {
    const res = await deps.fetch(url, { headers })
    if (!res.ok) throw new StoreError(`Edge Add-ons ${what} status check failed (HTTP ${res.status}): ${await body(res)}`)
    const op = (await res.json()) as EdgeOperation
    if (op.status && op.status !== 'InProgress') return op
    await deps.sleep(10_000)
  }
  throw new StoreError(`Edge Add-ons ${what} is still in progress after 10 minutes`)
}

const edgeFailure = (what: string, op: EdgeOperation) =>
  new StoreError(`Edge Add-ons ${what} ${op.status ?? 'failed'}${op.errorCode ? ` (${op.errorCode})` : ''}: ${[op.message, ...(op.errors ?? []).map((e) => e.message)].filter(Boolean).join('; ')}`)

/** Uploads the store zip as the product's draft, waits for it, then submits the draft for certification. */
export async function publishEdge(zipPath: string, env: Env, notes: string, deps: Deps = defaults): Promise<StoreResult> {
  const gaps = missing(env, EDGE_ENV)
  if (gaps.length) {
    deps.log(`Edge Add-ons: skipped, not set up (missing ${gaps.join(', ')}; docs/releasing.md).`)
    return 'skipped'
  }
  const product = env.EDGE_PRODUCT_ID!.trim()
  if (!/^[0-9a-fA-F-]{36}$/.test(product)) throw new StoreError('EDGE_PRODUCT_ID is not a product ID (a GUID from Partner Center, Extension identity)')
  const headers = { authorization: `ApiKey ${env.EDGE_API_KEY!.trim()}`, 'x-clientid': env.EDGE_CLIENT_ID!.trim() }
  const base = `${EDGE}/products/${product}/submissions`

  const up = await deps.fetch(`${base}/draft/package`, { method: 'POST', headers: { ...headers, 'content-type': 'application/zip' }, body: readFileSync(zipPath) })
  if (up.status !== 202) {
    const text = await body(up)
    if (/InProgressSubmission/.test(text)) {
      warnOf(deps)(EDGE_IN_REVIEW)
      return 'in-review'
    }
    throw new StoreError(`Edge Add-ons refused the upload (HTTP ${up.status}): ${text}${up.status === 401 ? ' (an expired API key? Partner Center, Publish API)' : ''}`)
  }
  const upOp = await edgeWait(`${base}/draft/package/operations/${operationId(up.headers.get('location'))}`, headers, 'upload', deps)
  if (upOp.errorCode === 'InProgressSubmission') {
    warnOf(deps)(EDGE_IN_REVIEW)
    return 'in-review'
  }
  if (upOp.status !== 'Succeeded') throw edgeFailure('upload', upOp)
  deps.log('Edge Add-ons: uploaded.')

  const pub = await deps.fetch(base, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ notes }) })
  if (pub.status !== 202) {
    const text = await body(pub)
    if (/InProgressSubmission/.test(text)) {
      warnOf(deps)(EDGE_IN_REVIEW)
      return 'in-review'
    }
    throw new StoreError(`Edge Add-ons refused to publish (HTTP ${pub.status}): ${text}`)
  }
  const pubOp = await edgeWait(`${base}/operations/${operationId(pub.headers.get('location'))}`, headers, 'publish', deps)
  if (pubOp.errorCode === 'InProgressSubmission') {
    warnOf(deps)(EDGE_IN_REVIEW)
    return 'in-review'
  }
  if (pubOp.status !== 'Succeeded') throw edgeFailure('publish', pubOp)
  deps.log('Edge Add-ons: submitted for certification; it goes live once certification passes.')
  return 'published'
}

// --- Both stores, only when the package changed (store-state.ts) ----------------------------------------------------

export type Publishers = Record<Store, (zipPath: string, env: Env, deps: Deps) => Promise<StoreResult>>
export type SendResult = { state: State; lines: string[]; outcomes: Outcome[]; failed: boolean }

/**
 * Sends the store zip of `version` to each store whose last sent package differs (or every store with `force`), and
 * returns the new state and one line per store. A store's error is caught, logged and recorded as pending, so the
 * other store still runs and the state is still written.
 */
export async function send(
  zipPath: string,
  version: string,
  prevText: string | null,
  opts: { env: Env; force?: boolean; deps?: Deps; publishers?: Publishers },
): Promise<SendResult> {
  const deps = opts.deps ?? defaults
  const publishers: Publishers = opts.publishers ?? {
    chrome: (z, e, d) => publishChrome(z, e, d),
    edge: (z, e, d) => publishEdge(z, e, `Yoda Tester ${version}: see the release notes at https://github.com/tantee/yoda/releases`, d),
  }
  const prev = parseState(prevText)
  const pkg = { version, hash: await packageHash(readFileSync(zipPath)) }
  const at = new Date(deps.now()).toISOString()
  deps.log(`Yoda Tester ${version} store package: ${pkg.hash}`)
  const state: State = { schema: 1, package: pkg, updatedAt: at, stores: {} as State['stores'] }
  const lines: string[] = []
  const outcomes: Outcome[] = []
  let failed = false
  for (const store of STORES) {
    const before = prev?.stores[store]
    const d = decide(before, pkg, opts.force)
    let outcome: Outcome
    if (!d.upload) outcome = d.outcome
    else {
      try {
        outcome = await publishers[store](zipPath, opts.env, deps)
      } catch (e) {
        if (!(e instanceof StoreError)) throw e
        deps.log(`::error::${e.message}`)
        outcome = 'failed'
        failed = true
      }
    }
    state.stores[store] = next(before, pkg, outcome, at)
    const line = summaryLine(store, pkg, d, outcome, before)
    deps.log(line)
    lines.push(line)
    outcomes.push(outcome)
  }
  return { state, lines, outcomes, failed }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, ...args] = process.argv.slice(2)
  const usage = () => {
    console.error('usage: store.ts updates-xml <yoda version> <crx url> | chrome <store zip> | edge <store zip> | send <store zip> <yoda version> <state file|-> <out dir> [--force]')
    process.exit(2)
  }
  try {
    if (cmd === 'updates-xml' && args.length === 2) process.stdout.write(updatesXml(args[0]!, args[1]!))
    else if (cmd === 'chrome' && args.length === 1) await publishChrome(args[0]!, process.env)
    else if (cmd === 'edge' && args.length === 1) await publishEdge(args[0]!, process.env, `Yoda Tester ${process.env.VERSION ?? ''}: see the release notes at https://github.com/tantee/yoda/releases`.replace('  ', ' '))
    else if (cmd === 'send' && (args.length === 4 || (args.length === 5 && args[4] === '--force'))) {
      const [zipPath, version, prevFile, out] = args as [string, string, string, string]
      const prevText = prevFile !== '-' && existsSync(prevFile) ? readFileSync(prevFile, 'utf8') : null
      const r = await send(zipPath, version, prevText, { env: process.env, force: args[4] === '--force' })
      mkdirSync(out, { recursive: true })
      writeFileSync(join(out, STATE_ASSET), `${JSON.stringify(r.state, null, 2)}\n`)
      const md = (keep: (o: Outcome) => boolean) => r.lines.filter((_, i) => keep(r.outcomes[i]!)).map((l) => `- ${l}\n`).join('')
      writeFileSync(join(out, 'summary.md'), md(() => true))
      // The release notes leave out a store that is not set up.
      writeFileSync(join(out, 'notes.md'), md((o) => o !== 'skipped'))
      if (r.failed) process.exit(1)
    }
    else usage()
  } catch (e) {
    if (!(e instanceof StoreError)) throw e
    console.error(`::error::${e.message}`)
    process.exit(1)
  }
}
