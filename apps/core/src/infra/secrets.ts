import { findSecret, findSecretInAttributes, redactSecrets, type AttrValue, type SecretRef } from '@yoda/shared'
import { HttpError } from '../auth/plugin.js'

/**
 * Yoda stores references to secrets, never their values (docs/design/infra-assets-proposal.md §4, D3). Every write of
 * an asset or a source passes here; the error names the field and the kind of problem, never the value.
 */
export const secretRefused = (field: string, why: string) =>
  new HttpError(422, { error: 'secret_value', reason: `${field}: looks like ${why}; store a secret reference (where it lives) instead` })

type Checked = {
  name?: string
  title?: string | null
  notes?: string
  attributes?: Record<string, AttrValue>
  secretRefs?: SecretRef[]
  owners?: { team?: string | null }[]
  repos?: { repo: string; path?: string | null }[]
}

/** Throws `secret_value` (422) for the first field that looks like a secret. */
export function assertNoSecrets(v: Checked): void {
  const plain: [string, string | null | undefined][] = [
    ['name', v.name],
    ['title', v.title],
    ['notes', v.notes],
    ...(v.owners ?? []).map((o, i): [string, string | null | undefined] => [`owners.${i}.team`, o.team]),
    ...(v.repos ?? []).flatMap((r, i): [string, string | null | undefined][] => [
      [`repos.${i}.repo`, r.repo],
      [`repos.${i}.path`, r.path],
    ]),
  ]
  for (const [field, value] of plain) {
    const why = value ? findSecret(value) : null
    if (why) throw secretRefused(field, why)
  }
  if (v.attributes) {
    const hit = findSecretInAttributes(v.attributes)
    if (hit) throw secretRefused(`attributes.${hit.key}`, hit.why)
  }
  for (const [i, r] of (v.secretRefs ?? []).entries()) {
    // A reference names a place ("kv/appt/db", "APPCTL_CI_TOKEN"); a pasted value is refused.
    const why = findSecret(r.ref) ?? findSecret(r.name)
    if (why) throw secretRefused(`secretRefs.${i}`, why)
  }
}

/**
 * Drops attributes that look like secrets from a collector's or importer's snapshot (§4: core re-checks what the
 * runner scrubbed). Returns the clean attributes and the names of those dropped.
 */
export function scrubAttributes(attrs: Record<string, AttrValue>): { clean: Record<string, AttrValue>; dropped: string[] } {
  const clean: Record<string, AttrValue> = {}
  const dropped: string[] = []
  for (const [k, v] of Object.entries(attrs)) {
    if (findSecret(typeof v === 'string' ? v : String(v), k)) dropped.push(k)
    else clean[k] = v
  }
  return { clean, dropped }
}

/**
 * A collector's free text (an item's name or key, a runner's error) as it may be stored: secret-looking parts
 * masked (`redactSecrets`), or null when something still looks like a secret.
 */
export function scrubText(text: string): string | null {
  const masked = redactSecrets(text)
  return findSecret(masked) ? null : masked
}
