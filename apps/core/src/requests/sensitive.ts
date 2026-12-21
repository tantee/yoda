import { HttpError } from '../auth/plugin.js'
import { thaiIdValid } from '../workspace/mock.js'

/**
 * 1.113.2 (re-review of PR #223, N2): Thai national ID numbers in the request text phase C added. Thirteen digits
 * (spaces or dashes allowed between them) whose check digit holds; a longer run of digits is not one.
 */
const CANDIDATE = /(?<![\d-])\d(?:[ -]?\d){12}(?![\d-])/g

export function thaiIdsIn(text: string): string[] {
  return [...text.matchAll(CANDIDATE)].map((m) => m[0]).filter((v) => thaiIdValid(v.replace(/\D/g, '')))
}

/** Text taken in without a person to ask (an imported issue): every national ID becomes `X-XXXX-XXXXX-XX-X`. */
export function maskThaiIds(text: string): { text: string; masked: number } {
  let masked = 0
  const out = text.replace(CANDIDATE, (v) => {
    if (!thaiIdValid(v.replace(/\D/g, ''))) return v
    masked++
    return v.replace(/\d/g, 'X')
  })
  return { text: out, masked }
}

/** Text a person writes (a merge, the parts of a split, a co-requester's note): refused until the ID is taken out. */
export function refuseThaiIds(...texts: (string | null | undefined)[]): void {
  if (texts.some((t) => t && thaiIdsIn(t).length)) throw new HttpError(422, { error: 'invalid_state', reason: 'thai_id' })
}
