import { PROJECT_BOT_AVATAR_MAX, PROJECT_BOT_AVATAR_TYPES, type Conversation, type MyProjectBot } from '@yoda/shared'

/**
 * Project bots (บอทโครงการ, 1.72.0): the portal's helpers for the project page's bot section and the chat list.
 */

/** The avatar's stand-in: the name's first letters (two Latin initials, or the first Thai consonant). */
export function botInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return '?'
  // Thai: the first consonant (leading vowels, vowel and tone marks skipped).
  if (/^[\u0E00-\u0E7F]/.test(words[0]!)) return [...words[0]!].find(c => /[\u0E01-\u0E2E]/.test(c)) ?? words[0]!.charAt(0)
  return words.slice(0, 2).map(w => [...w][0]!.toUpperCase()).join('')
}

/** A LINE group id is long and meaningless to people: its last six characters. */
export const shortGroupId = (id: string) => (id.length > 8 ? `…${id.slice(-6)}` : id)

/** Why an avatar file is refused (an i18n key under `bot.avatar`), or null when it can be sent. */
export function avatarProblem(file: { type: string; size: number }): 'type' | 'size' | null {
  if (!(PROJECT_BOT_AVATAR_TYPES as readonly string[]).includes(file.type)) return 'type'
  if (file.size > PROJECT_BOT_AVATAR_MAX) return 'size'
  return null
}

/** A file's bytes as base64 (the avatar's upload body). */
export async function fileBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** The OA check result as an i18n key under `bot.oa.check`. */
export function oaCheckKey(result: string | null): string {
  if (!result) return 'none'
  return ['ok', 'auth_rejected', 'unreachable'].includes(result) ? result : 'other'
}

/** The i18n key of the own Telegram bot's last check result. */
export function tgCheckKey(result: string | null): string {
  if (!result) return 'none'
  return ['ok', 'auth_rejected', 'webhook_failed', 'unreachable', 'main_bot', 'in_use'].includes(result) ? result : 'other'
}

/** The chat list's own conversations, without the project bots' (they have their own section). */
export const mainOwn = (list: Conversation[]) => list.filter(c => !c.bot)

/** The bot entry the open conversation belongs to (highlighted in the list). */
export function activeBot(bots: MyProjectBot[], selected: Conversation | null): string | null {
  return selected?.bot ? (bots.find(b => b.projectId === selected.bot!.projectId)?.projectId ?? null) : null
}
