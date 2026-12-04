// @vitest-environment happy-dom
import type { ReviewComment, ReviewCommentList } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import ReviewComments from '../app/components/workItem/ReviewComments.vue'
import { useI18n } from './support/imports'

/** D10: merge request comments reach the AI only when a member picks them and presses "ส่งให้ AI แก้". */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const comment = (o: Partial<ReviewComment> = {}): ReviewComment => ({
  id: '00000000-0000-4000-8000-000000000001',
  mergeRequestId: '00000000-0000-4000-8000-0000000000aa',
  mrIid: 7,
  mrUrl: 'https://git.example.test/a/b/-/merge_requests/7',
  author: 'somchai',
  body: 'Rename this variable',
  path: 'src/app.ts',
  line: 12,
  url: null,
  state: 'open',
  createdAt: '2026-12-04T05:00:00Z',
  sentAt: null,
  sentByName: null,
  version: 1,
  editedAt: null,
  fromMember: true,
  ...o,
})

/** A page as core answers it: the open or done comments of `all`, counts over all of them. */
function pageOf(all: ReviewComment[], query: { state?: string; members?: string; limit?: number; offset?: number } = {}, extra: Partial<ReviewCommentList> = {}): ReviewCommentList {
  const open = all.filter(c => c.state === 'open')
  const doneList = all.filter(c => c.state !== 'open')
  let rows = query.state === 'done' ? doneList : open
  if (query.members === 'only') rows = rows.filter(c => c.fromMember)
  const offset = query.offset ?? 0
  return {
    comments: rows.slice(offset, offset + (query.limit ?? 20)),
    total: rows.length,
    openCount: open.length,
    doneCount: doneList.length,
    nonMemberOpen: open.filter(c => !c.fromMember).length,
    canSend: true,
    why: null,
    ...extra,
  }
}

type Opts = { method?: string; body?: unknown; query?: Record<string, unknown> }
function stubApi(handler: (url: string, opts?: Opts) => unknown) {
  const api = vi.fn(async (url: string, opts?: Opts) => handler(url, opts))
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('useDateFormat', () => ({ dateTime: (s: string) => s }))
  vi.stubGlobal('errorKey', () => 'errors.generic')
  for (const [k, v] of Object.entries({ ref, computed, watch, onMounted, useI18n })) vi.stubGlobal(k, v)
  return api
}

