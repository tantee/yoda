// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import type { Bulletin, BulletinAcks, BulletinList } from '@yoda/shared'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import BulletinPanel from '../app/components/project/BulletinPanel.vue'
import { apiCalls, resetStates, setApiResponder } from './support/imports'

/** The project's bulletin board, against a small in-memory board. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never

const PROJECT = '00000000-0000-4000-8000-0000000000b1'
const BASE = `/projects/${PROJECT}/bulletins`
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const post = (n: number, over: Partial<Bulletin> = {}): Bulletin => ({
  id: uuid(n), projectId: PROJECT, author: { id: uuid(900), name: 'วิภา ทองดี' }, title: `ประกาศ ${n}`, body: 'ปิดระบบ **คืนนี้**', pinned: false,
  createdAt: '2026-12-24T01:00:00.000Z', editedAt: null, ackedAt: null, needsAck: true, ackedCount: 1, audienceCount: 3,
  canEdit: false, canDelete: false, canPin: false, canSeePending: false, ...over,
})

let board: Bulletin[]
let rights: { canPost: boolean; canPin: boolean }
let names: BulletinAcks
let fail: { method: string; error: unknown } | null
let w: VueWrapper

const calls = (method: string) => (apiCalls as { url: string; opts?: { method?: string; body?: unknown } }[]).filter((c) => c.opts?.method === method)
function answer(url: string, raw?: unknown): unknown {
  const opts = (raw ?? {}) as { method?: string; body?: Record<string, unknown>; query?: { filter: string; limit: number } }
  const method = opts.method ?? 'GET'
  if (fail?.method === method) throw fail.error
  if (url === BASE && method === 'GET') {
    const unacked = board.filter((b) => b.needsAck)
    const found = opts.query!.filter === 'unacked' ? unacked : board
    return { items: found.slice(0, opts.query!.limit).map((b) => ({ ...b })), matching: found.length, total: board.length, unacked: unacked.length, ...rights } satisfies BulletinList
  }
  if (url.endsWith('/acks')) return names
  const b = board.find((x) => url.includes(x.id))
  if (url.endsWith('/ack')) Object.assign(b!, { needsAck: false, ackedAt: '2026-12-24T02:00:00.000Z', ackedCount: b!.ackedCount + 1 })
  if (method === 'DELETE') board = board.filter((x) => x !== b)
  if (method === 'PATCH') Object.assign(b!, opts.body)
  return undefined
}
const byId = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`)
async function click(id: string) {
  byId(id)!.click()
  await flushPromises()
}
async function type(id: string, value: string) {
  const field = byId(id)!.querySelector<HTMLInputElement>('input, textarea:not([readonly])')!
  field.value = value
  field.dispatchEvent(new Event('input'))
  await flushPromises()
}
async function open() {
  w = mount(BulletinPanel, { props: { projectId: PROJECT }, global: { plugins: [createVuetify({ components, directives })], stubs: { NuxtLink: true, WorkspaceMermaid: true, WorkspaceDocumentScreen: true } }, attachTo: document.body })
  await flushPromises()
}

beforeEach(() => {
  board = [post(1, { pinned: true }), post(2, { needsAck: false, ackedAt: '2026-12-24T01:30:00.000Z' })]
  rights = { canPost: true, canPin: false }
  names = { acked: [{ id: uuid(901), name: 'เดฟ', at: '2026-12-24T01:30:00.000Z' }], pending: null }
  fail = null
  apiCalls.length = 0
  setApiResponder(answer)
})
afterEach(() => {
  w.unmount()
  setApiResponder(null)
  resetStates()
  document.body.innerHTML = ''
})

describe('project bulletin board', () => {
  it('lists the posts with author, Markdown text, pin and the reader\'s own state', async () => {
    await open()
    const cards = w.findAll('[data-testid="bulletin"]')
    expect(cards.map((c) => c.get('[data-testid="bulletin-title"]').text())).toEqual(['ประกาศ 1', 'ประกาศ 2'])
    expect(cards[0]!.get('[data-testid="bulletin-author"]').text()).toBe('วิภา ทองดี')
    expect(cards[0]!.get('[data-testid="markdown"]').html()).toContain('<strong>คืนนี้</strong>')
    expect(cards[0]!.find('[data-testid="bulletin-pinned"]').exists()).toBe(true)
    expect(cards[0]!.find('[data-testid="bulletin-ack"]').exists()).toBe(true)
    expect(cards[1]!.find('[data-testid="bulletin-ack"]').exists()).toBe(false)
    expect(cards[1]!.get('[data-testid="bulletin-acked"]').text()).toContain('bulletin.ackedAt(at=2026-12-24T01:30:00.000Z)')
    for (const tool of ['pin', 'edit', 'delete']) expect(w.find(`[data-testid="bulletin-${tool}"]`).exists(), tool).toBe(false)
    expect(w.emitted('counts')).toEqual([[{ total: 2, unacked: 1 }]])
  })

  it('never renders a post\'s HTML', async () => {
    board = [post(1, { body: '<img src=x onerror=alert(1)> [x](javascript:alert(1))' })]
    await open()
    const text = w.get('[data-testid="markdown"]')
    expect(text.find('img').exists()).toBe(false)
    expect(text.find('a').exists()).toBe(false)
  })

  it('acknowledges a post and updates the card and the tab\'s count', async () => {
    await open()
    await click('bulletin-ack')
    expect(calls('POST').map((c) => c.url)).toEqual([`${BASE}/${uuid(1)}/ack`])
    expect(w.find('[data-testid="bulletin-ack"]').exists()).toBe(false)
    expect(w.findAll('[data-testid="bulletin-acked"]')).toHaveLength(2)
    expect(w.findAll('[data-testid="bulletin-count"]')[0]!.text()).toBe('bulletin.ackCount(n=2,total=3)')
    expect(w.emitted('counts')!.at(-1)).toEqual([{ total: 2, unacked: 0 }])
  })

  it('says when an acknowledgement failed and keeps the button', async () => {
    await open()
    fail = { method: 'POST', error: { data: { error: 'invalid_state', reason: 'project_archived' } } }
    await click('bulletin-ack')
    expect(byId('bulletin-error')!.textContent).toContain('errors.projectArchived')
    expect(byId('bulletin-ack')).not.toBeNull()
  })

  it('filters to the unacknowledged posts, which empty as they are acknowledged', async () => {
    await open()
    await click('bulletin-filter-unacked')
    expect(w.findAll('[data-testid="bulletin-title"]').map((x) => x.text())).toEqual(['ประกาศ 1'])
    await click('bulletin-ack')
    expect(byId('bulletin-all-acked')).not.toBeNull()
    await click('bulletin-filter-all')
    expect(w.findAll('[data-testid="bulletin"]')).toHaveLength(2)
  })

  it('shows who acknowledged, and who has not only when core says so', async () => {
    board = [post(1)]
    await open()
    await click('bulletin-count')
    expect(byId('bulletin-names-acked')!.textContent).toContain('เดฟ')
    expect(byId('bulletin-names-pending')).toBeNull()
    await click('bulletin-count')
    names = { ...names, pending: [{ id: uuid(902), name: 'คิวซี' }] }
    await click('bulletin-count')
    expect(byId('bulletin-names-pending')!.textContent).toContain('คิวซี')
  })

  it('writes a post: both fields needed, trimmed, the pin only offered to a PM', async () => {
    await open()
    await click('bulletin-new')
    expect(byId('bulletin-form-pin')).toBeNull()
    expect(byId('bulletin-form-save')!.hasAttribute('disabled')).toBe(true)
    await type('bulletin-form-title', '  หยุดปีใหม่ ')
    expect(byId('bulletin-form-save')!.hasAttribute('disabled')).toBe(true)
    await type('bulletin-form-body', 'ทีมหยุด 31 ธ.ค.')
    await click('bulletin-form-save')
    expect(calls('POST')).toMatchObject([{ url: BASE, opts: { body: { title: 'หยุดปีใหม่', body: 'ทีมหยุด 31 ธ.ค.' } } }])
    expect(calls('POST')[0]!.opts!.body).not.toHaveProperty('pinned')
  })

  it('a PM may pin while writing; a failed save keeps the text', async () => {
    rights.canPin = true
    await open()
    await click('bulletin-new')
    await type('bulletin-form-title', 'x')
    await type('bulletin-form-body', 'y')
    byId('bulletin-form-pin')!.querySelector('input')!.click()
    await flushPromises()
    fail = { method: 'POST', error: { data: { error: 'invalid_state', reason: 'project_archived' } } }
    await click('bulletin-form-save')
    expect(byId('bulletin-form-error')!.textContent).toContain('errors.projectArchived')
    expect(byId('bulletin-form-title')!.querySelector('input')!.value).toBe('x')
    expect(calls('POST')[0]!.opts!.body).toEqual({ title: 'x', body: 'y', pinned: true })
  })

  it('edits, pins and deletes where allowed', async () => {
    board = [post(1, { needsAck: false, canEdit: true, canDelete: true, canPin: true })]
    await open()
    await click('bulletin-pin')
    expect(calls('PUT')).toMatchObject([{ url: `${BASE}/${uuid(1)}/pin`, opts: { body: { pinned: true } } }])
    await click('bulletin-edit')
    expect(byId('bulletin-form-title')!.querySelector('input')!.value).toBe('ประกาศ 1')
    expect(byId('bulletin-form-save')!.hasAttribute('disabled')).toBe(true)
    await type('bulletin-form-title', 'ใหม่')
    await click('bulletin-form-save')
    expect(calls('PATCH')).toMatchObject([{ url: `${BASE}/${uuid(1)}`, opts: { body: { title: 'ใหม่', body: 'ปิดระบบ **คืนนี้**' } } }])
    expect(w.get('[data-testid="bulletin-title"]').text()).toBe('ใหม่')
    await click('bulletin-delete')
    expect(calls('DELETE')).toEqual([])
    await click('bulletin-delete-ok')
    expect(calls('DELETE').map((c) => c.url)).toEqual([`${BASE}/${uuid(1)}`])
    expect(byId('bulletin-empty')).not.toBeNull()
  })

  it('starts with three, shows more on request and folds a long post', async () => {
    board = [post(1, { body: 'ยาว '.repeat(200) }), ...Array.from({ length: 13 }, (_, i) => post(i + 2))]
    await open()
    expect(w.findAll('[data-testid="bulletin"]')).toHaveLength(3)
    await click('bulletin-more')
    expect(w.findAll('[data-testid="bulletin"]')).toHaveLength(13)
    await click('bulletin-more')
    expect(w.findAll('[data-testid="bulletin"]')).toHaveLength(14)
    expect(byId('bulletin-more')).toBeNull()
    await click('bulletin-less')
    expect(w.findAll('[data-testid="bulletin"]')).toHaveLength(3)

    expect(w.findAll('[data-testid="bulletin-unfold"]')).toHaveLength(1)
    expect(byId('bulletin-text')!.className).toContain('bulletin__fold')
    await click('bulletin-unfold')
    expect(byId('bulletin-text')!.className).not.toContain('bulletin__fold')
  })

  it('an empty board invites a post, an archived one is not shown, and a failed load can be retried', async () => {
    board = []
    rights = { canPost: false, canPin: false }
    await open()
    expect(byId('bulletin-panel')).toBeNull()
    w.unmount()
    fail = { method: 'GET', error: { statusCode: 500 } }
    await open()
    fail = null
    rights.canPost = true
    await click('error-retry')
    expect(byId('bulletin-empty')).not.toBeNull()
    expect(byId('bulletin-new')).not.toBeNull()
  })
})

describe('project page', () => {
  const read = (f: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../app', f), 'utf8')
  it('has the board on top of the status tab, not a tab of its own, and its count on that tab', () => {
    const status = read('components/status/ProjectTab.vue')
    expect(status.indexOf('<ProjectBulletinPanel')).toBeGreaterThan(0)
    expect(status.indexOf('<ProjectBulletinPanel')).toBeLessThan(status.indexOf('<StatusKpiTiles'))
    const page = read('pages/projects/[id]/index.vue')
    expect(page).not.toContain('value="bulletin"')
    expect(page).toMatch(/v-if="unackedBulletins"[^>]*data-testid="tab-status-bulletins"/)
  })
})
