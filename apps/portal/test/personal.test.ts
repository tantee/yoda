// @vitest-environment happy-dom
import type { ActionCard, PersonalEntry, PersonalEntryDraft } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import PersonalCard from '../app/components/meetings/PersonalCard.vue'
import PersonalEntryDialog from '../app/components/meetings/PersonalEntryDialog.vue'
import { blankForm, filterEvents, formFrom, loadGroups, personalBody, personalRepeatText, personalTimes, saveGroups } from '../app/utils/personal'
import { translate, useDateFormat, useI18n } from './support/imports'

/** 1.71.0, นัดหมายส่วนตัว: the calendar's legend filter, the entry form, the chat card and the entry dialog. */

const ENTRY = '11111111-1111-4111-8111-111111111111'
const MSG = '22222222-2222-4222-8222-222222222222'

describe('calendar groups', () => {
  it('filters by group; holidays always show', () => {
    const evs = [{ kind: 'meeting' }, { kind: 'personal' }, { kind: 'due' }, { kind: 'holiday' }, { kind: 'away' }] as const
    expect(filterEvents(evs, new Set(['personal'])).map(e => e.kind)).toEqual(['personal', 'holiday'])
    expect(filterEvents(evs, new Set()).map(e => e.kind)).toEqual(['holiday'])
  })
  it('remembers the shown groups, and shows everything when nothing (or garbage) is kept', () => {
    const store = new Map<string, string>()
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }
    expect(loadGroups(storage).size).toBe(5)
    saveGroups(storage, new Set(['meetings', 'personal']))
    expect([...loadGroups(storage)]).toEqual(['meetings', 'personal'])
    store.set('yoda.calendar.groups', '{oops')
    expect(loadGroups(storage).size).toBe(5)
    expect(loadGroups(null).size).toBe(5)
  })
})

describe('the entry form', () => {
  it('turns times into Bangkok instants; an end before the start runs past midnight', () => {
    expect(personalTimes({ allDay: false, day: '2026-12-12', endDay: '', start: '14:00', end: '15:30' })).toEqual({ allDay: false, startsAt: '2026-12-12T07:00:00.000Z', endsAt: '2026-12-12T08:30:00.000Z' })
    expect(personalTimes({ allDay: false, day: '2026-12-12', endDay: '', start: '22:00', end: '01:00' })).toEqual({ allDay: false, startsAt: '2026-12-12T15:00:00.000Z', endsAt: '2026-12-12T18:00:00.000Z' })
    expect(personalTimes({ allDay: false, day: '2026-12-12', endDay: '', start: '10:00', end: '10:00' })).toBeNull()
    expect(personalTimes({ allDay: true, day: '2026-12-12', endDay: '2026-12-14', start: '', end: '' })).toEqual({ allDay: true, startDate: '2026-12-12', endDate: '2026-12-14' })
    expect(personalTimes({ allDay: true, day: '2026-12-12', endDay: '2026-12-10', start: '', end: '' })).toBeNull()
  })
  it('builds the body, and refuses a missing title, a plain-http link or an unfinished repeat', () => {
    const f = { ...blankForm('2026-12-12', '14:00', '15:00'), title: ' นัดหมอฟัน ', location: 'คลินิก', reminders: [60] }
    expect(personalBody(f)).toMatchObject({ title: 'นัดหมอฟัน', location: 'คลินิก', visibility: 'private', busy: true, reminderMinutes: [60], repeat: null, onlineUrl: null })
    expect(personalBody({ ...f, title: ' ' })).toBeNull()
    expect(personalBody({ ...f, onlineUrl: 'http://x.example' })).toBeNull()
    expect(personalBody({ ...f, repeat: { freq: 'weekly', interval: 1, weekdays: [3, 1, 1], end: 'until', until: '', count: 10 } })).toBeNull()
    expect(personalBody({ ...f, repeat: { freq: 'weekly', interval: 2, weekdays: [3, 1, 1], end: 'count', until: '', count: 5 } })?.repeat).toEqual({ freq: 'weekly', interval: 2, weekdays: [1, 3], until: null, count: 5 })
  })
  it('fills the form from an entry, or the day of a repeat that was opened; all-day ends are the last day', () => {
    const d: PersonalEntryDraft = { title: 'ยิม', allDay: false, startsAt: '2026-12-07T11:00:00.000Z', endsAt: '2026-12-07T12:00:00.000Z', location: '', onlineUrl: null, notes: '', visibility: 'visible', busy: true, reminderMinutes: [15], repeat: { freq: 'weekly', interval: 1, weekdays: [1], until: null, count: null } }
    const f = formFrom(d, { start: '2026-12-14T11:00:00.000Z', end: '2026-12-14T12:00:00.000Z' })
    expect(f).toMatchObject({ day: '2026-12-14', start: '18:00', end: '19:00', visible: true, repeat: { freq: 'weekly', weekdays: [1], end: 'never' } })
    const day = formFrom({ ...d, allDay: true, startsAt: '2026-12-24T17:00:00.000Z', endsAt: '2026-12-26T17:00:00.000Z', repeat: null })
    expect(day).toMatchObject({ allDay: true, day: '2026-12-25', endDay: '2026-12-26', repeat: { freq: 'none' } })
  })
  it('says how an entry repeats', () => {
    expect(personalRepeatText({ freq: 'weekly', interval: 1, weekdays: [], until: null, count: 4 }, '2026-12-11', translate)).toBe('personal.repeat.text.weekly(n=1,days=meetings.weekday.5,day=11) · personal.repeat.text.count(n=4)')
    expect(personalRepeatText({ freq: 'monthly', interval: 1, weekdays: [], until: '2027-06-30', count: null }, '2026-12-11', translate)).toContain('personal.repeat.text.until(date=2027-06-30)')
  })
})