const mountIt = () =>
  mount(ReviewComments as never, {
    props: { workItemId: 'w1' },
    global: { plugins: [createVuetify({ components, directives })] },
    attachTo: document.body,
  })

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('ReviewComments', () => {
  it('sends only the picked comments with the version shown, with the note, and says so', async () => {
    const second = comment({ id: '00000000-0000-4000-8000-000000000002', path: null, line: null, body: 'Add a test' })
    let all: ReviewComment[] = [comment(), second]
    const api = stubApi((url, opts) => {
      if (opts?.method === 'POST') {
        all = [{ ...comment(), state: 'sent', sentByName: 'Dev A' }, second]
        return { taskId: 't2', sent: 1 }
      }
      return pageOf(all, opts?.query)
    })
    const w = mountIt()
    await flushPromises()
    expect(w.findAll('[data-testid="review-comment"]')).toHaveLength(2)
    expect(w.text()).toContain('src/app.ts:12')
    expect(w.text()).toContain('reviewComments.general')
    const send = w.get('[data-testid="review-comments-send"]')
    expect(send.attributes('disabled')).toBeDefined()
    await w.findAll('[data-testid="review-comment-pick"] input')[0]!.setValue(true)
    await w.get('[data-testid="review-comments-note"] textarea').setValue('  keep the API  ')
    await w.get('[data-testid="review-comments-send"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/work-items/w1/review-comments/send', {
      method: 'POST',
      body: { comments: [{ id: '00000000-0000-4000-8000-000000000001', version: 1 }], note: 'keep the API' },
    })
    expect(w.emitted('sent')).toHaveLength(1)
    expect(w.get('[data-testid="review-comments-done"]').text()).toContain('reviewComments.sentDone(n=1)')
    expect(w.findAll('[data-testid="review-comment"]')).toHaveLength(1)
    await w.get('[data-testid="review-comments-show-sent"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="review-comment-sent"]').text()).toContain('reviewComments.sentBy(name=Dev A)')
  })

  it('marks an edited comment, and when one changed meanwhile says so and drops its pick', async () => {
    let all: ReviewComment[] = [comment()]
    stubApi((_url, opts) => {
      if (opts?.method === 'POST') {
        all = [comment({ body: 'Rename it to dueDate', version: 2, editedAt: '2026-12-04T06:00:00Z' })]
        throw Object.assign(new Error('409'), { data: { reason: 'comment_changed' } })
      }
      return pageOf(all, opts?.query)
    })
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="review-comment-edited"]').exists()).toBe(false)
    await w.get('[data-testid="review-comment-pick"] input').setValue(true)
    await w.get('[data-testid="review-comments-send"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="review-comments-error"]').text()).toBe('reviewComments.why.comment_changed')
    expect(w.get('[data-testid="review-comment-edited"]').text()).toBe('reviewComments.edited')
    expect(w.text()).toContain('Rename it to dueDate')
    expect(w.get('[data-testid="review-comments-send"]').attributes('disabled')).toBeDefined()
  })

  it('loads a page at a time and can hide comments by non-members', async () => {
    const all = Array.from({ length: 23 }, (_, i) =>
      comment({ id: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`, body: `c${i}`, fromMember: i < 20, author: i < 20 ? 'dev' : 'stranger' }),
    )
    const api = stubApi((_url, opts) => pageOf(all, opts?.query))
    const w = mountIt()
    await flushPromises()
    expect(w.findAll('[data-testid="review-comment"]')).toHaveLength(20)
    expect(w.get('[data-testid="review-comments-more"]').text()).toContain('reviewComments.more(n=3)')
    await w.get('[data-testid="review-comments-more"]').trigger('click')
    await flushPromises()
    expect(w.findAll('[data-testid="review-comment"]')).toHaveLength(23)
    expect(w.text()).toContain('reviewComments.notMember')
    expect(w.find('[data-testid="review-comments-more"]').exists()).toBe(false)
    await w.get('[data-testid="review-comments-members-only"] input').setValue(true)
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/work-items/w1/review-comments', { query: { state: 'open', members: 'only', limit: 20, offset: 0 } })
    expect(w.findAll('[data-testid="review-comment"]')).toHaveLength(20)
    expect(w.text()).not.toContain('reviewComments.notMember')
  })

  it('shows why the viewer cannot send, without checkboxes', async () => {
    stubApi((_u, opts) => pageOf([comment()], opts?.query, { canSend: false, why: 'review_not_open' }))
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="review-comment-pick"]').exists()).toBe(false)
    expect(w.find('[data-testid="review-comments-send"]').exists()).toBe(false)
    expect(w.get('[data-testid="review-comments-why"]').text()).toBe('reviewComments.why.review_not_open')
  })

  it('shows the refusal reason when sending fails', async () => {
    stubApi((_url, opts) => {
      if (opts?.method === 'POST') throw Object.assign(new Error('409'), { data: { reason: 'code_task_busy' } })
      return pageOf([comment()], opts?.query)
    })
    const w = mountIt()
    await flushPromises()
    await w.get('[data-testid="review-comment-pick"] input').setValue(true)
    await w.get('[data-testid="review-comments-send"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="review-comments-error"]').text()).toBe('reviewComments.why.code_task_busy')
  })

  it('renders nothing when the merge request has no comments', async () => {
    stubApi((_u, opts) => pageOf([], opts?.query))
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="review-comments"]').exists()).toBe(false)
  })
})
