import { RunnerInfo, RunnerPaired, RunnerPairingInfo, RunnerUpdateTurn, type RunnerPairRequest, type RunnerUpdateReport } from '@yoda/shared'
import { RUNNER_VERSION, RUNNER_VERSION_HEADER } from './version.js'

/** A failed call to core's REST API: `code` is core's `error` (or `http_<status>`, `unreachable`, `bad_response`). */
export class ApiError extends Error {
  override name = 'ApiError'
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

export type Fetch = typeof fetch

const TIMEOUT_MS = 15_000

/** The URL as typed (`yoda.example.org`, `https://yoda.example.org/`), with https added and no trailing slash. */
export function normalizeUrl(input: string): string {
  let u = input.trim()
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = `https://${u}`
  const url = new URL(u)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ApiError('bad_url', `not an http(s) URL: ${input}`)
  url.hash = ''
  url.search = ''
  return url.toString().replace(/\/+$/, '')
}

async function call(f: Fetch, url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
  let res: Response
  try {
    res = await f(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' })
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause
    const why = cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err))
    throw new ApiError('unreachable', `cannot reach ${new URL(url).origin} (${why})`)
  }
  const text = await res.text()
  let body: unknown
  try {
    body = text ? JSON.parse(text) : undefined
  } catch {
    body = undefined
  }
  return { status: res.status, body }
}

const errorOf = (status: number, body: unknown) =>
  body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string' ? (body as { error: string }).error : `http_${status}`

/**
 * Redeems a pairing code shown in the portal. `url` is the portal's address (core's API is under `/api`) or core's
 * own; both are tried in that order. Returns the token (shown this once), the runner, and the core URL to use: the
 * one core names (`RUNNER_CORE_URL`), else the base that answered.
 */
export async function pairRunner(
  urlInput: string,
  code: string,
  f: Fetch = fetch,
  extra: Omit<RunnerPairRequest, 'code'> = {},
): Promise<RunnerPaired & { coreUrl: string }> {
  const base = normalizeUrl(urlInput)
  const bases = base.endsWith('/api') ? [base] : [`${base}/api`, base]
  for (const b of bases) {
    const { status, body } = await call(f, `${b}/runner-pairing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ code, ...extra }),
    })
    if (status === 400 && extra.role === 'infra') throw new ApiError(errorOf(status, body), 'core refused the infra runner (is core 1.114.0 or later?)', 400)
    // Not core's route here (core itself has no /api, or a core without pairing): try the next base.
    if (status === 404) continue
    if (status === 401) throw new ApiError('invalid_code', 'the pairing code is wrong, used or expired: make a new one in the portal (Runners → Pair a machine)', 401)
    if (status === 429) throw new ApiError('rate_limited', 'too many pairing attempts from this address: wait a few minutes', 429)
    if (status !== 200) throw new ApiError(errorOf(status, body), `pairing failed (HTTP ${status})`, status)
    const parsed = RunnerPaired.safeParse(body)
    if (!parsed.success) throw new ApiError('bad_response', `${b} did not answer as Yoda does`)
    return { ...parsed.data, coreUrl: parsed.data.coreUrl ?? b }
  }
  throw new ApiError('not_found', `no Yoda pairing endpoint at ${base} (is it the portal's address? Is MCP_ENABLED on?)`, 404)
}

/**
 * What a pairing code would pair, without using it (core 1.114.0+): the runner's kind and capabilities, and whether
 * the code also allows an infra runner. A core without the route answers 404 for both bases (`not_found`).
 */
export async function pairingInfo(urlInput: string, code: string, f: Fetch = fetch): Promise<RunnerPairingInfo> {
  const base = normalizeUrl(urlInput)
  const bases = base.endsWith('/api') ? [base] : [`${base}/api`, base]
  for (const b of bases) {
    const { status, body } = await call(f, `${b}/runner-pairing/info`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ code }),
    })
    if (status === 404) continue
    if (status === 401) throw new ApiError('invalid_code', 'the pairing code is wrong, used or expired: make a new one in the portal (Runners → Pair a machine)', 401)
    if (status === 429) throw new ApiError('rate_limited', 'too many pairing attempts from this address: wait a few minutes', 429)
    if (status !== 200) throw new ApiError(errorOf(status, body), `core answered HTTP ${status}`, status)
    const parsed = RunnerPairingInfo.safeParse(body)
    if (!parsed.success) throw new ApiError('bad_response', `${b} did not answer as Yoda does`)
    return parsed.data
  }
  throw new ApiError('not_found', `no pairing information at ${base} (core older than 1.114.0, or not the portal's address)`, 404)
}

/** `GET <coreUrl>/runner/info` with the runner token: the runner, the repos it may work, and core's clock. */
export async function runnerInfo(cfg: { coreUrl: string; token: string }, f: Fetch = fetch): Promise<RunnerInfo & { receivedAt: number; sentAt: number }> {
  const sentAt = Date.now()
  const { status, body } = await call(f, `${cfg.coreUrl.replace(/\/+$/, '')}/runner/info`, {
    headers: { authorization: `Bearer ${cfg.token}`, accept: 'application/json', [RUNNER_VERSION_HEADER]: RUNNER_VERSION },
  })
  const receivedAt = Date.now()
  if (status === 401) throw new ApiError('unauthorized', 'core rejected the runner token (revoked, replaced by a new pairing, or wrong)', 401)
  if (status === 404) throw new ApiError('not_found', `no Yoda runner API at ${cfg.coreUrl} (check the URL; core older than 1.9?)`, 404)
  if (status !== 200) throw new ApiError(errorOf(status, body), `core answered HTTP ${status}`, status)
  const parsed = RunnerInfo.safeParse(body)
  if (!parsed.success) throw new ApiError('bad_response', `${cfg.coreUrl} did not answer as Yoda does`)
  return { ...parsed.data, sentAt, receivedAt }
}

async function postAsRunner(cfg: { coreUrl: string; token: string }, path: string, payload: object, f: Fetch): Promise<unknown> {
  const { status, body } = await call(f, `${cfg.coreUrl.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${cfg.token}`, accept: 'application/json', 'content-type': 'application/json', [RUNNER_VERSION_HEADER]: RUNNER_VERSION },
    body: JSON.stringify(payload),
  })
  if (status === 401) throw new ApiError('unauthorized', 'core rejected the runner token (revoked, replaced by a new pairing, or wrong)', 401)
  if (status === 404) throw new ApiError('not_found', `${cfg.coreUrl} has no ${path} (core older than 1.124.0)`, 404)
  if (status !== 200 && status !== 204) throw new ApiError(errorOf(status, body), `core answered HTTP ${status}`, status)
  return body
}

/** 1.124.0, infra runners: whether this one may update now (false: another runner of its site is updating). */
export async function updateTurn(cfg: { coreUrl: string; token: string }, f: Fetch = fetch): Promise<boolean> {
  const parsed = RunnerUpdateTurn.safeParse(await postAsRunner(cfg, '/runner/update-turn', {}, f))
  if (!parsed.success) throw new ApiError('bad_response', `${cfg.coreUrl} did not answer as Yoda does`)
  return parsed.data.go
}

/** 1.124.0, infra runners: how the automatic update is set and went, for the Runners page. */
export async function updateState(cfg: { coreUrl: string; token: string }, report: RunnerUpdateReport, f: Fetch = fetch): Promise<void> {
  await postAsRunner(cfg, '/runner/update-state', report, f)
}
