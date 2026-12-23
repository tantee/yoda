import { HANDOFF_CODE_ALPHABET, HANDOFF_TOKEN_PREFIX, OUTSIDE_LINK_TOKEN_PREFIX, normalizeHandoffCode } from '@yoda/shared'
import { createHash, randomBytes, randomInt } from 'node:crypto'

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** A one-time code (`XXXX-XXXX`, 31^8 ≈ 8.5e11): only its SHA-256 (of the normalized form) is stored. */
export function newHandoffCode(): { code: string; hash: string } {
  let raw = ''
  for (let i = 0; i < 8; i++) raw += HANDOFF_CODE_ALPHABET[randomInt(HANDOFF_CODE_ALPHABET.length)]
  return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, hash: codeHash(raw) }
}

export function codeHash(code: string): string {
  return sha256(`handoff-code:${normalizeHandoffCode(code)}`)
}

/** A handoff token: shown once to the CLI, only `hash` and `prefix` are stored, never logged. */
export function newHandoffToken(): { token: string; hash: string; prefix: string } {
  const token = HANDOFF_TOKEN_PREFIX + randomBytes(32).toString('base64url')
  return { token, hash: sha256(token), prefix: token.slice(0, 12) }
}

/**
 * A hand-back link token (`yoda_ob_…`): 256 bits, shown once when the link is created/regenerated; only its
 * domain-separated SHA-256 is stored. Never put in events, logs or task views.
 */
export function newOutsideLinkToken(): { token: string; hash: string } {
  const token = OUTSIDE_LINK_TOKEN_PREFIX + randomBytes(32).toString('base64url')
  return { token, hash: outsideLinkTokenHash(token) }
}

export function outsideLinkTokenHash(token: string): string {
  return sha256(`outside-link:${token}`)
}
