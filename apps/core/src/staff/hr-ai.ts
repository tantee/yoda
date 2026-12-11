import type { HrAiEndpointProblem } from '@yoda/shared'
import { isIP } from 'node:net'
import type { ModelEndpoint } from '../ai/models.js'
import { parseModelId } from '../ai/models.js'

/**
 * HR AI's "self-hosted only" (D7, security review M1). A provider type says nothing about where its server is: a vLLM
 * or Ollama provider may point at a cloud service, and an Ollama server runs cloud models (`gpt-oss:120b-cloud`). So
 * the draft model counts as self-hosted only when
 *
 * - its provider type is a self-hosted one (Ollama, vLLM),
 * - the host of its base URL is loopback, a private address (RFC 1918, IPv6 ULA) or on the admin's allow-list, and
 * - the model is not an Ollama cloud model.
 *
 * Pure functions; `competency.ts` applies them.
 */

/** The host of a URL, lower case, without IPv6 brackets; null when there is no URL or it does not parse. */
export function hostOf(url: string | null): string | null {
  if (!url) return null
  try {
    const h = new URL(url).hostname.toLowerCase()
    return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h
  } catch {
    return null
  }
}

function v4Octets(host: string): number[] | null {
  if (isIP(host) !== 4) return null
  return host.split('.').map(Number)
}

function v4Local(o: number[]): boolean {
  const [a, b] = o as [number, number]
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/**
 * Loopback or private: `localhost` (exactly; `*.localhost` is a name anyone's DNS may answer), 127/8, 10/8,
 * 172.16/12, 192.168/16, ::1, fc00::/7, and IPv4-mapped forms of those. Private means reachable only inside the
 * network, not that the server behind it runs there: an Ollama server on a private address can still forward a model
 * to Ollama's cloud under an alias that hides the `-cloud` tag, which only the server's administrator can rule out.
 */
export function isLocalAddress(host: string): boolean {
  if (host === 'localhost') return true
  const v4 = v4Octets(host)
  if (v4) return v4Local(v4)
  if (isIP(host) !== 6) return false
  const h = host.toLowerCase()
  if (h === '::1') return true
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h)
  if (mapped) {
    const o = v4Octets(mapped[1]!)
    return !!o && v4Local(o)
  }
  // fc00::/7: the first group has four hex digits starting fc or fd (`fd12:…`); `fd::1` is 00fd::1, not ULA.
  return /^f[cd][0-9a-f]{2}:/.test(h)
}

/** Whether HR text may go to this host: loopback, private, or named on the allow-list (exact, case-insensitive). */
export function hostAllowed(host: string | null, allow: readonly string[]): boolean {
  if (!host) return false
  return isLocalAddress(host) || allow.some((a) => a.toLowerCase() === host)
}

/** An Ollama cloud model: its tag is `cloud` or ends in `-cloud` (`gpt-oss:120b-cloud`, `kimi-k2:1t-cloud`). */
export function isCloudModel(modelId: string): boolean {
  const model = parseModelId(modelId).model.toLowerCase()
  const i = model.lastIndexOf(':')
  if (i < 0) return false
  const tag = model.slice(i + 1)
  return tag === 'cloud' || tag.endsWith('-cloud')
}

/** Why this endpoint is not self-hosted for HR AI, or null when it is. */
export function endpointProblem(ep: ModelEndpoint & { modelId: string }, allow: readonly string[]): HrAiEndpointProblem | null {
  if (!ep.selfHostedType) return 'cloud_provider'
  if (isCloudModel(ep.modelId)) return 'cloud_model'
  if (!hostAllowed(hostOf(ep.url), allow)) return 'public_host'
  return null
}

/** What HR AI remembers of the draft model, to notice a change: provider, type, host and model (never the key). */
export function endpointFingerprint(ep: (ModelEndpoint & { modelId: string }) | null): string {
  // Fixed key order: the same endpoint always gives the same string.
  return ep ? JSON.stringify({ provider: ep.provider, type: ep.type, host: hostOf(ep.url), model: ep.modelId }) : 'none'
}
