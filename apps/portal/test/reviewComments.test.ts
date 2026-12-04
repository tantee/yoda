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
  ...o,
})

function stubApi(handler: (url: string, opts?: { method?: string; body?: unknown }) => unknown) {
  const api = vi.fn(async (url: string, opts?: { method?: string; body?: unknown }) => handler(url, opts))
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
  it('sends only the picked comments, with the note, and says so', async () => {
    const second = comment({ id: '00000000-0000-4000-8000-000000000002', path: null, line: null, body: 'Add a test' })
    let list: ReviewCommentList = { comments: [comment(), second], canSend: true, why: null }
    const api = stubApi((url, opts) => {
      if (opts?.method === 'POST') {
        list = { ...list, comments: [{ ...comment(), state: 'sent', sentByName: 'Dev A' }, second] }
        return { taskId: 't2', sent: 1 }
      }
      return list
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
      body: { ids: ['00000000-0000-4000-8000-000000000001'], note: 'keep the API' },
    })
    expect(w.emitted('sent')).toHaveLength(1)
    expect(w.get('[data-testid="review-comments-done"]').text()).toContain('reviewComments.sentDone(n=1)')
    expect(w.findAll('[data-testid="review-comment"]')).toHaveLength(1)
    await w.get('[data-testid="review-comments-show-sent"]').trigger('click')
    expect(w.get('[data-testid="review-comment-sent"]').text()).toContain('reviewComments.sentBy(name=Dev A)')
  })

  it('shows why the viewer cannot send, without checkboxes', async () => {
    stubApi(() => ({ comments: [comment()], canSend: false, why: 'review_not_open' }))
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="review-comment-pick"]').exists()).toBe(false)
    expect(w.find('[data-testid="review-comments-send"]').exists()).toBe(false)
    expect(w.get('[data-testid="review-comments-why"]').text()).toBe('reviewComments.why.review_not_open')
  })

  it('shows the refusal reason when sending fails', async () => {
    stubApi((_url, opts) => {
      if (opts?.method === 'POST') throw Object.assign(new Error('409'), { data: { reason: 'code_task_busy' } })
      return { comments: [comment()], canSend: true, why: null }
    })
    const w = mountIt()
    await flushPromises()
    await w.get('[data-testid="review-comment-pick"] input').setValue(true)
    await w.get('[data-testid="review-comments-send"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="review-comments-error"]').text()).toBe('reviewComments.why.code_task_busy')
  })

  it('renders nothing when the merge request has no comments', async () => {
    stubApi(() => ({ comments: [], canSend: true, why: null }))
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="review-comments"]').exists()).toBe(false)
  })
})
