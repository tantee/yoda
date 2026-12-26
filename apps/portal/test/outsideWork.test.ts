// @vitest-environment happy-dom
import type { OutsideView, RunnerOffer as RunnerOfferView } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import OutsideResult from '../app/components/task/OutsideResult.vue'
import RunnerOffer from '../app/components/task/RunnerOffer.vue'
import WaitingDraft from '../app/components/task/WaitingDraft.vue'
import OutsideWork from '../app/components/task/OutsideWork.vue'
import { useI18n } from './support/imports'

/** 1.85.0: the task page's "do outside Yoda / in a code agent" card. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const view = (o: Partial<OutsideView> = {}): OutsideView => ({
  taskId: 't1',
  templateTaskKey: 'code',
  mark: null,
  expected: {
    schema: 'yoda-expected/1',
    kind: 'code',
    outputs: [{ kind: 'repos', repos: [{ repoId: 'r1', path: 'his/ward', planned: true }] }],
    checks: [{ th: 'ทุก repository ในแผนมี merge request', en: 'Every planned repository has a merge request' }],
    doneWhen: null,
    language: { team: 'th', work: 'en' },
  },
  blocked: null,
  noAi: false,
  canMark: true,
  canTake: false,
  canIssue: false,
  canBrief: false,
  canPaste: false,
  canLink: false,
  canRevokeLink: false,
  proposal: null,
  canRestore: false,
  link: null,
  draftFiles: [],
  handoff: null,
  runner: null,
  ...o,
})

function mountWith(responses: Record<string, unknown>) {
  const api = vi.fn(async (url: string, opts?: { method?: string }) => {
    const key = `${opts?.method ?? 'GET'} ${url}`
    if (!(key in responses)) throw new Error(`unexpected ${key}`)
    const r = responses[key]
    return typeof r === 'function' ? (r as () => unknown)() : r
  })
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('errorKey', () => 'errors.generic')
  for (const [k, fn] of Object.entries({ ref, computed, watch, onMounted, onBeforeUnmount, useI18n })) vi.stubGlobal(k, fn)
  vi.stubGlobal('useUpload', () => ({ uploadDraftFile: vi.fn(), removeDraftFile: vi.fn() }))
  const w = mount(OutsideWork as never, {
    props: { taskId: 't1' },
    global: { plugins: [createVuetify({ components, directives })], components: { TaskOutsideResult: OutsideResult as never, TaskRunnerOffer: RunnerOffer as never, TaskWaitingDraft: WaitingDraft as never }, stubs: { RouterLink: true } },
    attachTo: document.body,
  })
  return { w, api }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('OutsideWork', () => {
  it('offers a code step to a code agent, and marks it with the reason', async () => {
    let current = view()
    const { w, api } = mountWith({
      'GET /tasks/t1/outside': () => current,
      'PUT /tasks/t1/outside': () => {
        current = view({ mark: { mode: 'code_agent', by: 'p1', at: '2026-12-14T10:00:00Z', reason: 'big refactor', source: 'portal', assigneeId: 'p1', byName: 'Dev One', assigneeName: 'Dev One' }, canIssue: true })
        return current
      },
    })
    await flushPromises()
    expect(w.text()).toContain('outside.titleCode')
    await w.get('[data-testid="outside-reason"] input').setValue('big refactor')
    await w.get('[data-testid="outside-mark"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/tasks/t1/outside', { method: 'PUT', body: { mode: 'code_agent', reason: 'big refactor' } })
    expect(w.emitted('changed')).toHaveLength(1)
    expect(w.get('[data-testid="outside-marked"]').text()).toContain('outside.markedCode(by=Dev One,who=Dev One)')
    expect(w.get('[data-testid="outside-expected"]').text()).toContain('ทุก repository ในแผนมี merge request')
  })

  it('shows the one-time command once, and the live handoff with revoke', async () => {
    const mark = { mode: 'code_agent' as const, by: 'p1', at: '2026-12-14T10:00:00Z', reason: null, source: 'portal' as const, assigneeId: 'p1', byName: 'Dev One', assigneeName: 'Dev One' }
    let current = view({ mark, canIssue: true })
    const handoff = { id: 'h1', kind: 'code' as const, state: 'issued' as const, personId: 'p1', personName: 'Dev One', agentKind: 'orca' as const, createdAt: '2026-12-14T10:00:00Z', startedAt: null, lastSeenAt: null, idleExpiresAt: null, absoluteExpiresAt: null, codeExpiresAt: '2026-12-14T10:15:00Z', handedBackAt: null, revokeReason: null, summary: null }
    const { w, api } = mountWith({
      'GET /tasks/t1/outside': () => current,
      'POST /tasks/t1/handoffs': () => {
        current = view({ mark, canIssue: true, handoff })
        return { handoffId: 'h1', code: 'ABCD-2345', codeExpiresAt: '2026-12-14T10:15:00Z', command: 'yoda-runner take ABCD-2345 --url https://yoda.example.invalid/api --agent orca' }
      },
      'POST /handoffs/h1/revoke': () => {
        current = view({ mark, canIssue: true, handoff: { ...handoff, state: 'revoked' } })
        return undefined
      },
    })
    await flushPromises()
    expect(w.find('[data-testid="outside-issued"]').exists()).toBe(false)
    await w.get('[data-testid="outside-issue"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/tasks/t1/handoffs', { method: 'POST', body: { agentKind: 'claude-code' } })
    expect(w.get('[data-testid="outside-command"]').text()).toBe('yoda-runner take ABCD-2345 --url https://yoda.example.invalid/api --agent orca')
    expect(w.get('[data-testid="outside-handoff"]').attributes('data-state')).toBe('issued')
    // Issuing a code is not a change to the task itself.
    expect(w.emitted('changed')).toBeUndefined()

    await w.get('[data-testid="outside-revoke"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="outside-issued"]').exists()).toBe(false)
    expect(w.get('[data-testid="outside-handoff"]').attributes('data-state')).toBe('revoked')
    expect(w.find('[data-testid="outside-revoke"]').exists()).toBe(false)
  })

  it('1.117.5: take sends take: true, assigns the task, and then shows the result field', async () => {
    const marked: Partial<OutsideView> = {
      mark: { mode: 'outside', by: 'p2', at: '2026-12-23T10:00:00Z', reason: 'workshop', source: 'person', assigneeId: null, byName: 'Poomsri', assigneeName: null },
      canMark: true,
      canTake: true,
      canBrief: true,
      canPaste: false,
    }
    let current = view(marked)
    const { w, api } = mountWith({
      'GET /tasks/t1/outside': () => current,
      'PUT /tasks/t1/outside': () => {
        current = view({
          ...marked,
          mark: { ...marked.mark!, assigneeId: 'p1', assigneeName: 'Owner' },
          canTake: false,
          canPaste: true,
        })
        return current
      },
    })
    await flushPromises()
    expect(w.get('[data-testid="outside-take"]').text()).toBe('outside.take')
    expect(w.get('[data-testid="outside-take-hint"]').text()).toBe('outside.takeHint')
    expect(w.find('[data-testid="outside-brief"]').exists()).toBe(true)
    expect(w.find('[data-testid="outside-paste"]').exists()).toBe(false)

    await w.get('[data-testid="outside-take"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/tasks/t1/outside', { method: 'PUT', body: { mode: 'outside', take: true } })
    expect(w.find('[data-testid="outside-take"]').exists()).toBe(false)
    expect(w.find('[data-testid="outside-take-hint"]').exists()).toBe(false)
    expect(w.get('[data-testid="outside-marked"]').text()).toContain('outside.marked(by=Poomsri,who=Owner)')
    expect(w.get('[data-testid="outside-paste-hint"]').text()).toBe('outside.pasteHint')
    await w.get('[data-testid="outside-paste"]').trigger('click')
    expect(w.find('[data-testid="outside-paste-text"]').exists()).toBe(true)
  })

  it('1.117.11: hands the link and draft files to the result panel and shows an AI-posted result by polling, never taking it by itself', async () => {
    vi.useFakeTimers()
    const link = { id: 'l1', state: 'active' as const, createdAt: '2026-12-23T10:00:00Z', expiresAt: '2026-12-24T10:00:00Z', revokedAt: null, revokedReason: null, resultPostedAt: null, fileCount: 0, maxFiles: 20 }
    const posted = { ...link, resultPostedAt: '2026-12-23T10:30:00Z' }
    const f = { id: 'f1', projectId: 'p1', conversationId: null, workItemId: null, taskId: 't1', fileName: 'minutes.txt', contentType: 'text/plain', sizeBytes: 10, noAi: false, hasText: true, uploadedById: 'u1', uploadedByName: 'BA', createdAt: '2026-12-23T10:20:00Z', role: null, purgedAt: null, capture: null }
    const late = { ...f, id: 'f2', fileName: 'late.txt' }
    const mark = { mode: 'outside' as const, by: 'pm', at: '2026-12-23T09:00:00Z', reason: 'workshop', source: 'person' as const, assigneeId: 'ba1', byName: 'PM', assigneeName: 'BA' }
    let gets = 0
    const { w, api } = mountWith({
      'GET /tasks/t1/outside': () => {
        gets++
        return gets === 1
          ? view({ mark, canPaste: true, canLink: true, link })
          : view({ mark, canPaste: true, canLink: true, link: gets < 5 ? posted : { ...posted, state: 'revoked' as const, fileCount: 2 }, proposal: { id: 'p1', postedAt: posted.resultPostedAt, data: null, text: 'AI text', files: [], warnings: [], notes: [], needsReason: false }, draftFiles: gets < 3 ? [f] : gets < 4 ? [f, late] : [] })
      },
    })
    await flushPromises()
    expect(gets).toBe(1)
    // The link is active: its status and controls are rendered inside the result panel (never a token).
    expect(w.find('[data-testid="outside-link-regenerate"]').exists()).toBe(true)
    expect(w.find('[data-testid="outside-link-revoke"]').exists()).toBe(true)
    await vi.advanceTimersByTimeAsync(15000)
    await flushPromises()
    expect(gets).toBe(2)
    expect(w.get('[data-testid="outside-proposal-text"]').text()).toContain('AI text')
    expect(w.emitted('files')?.at(-1)).toEqual([[f]])
    // The AI uploads files after its result: polling goes on and the late file shows.
    await vi.advanceTimersByTimeAsync(15000)
    await flushPromises()
    expect(gets).toBe(3)
    expect(w.emitted('files')?.at(-1)).toEqual([[f, late]])
    // Every file removed in another tab: the page hears that too, or its submit would name files that are gone.
    await vi.advanceTimersByTimeAsync(15000)
    await flushPromises()
    expect(w.emitted('files')?.at(-1)).toEqual([[]])
    expect(w.emitted('pasted')).toBeUndefined()
    // Once the link has ended, polling stops.
    await vi.advanceTimersByTimeAsync(60000)
    await flushPromises()
    expect(gets).toBe(5)
    w.unmount()
    vi.useRealTimers()
  })

  it('says why a no-AI project cannot hand code to an agent, and stays hidden when nothing applies', async () => {
    const { w } = mountWith({ 'GET /tasks/t1/outside': view({ blocked: 'no_ai', canMark: false }) })
    await flushPromises()
    expect(w.get('[data-testid="outside-blocked"]').text()).toBe('outside.reason.no_ai')
    expect(w.find('[data-testid="outside-mark"]').exists()).toBe(false)
    w.unmount()

    const hidden = mountWith({ 'GET /tasks/t1/outside': view({ blocked: 'not_active', canMark: false }) })
    await flushPromises()
    expect(hidden.w.find('[data-testid="outside-work"]').exists()).toBe(false)
  })

  describe('1.128.1: sending the task to a runner', () => {
    const mark = { mode: 'code_agent' as const, by: 'p1', at: '2026-12-14T10:00:00Z', reason: null, source: 'portal' as const, assigneeId: 'p1', byName: 'Dev One', assigneeName: 'Dev One' }
    const offer = (o: Partial<RunnerOfferView> = {}): RunnerOfferView => ({ kind: 'do', round: 2, last: 'outside', can: true, blocked: null, waits: [], running: false, ...o })

    it('offers both choices in a second round done outside, and sends the task', async () => {
      let current = view({ mark, canIssue: true, runner: offer() })
      const { w, api } = mountWith({
        'GET /tasks/t1/outside': () => current,
        'POST /tasks/t1/to-runner': () => (current = view({ canMark: false })),
      })
      await flushPromises()
      expect(w.text()).toContain('outside.runner.choose')
      expect(w.get('[data-testid="runner-offer-last"]').text()).toBe('outside.runner.last.outside(n=2,before=1)')
      expect(w.text()).toContain('outside.runner.hint.again')
      // The code agent stays a choice; the old "back to Yoda" button is what the new one replaces.
      expect(w.find('[data-testid="outside-issue"]').exists()).toBe(true)
      expect(w.find('[data-testid="outside-clear"]').exists()).toBe(false)
      await w.get('[data-testid="runner-offer-send"]').trigger('click')
      await flushPromises()
      expect(api).toHaveBeenCalledWith('/tasks/t1/to-runner', { method: 'POST', body: {} })
      expect(w.emitted('changed')).toHaveLength(1)
      expect(w.find('[data-testid="runner-offer"]').exists()).toBe(false)
    })

    it('says which limit stops it and what to do, or what the runner will wait for', async () => {
      const stopped = mountWith({ 'GET /tasks/t1/outside': view({ blocked: 'needs_pm', canMark: false, runner: offer({ can: false, blocked: 'needs_pm' }) }) })
      await flushPromises()
      expect(stopped.w.get('[data-testid="runner-offer-blocked"]').text()).toContain('outside.runner.block.needs_pm')
      expect(stopped.w.find('[data-testid="runner-offer-send"]').exists()).toBe(false)
      stopped.w.unmount()

      const waits = mountWith({ 'GET /tasks/t1/outside': view({ mark, runner: offer({ waits: [{ code: 'minutes_budget' }] }) }) })
      await flushPromises()
      expect(waits.w.get('[data-testid="runner-offer-waits"]').text()).toContain('agentTasks.wait.fix.minutes_budget')
      expect(waits.w.find('[data-testid="runner-offer-send"]').exists()).toBe(true)
    })

    it('a review of code asks a runner to read it, and shows the reason when that is refused', async () => {
      const { w } = mountWith({
        'GET /tasks/t1/outside': view({ blocked: 'not_active', canMark: false, runner: offer({ kind: 'review', last: null }) }),
        'POST /tasks/t1/to-runner': () => {
          throw Object.assign(new Error('409'), { data: { reason: 'runner_old' } })
        },
      })
      await flushPromises()
      expect(w.text()).toContain('outside.runner.chooseReview')
      await w.get('[data-testid="runner-offer-send"]').trigger('click')
      await flushPromises()
      expect(w.get('[data-testid="outside-error"]').text()).toContain('runner_old')
      expect(w.emitted('changed')).toBeUndefined()
    })

    it('asks before deleting the files the person has not sent', async () => {
      let sent: unknown = null
      const { w, api } = mountWith({
        'GET /tasks/t1/outside': view({ mark, runner: offer() }),
        'POST /tasks/t1/to-runner': () => {
          if (api.mock.calls.at(-1)?.[1] && 'drop' in ((api.mock.calls.at(-1)![1] as { body: object }).body)) return (sent = true)
          throw Object.assign(new Error('409'), { data: { reason: 'draft_changed', waiting: { taskId: 't1', files: [{ id: 'f1', fileName: 'notes.md' }], proposalId: null, typedId: null } } })
        },
      })
      await flushPromises()
      await w.get('[data-testid="runner-offer-send"]').trigger('click')
      await flushPromises()
      expect(sent).toBeNull()
      expect(w.get('[data-testid="waiting-draft"]').text()).toContain('notes.md')
      await w.get('[data-testid="waiting-draft-drop"]').trigger('click')
      await flushPromises()
      expect(api).toHaveBeenCalledWith('/tasks/t1/to-runner', { method: 'POST', body: { drop: ['f1'] } })
      expect(sent).toBe(true)
    })
  })
})
