/**
 * 1.102.0: a project's mark: a small square with its initials in a colour of its own, so rows of one project read as one
 * at a glance. The colour comes from the project id (stable, no setting), from a muted palette in the portal's blues,
 * teals and slate greys; every one keeps white initials above 4.5:1.
 */
export const PROJECT_PALETTE = ['#1E4E9C', '#2563EB', '#0E7490', '#475569', '#3730A3', '#0F766E', '#1D4ED8', '#334155'] as const

/** A stable colour for a project id. */
export function projectColor(id: string): string {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return PROJECT_PALETTE[h % PROJECT_PALETTE.length]!
}

// Thai vowels written before their consonant: an initial is the consonant, never the vowel.
const LEADING_VOWEL = /^[\u0E40-\u0E44]/
// Words most Thai project names start with ("ระบบนัด", "โครงการ…"): the initial comes from what follows.
const THAI_PREFIX = /^(ระบบ|โครงการ|งาน)(?=[\u0E00-\u0E7F])/

/** Up to two initials: the first letters of the first two words (T-HIS → TH, Lab report → LR), one for Thai names (ระบบนัด → น). */
export function projectInitials(name: string): string {
  const words = name.trim().replace(THAI_PREFIX, '').split(/[\s\-_/.·]+/).filter(Boolean)
  if (!words.length) return '?'
  const first = (w: string) => [...w.replace(LEADING_VOWEL, '')][0] ?? ''
  const a = first(words[0]!)
  if (/[\u0E00-\u0E7F]/.test(a)) return a
  if (!words[1]) return [...words[0]!].slice(0, 2).join('').toUpperCase()
  const b = first(words[1])
  return (/[\u0E00-\u0E7F]/.test(b) ? a : a + b).toUpperCase()
}
