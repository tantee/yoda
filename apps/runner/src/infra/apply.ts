import { readFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { PanelDryRun, type InfraStepClaim, type PanelAction, type ReportInfraStepInput } from '@yoda/shared'
import type { CoreClient } from '../core.js'
import { CollectError, short } from './http.js'

/**
 * Infra changes, level T (infra assets §6.1, §6.2; core 1.29+): this runner runs an approved direct change on a
 * test-like environment through infra-control-panel's CI API, with the CI-scoped token it holds by name
 * (`infra.credentials`, pinned to the panel's host, HTTPS only). Core hands it the exact approved action; nothing
 * here comes from an AI model, and nothing it reads (tokens, container output) goes back to core.
 *
 * - before any `PUT`: the panel must have the inventory audit API (it came with `dryRun`, panel MR !84); an older
 *   panel would treat a dry run as a real call, so it is refused (`panel_unsupported`) and nothing is sent.
 * - dry run: `PUT …/api/ci/instances/<id>` with `"dryRun": true`; the panel's answer (which must say `dryRun: true`)
 *   is the plan's dry run.
 * - apply: the dry run again (refused as `base_changed` when it differs from the approved one), the instance as it
 *   is (`GET`, for rollback), then the real `PUT` (waiting for the deployment).
 * - verify: the instance runs, its deployment job succeeded, and the panel's audit shows the call (no audit: failed).
 * - rollback: `PUT` of the instance as it was, or `DELETE` when apply created it.
 */

export type PanelResponse = { status: number; body: unknown }
/** One JSON call to the panel. Tests pass a fake. */
export type PanelHttp = (method: 'GET' | 'PUT' | 'DELETE', url: string, opts: { token: string; body?: unknown }) => Promise<PanelResponse>

export type StepDeps = {
  http: PanelHttp
  credential: (name: string, url: string) => string
  /** Waits between status polls while the panel still deploys (202). */
  sleep: (ms: number) => Promise<void>
  now: () => Date
  /** The longest an apply waits for the deployment (under core's 30-minute step limit). */
  maxWaitMs?: number
}

const MAX_BYTES = 2 * 1024 * 1024

/** A JSON request over HTTPS (never HTTP: the credential reader already refuses that), with a private CA if set. */
export function panelHttp(opts: { timeoutMs: number; caFile?: string }): PanelHttp {
  const ca = opts.caFile ? readFileSync(opts.caFile) : undefined
  return (method, url, { token, body }) =>
    new Promise((resolve, reject) => {
      const u = new URL(url)
      if (u.protocol !== 'https:') return reject(new CollectError('the panel is only called over HTTPS'))
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
      const req = httpsRequest(
        u,
        {
          method,
          headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...(data ? { 'content-type': 'application/json', 'content-length': String(data.length) } : {}) },
          timeout: opts.timeoutMs,
          ...(ca ? { ca } : {}),
        },
        (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (c: Buffer) => {
            size += c.length
            if (size > MAX_BYTES) return void req.destroy(new CollectError('answer too large'))
            chunks.push(c)
          })
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let parsed: unknown = null
            try {
              parsed = text ? JSON.parse(text) : null
            } catch {
              parsed = null
            }
            resolve({ status: res.statusCode ?? 0, body: parsed })
          })
          res.on('error', (e) => reject(new CollectError(short(e))))
        },
      )
      req.on('timeout', () => req.destroy(new CollectError('timed out')))
      req.on('error', (e) => reject(e instanceof CollectError ? e : new CollectError(short(e))))
      if (data) req.write(data)
      req.end()
    })
}

const instanceUrl = (claim: InfraStepClaim) => `${claim.panel.baseUrl}/api/ci/instances/${encodeURIComponent(claim.action.instance)}`