// --- Components -------------------------------------------------------------------------------------------------------

function stub(handler: (url: string, opts?: { method?: string; body?: unknown; query?: unknown }) => unknown) {
  const api = vi.fn(async (url: string, opts?: { method?: string; body?: unknown; query?: unknown }) => handler(url, opts))
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('useMe', () => ({ me: ref({ id: 'me', isStaff: true }) }))
  vi.stubGlobal('useDateFormat', useDateFormat)
  vi.stubGlobal('errorKey', () => 'errors.generic')
  for (const [k, v] of Object.entries({ ref, computed, watch, onMounted, onBeforeUnmount, useI18n })) vi.stubGlobal(k, v)
  return api
}

const AppDialog = {
  props: ['modelValue', 'title'],
  template: '<div v-if="modelValue" class="app-dialog"><h2>{{ title }}</h2><slot /><div class="actions"><slot name="actions" /></div></div>',
}
const mountIt = (c: unknown, props: Record<string, unknown>) =>
  mount(c as never, {
    props,
    global: { plugins: [createVuetify({ components, directives })], stubs: { AppDialog, MeetingsPersonalEntryDialog: { props: ['modelValue', 'card'], template: '<div v-if="modelValue" data-testid="edit-dialog" />' }, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } },
    attachTo: document.body,
  })

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const draft = (o: Partial<PersonalEntryDraft> = {}): PersonalEntryDraft => ({
  title: 'นัดหมอฟัน', allDay: false, startsAt: '2026-12-12T07:00:00.000Z', endsAt: '2026-12-12T08:00:00.000Z', location: 'คลินิก', onlineUrl: null, notes: '', visibility: 'private', busy: true, reminderMinutes: [60], repeat: null, ...o,
})
const card = (o: Partial<Extract<ActionCard, { type: 'personal_entry' }>> = {}): Extract<ActionCard, { type: 'personal_entry' }> => ({
  type: 'personal_entry', action: 'create', entryId: null, occurrence: null, scope: 'all', draft: draft(), before: null, conflicts: [], done: false, ...o,
})

