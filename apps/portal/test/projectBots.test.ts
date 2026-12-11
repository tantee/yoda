import type { Conversation, MyProjectBot } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'
import { activeBot, avatarProblem, botInitials, fileBase64, mainOwn, oaCheckKey, shortGroupId, tgCheckKey } from '../app/utils/projectBots'

const conv = (over: Partial<Conversation>): Conversation => ({
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'personal',
  ownerId: '00000000-0000-4000-8000-0000000000aa',
  ownerName: 'ผม',
  projectId: null,
  workItemId: null,
  title: 'บทสนทนาใหม่',
  lastMessageAt: null,
  unread: 0,
  pinned: false,
  archived: false,
  focusProject: null,
  hasSummary: false,
  bot: null,
  ...over,
})
const PROJECT = '00000000-0000-4000-8000-0000000000b1'
const bot: MyProjectBot = { projectId: PROJECT, projectName: 'ระบบแล็บ', name: 'น้องแล็บ', avatarUrl: null, greeting: null, conversationId: null, lastMessageAt: null, unread: 0 }

describe('project bots in the portal (1.72.0)', () => {
  it('names the Telegram check results', () => {
    expect(tgCheckKey(null)).toBe('none')
    expect(tgCheckKey('ok')).toBe('ok')
    expect(tgCheckKey('webhook_failed')).toBe('webhook_failed')
    expect(tgCheckKey('telegram_502')).toBe('other')
    for (const k of ['ok', 'auth_rejected', 'webhook_failed', 'unreachable', 'other', 'none']) {
      expect(th.bot.telegram.check).toHaveProperty(k)
      expect(en.bot.telegram.check).toHaveProperty(k)
    }
  })

  it('draws initials from Thai and Latin names', () => {
    expect(botInitials('น้องแล็บ')).toBe('น')
    expect(botInitials('เภสัชกรรม')).toBe('ภ')
    expect(botInitials('Lab Bot')).toBe('LB')
    expect(botInitials('lab')).toBe('L')
    expect(botInitials('  ')).toBe('?')
  })

  it('shortens LINE group ids and names the OA check result', () => {
    expect(shortGroupId('C0123456789abcdef0123456789abcdef')).toBe('…abcdef')
    expect(shortGroupId('Cshort')).toBe('Cshort')
    expect(oaCheckKey('ok')).toBe('ok')
    expect(oaCheckKey('auth_rejected')).toBe('auth_rejected')
    expect(oaCheckKey('line_500')).toBe('other')
    expect(oaCheckKey(null)).toBe('none')
  })

  it('refuses an avatar that is not a small PNG, JPEG or WebP', () => {
    expect(avatarProblem({ type: 'image/png', size: 1000 })).toBeNull()
    expect(avatarProblem({ type: 'image/svg+xml', size: 1000 })).toBe('type')
    expect(avatarProblem({ type: 'image/webp', size: 300 * 1024 })).toBe('size')
  })

  it('sends the avatar as base64', async () => {
    expect(await fileBase64(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])]))).toBe('iVBORw==')
  })

  it('lists bot conversations under their bot, not among the person\'s own', () => {
    const main = conv({})
    const withBot = conv({ id: '00000000-0000-4000-8000-000000000002', bot: { projectId: PROJECT, name: 'น้องแล็บ', avatarUrl: null } })
    expect(mainOwn([main, withBot]).map(c => c.id)).toEqual([main.id])
    expect(activeBot([bot], withBot)).toBe(PROJECT)
    expect(activeBot([bot], main)).toBeNull()
    expect(activeBot([], withBot)).toBeNull()
  })

  it('has every bot string in Thai and English, Thai first in the UI', () => {
    const keys = (o: Record<string, unknown>, p = ''): string[] => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? keys(v as Record<string, unknown>, `${p}${k}.`) : [`${p}${k}`]))
    expect(keys((th as Record<string, Record<string, unknown>>).bot!).sort()).toEqual(keys((en as Record<string, Record<string, unknown>>).bot!).sort())
    expect((th as { projects: { tabs: { bot: string } } }).projects.tabs.bot).toBe('บอทโครงการ')
  })
})