/** The PUT body the panel takes for the approved action (`wait` and `dryRun` are the runner's). */
function body(a: PanelAction, extra: { dryRun?: boolean; wait?: boolean }) {
  return {
    templateId: a.templateId,
    ...(a.infraInstanceId ? { infraInstanceId: a.infraInstanceId } : {}),
    images: a.images,
    ...(a.seed ? { seed: a.seed } : {}),
    reseed: a.reseed,
    ...extra,
  }
}

/** A refusal as one short line: HTTP status and the panel's own error word, never the address or a header. */
function refusal(r: PanelResponse): string {
  const err = (r.body as { error?: unknown } | null)?.error
  const word = typeof err === 'string' ? err.replace(/\s+/g, ' ').slice(0, 200) : ''
  return `HTTP ${r.status}${word ? `: ${word}` : ''}`
}

const ok2xx = (r: PanelResponse) => r.status >= 200 && r.status < 300

/** Compares two dry runs by what they would change (order of fields does not matter). */
export function sameDryRun(a: PanelDryRun | null, b: PanelDryRun): boolean {
  if (!a) return false
  const key = (d: PanelDryRun) =>
    JSON.stringify({ action: d.action, changes: d.changes.map((c) => [c.field, c.service ?? '', JSON.stringify(c.from ?? null), JSON.stringify(c.to ?? null)]).sort() })
  return key(a) === key(b)
}

/**
 * Does the panel support dry runs? Read through its inventory audit API (same release as `dryRun`), with the
 * inventory token. Anything but a 2xx with an `entries` list refuses: a `PUT` with `dryRun` to an older panel applies.
 */
export async function panelSupported(claim: InfraStepClaim, deps: StepDeps): Promise<string | null> {
  try {
    const url = `${claim.panel.baseUrl}/api/inventory/audit?since=${encodeURIComponent(deps.now().toISOString())}&instance=${encodeURIComponent(claim.action.instance)}`
    const r = await deps.http('GET', url, { token: deps.credential(claim.panel.inventoryCredential, url) })
    if (ok2xx(r) && Array.isArray((r.body as { entries?: unknown } | null)?.entries)) return null
    return `panel_unsupported: the panel has no dry run and audit API (${refusal(r)})`
  } catch (err) {
    return `panel_unsupported: ${short(err)}`
  }
}

async function dryRun(claim: InfraStepClaim, deps: StepDeps, token: string): Promise<{ dry?: PanelDryRun; error?: string }> {
  const unsupported = await panelSupported(claim, deps)
  if (unsupported) return { error: unsupported }
  const r = await deps.http('PUT', instanceUrl(claim), { token, body: body(claim.action, { dryRun: true, wait: false }) })
  if (!ok2xx(r)) return { error: `dry run refused (${refusal(r)})` }
  if ((r.body as { dryRun?: unknown } | null)?.dryRun !== true) return { error: 'panel_unsupported: the panel did not answer a dry run' }
  const parsed = PanelDryRun.safeParse(r.body)
  if (!parsed.success) return { error: 'unexpected dry run answer from the panel' }
  return { dry: parsed.data }
}

type Instance = { status: string | null; jobStatus: string | null; templateId: string | null; infraInstanceId: string | null; images: Record<string, string> }

function instanceOf(b: unknown): Instance {
  const o = (b ?? {}) as Record<string, unknown>
  const job = (o.job ?? null) as Record<string, unknown> | null
  const images: Record<string, string> = {}
  if (o.images && typeof o.images === 'object') for (const [k, v] of Object.entries(o.images)) if (typeof v === 'string') images[k] = v
  const s = (x: unknown) => (typeof x === 'string' ? x.slice(0, 100) : null)
  return { status: s(o.status), jobStatus: s(job?.status), templateId: s(o.templateId), infraInstanceId: s(o.infraInstanceId), images }
}