describe('PersonalCard', () => {
  it('shows what will be added and confirms it with one tap (its place among the cards)', async () => {
    const api = stub(() => ({ entryId: ENTRY }))
    const w = mountIt(PersonalCard, { card: card({ conflicts: ['ประชุมทีม 14:30–15:00'] }), messageId: MSG, n: 1 })
    expect(w.get('[data-testid="personal-card-kind"]').text()).toBe('personal.card.ready.create')
    expect(w.get('[data-testid="personal-card-when"]').text()).toContain('14:00–15:00')
    expect(w.get('[data-testid="personal-card-conflicts"]').text()).toContain('ประชุมทีม')
    await w.get('[data-testid="personal-card-confirm"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/messages/${MSG}/personal-entry`, { method: 'POST', body: { n: 1 } })
    expect(w.get('[data-testid="personal-card-kind"]').text()).toBe('personal.card.done.create')
    expect(w.find('[data-testid="personal-card-confirm"]').exists()).toBe(false)
    expect(w.emitted('done')).toHaveLength(1)
  })
  it('a move shows the old time crossed out; a cancel cannot be edited first; a done card has no buttons', async () => {
    stub(() => null)
    const move = mountIt(PersonalCard, { card: card({ action: 'update', entryId: ENTRY, before: draft({ startsAt: '2026-12-11T07:00:00.000Z', endsAt: '2026-12-11T08:00:00.000Z' }) }), messageId: MSG, n: 0 })
    expect(move.get('[data-testid="personal-card-before"] s').text()).toContain('2026-12-11')
    await move.get('[data-testid="personal-card-edit"]').trigger('click')
    expect(move.find('[data-testid="edit-dialog"]').exists()).toBe(true)
    const cancel = mountIt(PersonalCard, { card: card({ action: 'delete', entryId: ENTRY, scope: 'all', removes: [ENTRY, MSG, '33333333-3333-4333-8333-333333333333'] }), messageId: MSG, n: 0 })
    expect(cancel.get('[data-testid="personal-card-removes"]').text()).toContain('personal.card.removes(n=3)')
    expect(cancel.get('[data-testid="personal-card-confirm"]').text()).toBe('personal.card.confirmAction.delete')
    expect(cancel.find('[data-testid="personal-card-edit"]').exists()).toBe(false)
    const done = mountIt(PersonalCard, { card: card({ done: true }), messageId: MSG, n: 0 })
    expect(done.find('[data-testid="personal-card-confirm"]').exists()).toBe(false)
    expect(done.find('[data-testid="personal-card-open"]').exists()).toBe(true)
  })
})

const entry = (o: Partial<PersonalEntry> = {}): PersonalEntry =>
  ({ id: ENTRY, ...draft(), startDate: null, endDate: null, skipped: [], source: 'web', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...o }) as PersonalEntry

describe('PersonalEntryDialog', () => {
  it('adds an entry on the day that was picked, private and busy by default', async () => {
    const api = stub((url, opts) => (url === '/meetings/conflicts' ? [] : opts?.method === 'POST' ? { id: ENTRY } : null))
    const w = mountIt(PersonalEntryDialog, { modelValue: true, day: '2026-12-12', start: '14:00' })
    await flushPromises()
    expect(w.get('[data-testid="personal-privacy"]').text()).toBe('personal.privacyNote')
    await w.get('[data-testid="personal-save"]').trigger('click')
    expect(api).not.toHaveBeenCalledWith('/me/calendar-entries', expect.anything())
    await w.get('[data-testid="personal-title"] input').setValue('นัดหมอฟัน')
    await w.get('[data-testid="personal-save"]').trigger('click')
    await flushPromises()
    const call = api.mock.calls.find(c => c[0] === '/me/calendar-entries')!
    expect(call[1]).toMatchObject({ method: 'POST', body: { title: 'นัดหมอฟัน', allDay: false, startsAt: '2026-12-12T07:00:00.000Z', endsAt: '2026-12-12T08:00:00.000Z', visibility: 'private', busy: true, repeat: null } })
    expect(w.emitted('saved')![0]).toEqual([ENTRY])
  })
  it('changes one day of a repeat with the scope and the day; the repeat itself is left alone', async () => {
    const repeating = entry({ title: 'ยิม', startsAt: '2026-12-07T11:00:00.000Z', endsAt: '2026-12-07T12:00:00.000Z', repeat: { freq: 'weekly', interval: 1, weekdays: [1], until: null, count: null } })
    const api = stub((url, opts) => (url === `/me/calendar-entries/${ENTRY}` && !opts ? repeating : url === '/meetings/conflicts' ? [] : repeating))
    const w = mountIt(PersonalEntryDialog, { modelValue: true, entryId: ENTRY, occurrence: { date: '2026-12-14', start: '2026-12-14T11:00:00.000Z', end: '2026-12-14T12:00:00.000Z' } })
    await flushPromises()
    expect(w.find('[data-testid="personal-scope"]').exists()).toBe(true)
    // One day only: the repeat fields are hidden.
    expect(w.find('[data-testid="personal-repeat"]').exists()).toBe(false)
    await w.get('[data-testid="personal-start"] input').setValue('19:00')
    await w.get('[data-testid="personal-end"] input').setValue('20:00')
    await w.get('[data-testid="personal-save"]').trigger('click')
    await flushPromises()
    const call = api.mock.calls.find(c => (c[1] as { method?: string } | undefined)?.method === 'PATCH')!
    expect(call[1]).toMatchObject({ body: { scope: 'this', occurrence: '2026-12-14', startsAt: '2026-12-14T12:00:00.000Z' } })
    expect((call[1] as { body: Record<string, unknown> }).body).not.toHaveProperty('repeat')
  })
  it('deletes after asking, for the chosen part of a repeat', async () => {
    const repeating = entry({ repeat: { freq: 'daily', interval: 1, weekdays: [], until: null, count: null } })
    const api = stub((url, opts) => (opts?.method === 'DELETE' ? null : url === '/meetings/conflicts' ? [] : repeating))
    const w = mountIt(PersonalEntryDialog, { modelValue: true, entryId: ENTRY, occurrence: { date: '2026-12-13', start: '2026-12-13T07:00:00.000Z', end: '2026-12-13T08:00:00.000Z' } })
    await flushPromises()
    await w.get('[data-testid="personal-delete"]').trigger('click')
    await flushPromises()
    await w.get('[data-testid="personal-delete-dialog"] input[value="all"]').setValue(true)
    expect(w.get('[data-testid="personal-delete-all-hint"]').text()).toBe('personal.deleteAllHint')
    await w.get('[data-testid="personal-delete-dialog"] input[value="following"]').setValue(true)
    await w.get('[data-testid="personal-delete-confirm"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/me/calendar-entries/${ENTRY}`, { method: 'DELETE', query: { scope: 'following', occurrence: '2026-12-13' } })
    expect(w.emitted('deleted')).toHaveLength(1)
  })
  it('points out my own clashes, and confirms a chat card as edited', async () => {
    const api = stub((url) => (url === '/meetings/conflicts' ? [{ personId: 'me', name: 'ฉัน', agendaId: 'a', title: 'ประชุมทีม', meetingAt: '2026-12-12T07:30:00.000Z', endsAt: '2026-12-12T08:00:00.000Z', away: null, personal: false, entryId: null }] : { entryId: ENTRY }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = mountIt(PersonalEntryDialog, { modelValue: true, card: { messageId: MSG, n: 2, card: card() } })
    await flushPromises()
    await w.get('[data-testid="personal-title"] input').setValue('นัดหมอฟัน (แก้)')
    vi.advanceTimersByTime(400)
    vi.useRealTimers()
    await flushPromises()
    expect(w.get('[data-testid="personal-conflicts"]').text()).toContain('ประชุมทีม')
    await w.get('[data-testid="personal-save"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/messages/${MSG}/personal-entry`, expect.objectContaining({ method: 'POST', body: expect.objectContaining({ n: 2, entry: expect.objectContaining({ title: 'นัดหมอฟัน (แก้)' }) }) }))
  })
})
