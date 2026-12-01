import { ChannelError } from './index.js'

const TIMEOUT_MS = 10_000

export type ProviderReply = { status: number; body: unknown }

/**
 * POSTs JSON to a chat provider. A network failure or timeout becomes a transient `<prefix>_unreachable` /
 * `<prefix>_timeout`: the error itself is dropped, since fetch errors can carry the request URL (Telegram's
 * holds the bot token) and provider text. The caller maps the HTTP status.
 */
export async function postJson(
  fetchFn: typeof fetch,
  prefix: string,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<ProviderReply> {
  let res: Response
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    const name = (err as { name?: unknown })?.name
    throw new ChannelError(name === 'TimeoutError' || name === 'AbortError' ? `${prefix}_timeout` : `${prefix}_unreachable`, false)
  }
  let parsed: unknown = null
  try {
    parsed = await res.json()
  } catch {
    // A non-JSON body (a proxy's error page) is ignored; the status decides.
  }
  return { status: res.status, body: parsed }
}

/** 429, 408 and 5xx are worth retrying; any other non-2xx (400, 401, 403, 404…) will fail the same way again. */
export function statusError(prefix: string, status: number): ChannelError {
  const transient = status === 429 || status === 408 || status >= 500
  return new ChannelError(`${prefix}_${status}`, !transient)
}

const DOWNLOAD_TIMEOUT_MS = 60_000

/** A downloaded file: its bytes and the type the provider gave (lower case, without parameters). */
export type Download = { status: number; type: string; buf: Buffer }

/**
 * GETs a file from a chat provider (LINE content API, Telegram file download), reading at most `maxBytes`: a larger
 * file stops the read and throws `<prefix>_too_large` (permanent). Network failures are mapped as in `postJson`
 * (the URL may carry the Telegram bot token, so the error itself is dropped).
 */
export async function getBinary(
  fetchFn: typeof fetch,
  prefix: string,
  url: string,
  maxBytes: number,
  headers: Record<string, string> = {},
): Promise<Download> {
  let res: Response
  try {
    res = await fetchFn(url, { headers, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  } catch (err) {
    const name = (err as { name?: unknown })?.name
    throw new ChannelError(name === 'TimeoutError' || name === 'AbortError' ? `${prefix}_timeout` : `${prefix}_unreachable`, false)
  }
  const type = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim().toLowerCase()
  if (res.status < 200 || res.status >= 300) {
    await res.body?.cancel().catch(() => {})
    return { status: res.status, type, buf: Buffer.alloc(0) }
  }
  const declared = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {})
    throw new ChannelError(`${prefix}_too_large`, true)
  }
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of res.body ?? []) {
      size += (chunk as Uint8Array).byteLength
      if (size > maxBytes) throw new ChannelError(`${prefix}_too_large`, true)
      chunks.push(Buffer.from(chunk as Uint8Array))
    }
  } catch (err) {
    if (err instanceof ChannelError) {
      await res.body?.cancel().catch(() => {})
      throw err
    }
    throw new ChannelError(`${prefix}_unreachable`, false)
  }
  return { status: res.status, type, buf: Buffer.concat(chunks) }
}