/** Waits while the deployment is still going (202, or a job not finished), up to `maxWaitMs`. */
async function settle(claim: InfraStepClaim, deps: StepDeps, token: string, first: PanelResponse): Promise<PanelResponse> {
  let r = first
  const until = deps.now().getTime() + (deps.maxWaitMs ?? 25 * 60_000)
  const running = (x: PanelResponse) => x.status === 202 || ['queued', 'running', 'pending'].includes(instanceOf(x.body).jobStatus ?? '')
  while (running(r) && deps.now().getTime() < until) {
    await deps.sleep(15_000)
    r = await deps.http('GET', instanceUrl(claim), { token })
  }
  return r
}

/** Runs one claimed step and reports it to core. Errors are reported (scrubbed of addresses), never thrown at core. */
export async function runStep(core: CoreClient, claim: InfraStepClaim, deps: StepDeps, log: (l: string) => void): Promise<void> {
  const tag = `infra change ${claim.changeId.slice(0, 8)} (${claim.step}, ${claim.action.instance})`
  let token: string
  try {
    token = deps.credential(claim.panel.ciCredential, instanceUrl(claim))
  } catch (err) {
    const error = short(err)
    log(`yoda-runner: ${tag}: ${error}`)
    if (claim.step === 'verify') await core.recordInfraVerification({ changeId: claim.changeId, ok: false, checks: [], detail: error })
    else await core.reportInfraStep(report(claim, { ok: false, error }))
    return
  }
  try {
    if (claim.step === 'dry_run') {
      const d = await dryRun(claim, deps, token)
      await core.reportInfraStep(report(claim, { ok: !!d.dry, error: d.error ?? null, dryRun: d.dry ?? null }))
      log(`yoda-runner: ${tag}: ${d.dry ? `${d.dry.action}, ${d.dry.changes.length} change(s)` : d.error}`)
      return
    }
    if (claim.step === 'apply') {
      const d = await dryRun(claim, deps, token)
      if (!d.dry) return void (await core.reportInfraStep(report(claim, { ok: false, error: d.error ?? 'dry run failed' })))
      // The plan's base (the panel's observed state) moved since people approved it: nothing is applied (§6.3).
      if (!sameDryRun(claim.approvedDryRun, d.dry)) {
        log(`yoda-runner: ${tag}: the panel now answers another dry run; not applied (base_changed)`)
        return void (await core.reportInfraStep(report(claim, { ok: false, error: 'base_changed', dryRun: d.dry })))
      }
      const cur = await deps.http('GET', instanceUrl(claim), { token })
      if (!ok2xx(cur) && cur.status !== 404) return void (await core.reportInfraStep(report(claim, { ok: false, error: `could not read the instance (${refusal(cur)})` })))
      const was = cur.status === 404 ? null : instanceOf(cur.body)
      const before = was?.templateId ? { templateId: was.templateId, infraInstanceId: was.infraInstanceId, images: was.images } : null
      const put = await settle(claim, deps, token, await deps.http('PUT', instanceUrl(claim), { token, body: body(claim.action, { wait: true }) }))
      const now = instanceOf(put.body)
      const done = ok2xx(put) && put.status !== 202 && (now.jobStatus === null || now.jobStatus === 'succeeded')
      await core.reportInfraStep(report(claim, { ok: done, error: done ? null : `apply failed (${refusal(put)})`, before, status: now.status, jobStatus: now.jobStatus, called: true }))
      log(`yoda-runner: ${tag}: ${done ? 'applied' : `failed (${refusal(put)})`}`)
      return
    }
    if (claim.step === 'verify') {
      const checks: { name: string; ok: boolean; detail: string }[] = []
      const r = await deps.http('GET', instanceUrl(claim), { token })
      const i = instanceOf(r.body)
      checks.push({ name: 'instance running', ok: ok2xx(r) && i.status === 'running', detail: ok2xx(r) ? `status ${i.status ?? '?'}` : refusal(r) })
      checks.push({ name: 'deployment job succeeded', ok: ok2xx(r) && (i.jobStatus === null || i.jobStatus === 'succeeded'), detail: `job ${i.jobStatus ?? 'none'}` })
      const audit = await auditCheck(claim, deps)
      checks.push(audit)
      // Every check must pass: a panel without the audit API cannot show the call, so the change is not verified.
      const ok = checks.every((k) => k.ok)
      await core.recordInfraVerification({ changeId: claim.changeId, ok, checks, detail: ok ? 'verified on the panel' : 'verification failed' })
      log(`yoda-runner: ${tag}: ${ok ? 'verified' : 'verification failed'}`)
      return
    }
    // rollback: restore what was there, or remove what apply created.
    const r = claim.before
      ? await settle(claim, deps, token, await deps.http('PUT', instanceUrl(claim), { token, body: { templateId: claim.before.templateId, ...(claim.before.infraInstanceId ? { infraInstanceId: claim.before.infraInstanceId } : {}), images: claim.before.images, wait: true } }))
      : await deps.http('DELETE', instanceUrl(claim), { token })
    const i = instanceOf(r.body)
    const done = (ok2xx(r) && r.status !== 202) || (!claim.before && r.status === 404)
    await core.reportInfraStep(report(claim, { ok: done, error: done ? null : `rollback failed (${refusal(r)})`, status: i.status, jobStatus: i.jobStatus }))
    log(`yoda-runner: ${tag}: ${done ? 'rolled back' : `rollback failed (${refusal(r)})`}`)
  } catch (err) {
    const error = short(err)
    log(`yoda-runner: ${tag}: ${error}`)
    if (claim.step === 'verify') await core.recordInfraVerification({ changeId: claim.changeId, ok: false, checks: [], detail: error })
    else await core.reportInfraStep(report(claim, { ok: false, error }))
  }
}

