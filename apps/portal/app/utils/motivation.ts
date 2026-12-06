import type { KudosTag } from '@yoda/shared'

/** A ทำได้ดี / ขอบคุณทีม being written with an approval (task views §6.2): sent only when on, with a tag or a note. */
export type KudosDraft = { on: boolean; tags: KudosTag[]; note: string }

/** What goes with the approval (`kudos`), or null when there is nothing to send. */
export function kudosPayload(k: KudosDraft): { tags: KudosTag[]; note: string } | null {
  const note = k.note.trim()
  return k.on && (k.tags.length || note) ? { tags: [...new Set(k.tags)].slice(0, 5), note: note.slice(0, 500) } : null
}
