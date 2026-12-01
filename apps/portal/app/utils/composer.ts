/**
 * The chat composer's attachment chips. A message's attachments are numbered in the order they were added
 * (`#1`, `#2`, ...), the same numbers the secretary sees; the text refers to them with tokens such as
 * `[รูป #1]` / `[Image #1]` (images) and `[ไฟล์ #2]` / `[File #2]` (other files), drawn as chips.
 */

export type ChipKind = 'image' | 'file'
export type Segment = { text: string } | { chip: string; kind: ChipKind; n: number }

const WORDS: Record<ChipKind, { th: string; en: string }> = {
  image: { th: 'รูป', en: 'Image' },
  file: { th: 'ไฟล์', en: 'File' },
}
const TOKEN = /\[(รูป|Image|ไฟล์|File) #(\d{1,2})\]/g

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
export const isImageType = (type: string) => IMAGE_TYPES.has(type)

/** The chip token for attachment `n`, in the portal's language. */
export function chipToken(kind: ChipKind, n: number, locale: string): string {
  return `[${locale === 'th' ? WORDS[kind].th : WORDS[kind].en} #${n}]`
}

/** `text` with `token` put at `pos` (the caret), spaced from its neighbours; the new caret position too. */
export function insertToken(text: string, pos: number, token: string): { text: string; caret: number } {
  const at = Math.max(0, Math.min(pos, text.length))
  const before = text.slice(0, at)
  const after = text.slice(at)
  const lead = before && !/\s$/.test(before) ? ' ' : ''
  const trail = after && !/^\s/.test(after) ? ' ' : after ? '' : ' '
  const out = `${before}${lead}${token}${trail}${after}`
  return { text: out, caret: before.length + lead.length + token.length + trail.length }
}

/** Attachment `n` removed: its chips go (with one space), and later numbers move down by one. */
export function removeAttachmentRef(text: string, n: number): string {
  return text
    .replace(TOKEN, (m, word: string, num: string) => {
      const k = Number(num)
      if (k === n) return '\u0000'
      return k > n ? `[${word} #${k - 1}]` : m
    })
    .replace(/ ?\u0000 ?/g, (m) => (m.length === 3 ? ' ' : ''))
}

/** The text as plain pieces and chips (for drawing the composer's chips and a sent message). */
export function segments(text: string): Segment[] {
  const out: Segment[] = []
  let last = 0
  for (const m of text.matchAll(TOKEN)) {
    if (m.index! > last) out.push({ text: text.slice(last, m.index) })
    const word = m[1]!
    out.push({ chip: m[0], kind: word === 'รูป' || word === 'Image' ? 'image' : 'file', n: Number(m[2]) })
    last = m.index! + m[0].length
  }
  if (last < text.length) out.push({ text: text.slice(last) })
  return out
}

/** The file name's extension in capitals (a thumbnail's label for files that are not images). */
export function extensionLabel(fileName: string): string {
  const ext = fileName.match(/\.([a-z0-9]{1,5})$/i)?.[1]
  return ext ? ext.toUpperCase() : 'FILE'
}