/** The panel's audit (inventory token) shows a real, successful call for the instance since apply. */
async function auditCheck(claim: InfraStepClaim, deps: StepDeps): Promise<{ name: string; ok: boolean; detail: string }> {
  const name = 'panel audit shows the change'
  try {
    const since = new Date(new Date(claim.appliedAt ?? deps.now()).getTime() - 30 * 60_000).toISOString()
    const url = `${claim.panel.baseUrl}/api/inventory/audit?since=${encodeURIComponent(since)}&instance=${encodeURIComponent(claim.action.instance)}`
    const token = deps.credential(claim.panel.inventoryCredential, url)
    const r = await deps.http('GET', url, { token })
    if (r.status === 404) return { name, ok: false, detail: 'audit not available' }
    if (!ok2xx(r)) return { name, ok: false, detail: refusal(r) }
    const entries = ((r.body as { entries?: unknown } | null)?.entries ?? []) as { dryRun?: unknown; outcome?: unknown; action?: unknown }[]
    const real = entries.filter((e) => e && e.dryRun === false && (e.action === 'create' || e.action === 'update'))
    const last = real.at(-1)
    if (!last) return { name, ok: false, detail: 'no deployment in the audit' }
    return { name, ok: last.outcome === 'ok', detail: `last outcome ${String(last.outcome).slice(0, 20)}` }
  } catch (err) {
    return { name, ok: false, detail: short(err) }
  }
}

function report(claim: InfraStepClaim, r: Partial<ReportInfraStepInput> & { ok: boolean }): ReportInfraStepInput {
  return {
    changeId: claim.changeId,
    step: claim.step === 'verify' ? 'apply' : claim.step,
    ok: r.ok,
    error: r.error ?? null,
    dryRun: r.dryRun ?? null,
    before: r.before ?? null,
    status: r.status ?? null,
    jobStatus: r.jobStatus ?? null,
    called: r.called ?? false,
  }
}

/** Runs change steps until core has none for this runner (at most `max` in a row). */
export async function stepOnce(core: CoreClient, deps: StepDeps, log: (l: string) => void, max = 10, pause?: () => boolean): Promise<number> {
  let n = 0
  while (n < max && !pause?.()) {
    const { step } = await core.infraClaimStep()
    if (!step) break
    await runStep(core, step, deps, log)
    n++
  }
  return n
}
