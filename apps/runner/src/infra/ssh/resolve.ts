import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { refusedIp } from '@yoda/shared'

/** Every address a name resolves to (the system resolver, as ssh would use it). */
export type Resolve = (name: string) => Promise<string[]>

export const systemResolve: Resolve = async (name) => (await lookup(name, { all: true, verbatim: true })).map((a) => a.address)

export type CheckedAddress = { ok: true; ip: string; ips: string[] } | { ok: false; reason: 'address_refused' | 'unreachable'; detail: string }

/**
 * Re-check of #280, A9: the address Add server connects to, resolved here and checked before anything is sent. A name
 * that resolves to loopback, link-local or unspecified addresses (any of them) is refused; otherwise the first address
 * is the one ssh connects to, then the next ones in order when it cannot be reached (1.121.1), so a second lookup cannot
 * point it somewhere else. Private addresses are allowed.
 */
export async function checkedAddress(address: string, resolve: Resolve = systemResolve, refused: (ip: string) => boolean = refusedIp): Promise<CheckedAddress> {
  const a = address.trim().replace(/^\[|\]$/g, '')
  let ips: string[]
  if (isIP(a)) ips = [a]
  else {
    try {
      ips = (await resolve(a)).filter((ip) => isIP(ip))
    } catch {
      return { ok: false, reason: 'unreachable', detail: 'the name does not resolve' }
    }
  }
  if (!ips.length) return { ok: false, reason: 'unreachable', detail: 'the name does not resolve' }
  // A literal is checked as the resolver reads it too: 127.1 is not `isIP`, but the resolver returns 127.0.0.1.
  const bad = ips.find((ip) => refused(ip))
  if (bad || refused(a)) return { ok: false, reason: 'address_refused', detail: `${address} is ${bad ?? a}: loopback, link-local or unspecified` }
  return { ok: true, ip: ips[0]!, ips }
}
