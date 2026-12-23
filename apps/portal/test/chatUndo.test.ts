// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import Chat from '../app/components/workspace/Chat.vue'
import Composer from '../app/components/chat/Composer.vue'
import MarkdownView from '../app/components/MarkdownView.vue'
import { sampleView } from '../app/mockups/workspace/sample'
import { errorKey } from '../app/utils/errors'
import { apiCalls, setApiResponder, useApi, useI18n, resetStates } from './support/imports'

/**
 * 1.117.7: stop the running AI answer and undo/edit the latest prompt in the workspace and assistant chats.
 * The buttons in the composer, their accessible labels, the restored text/@mentions and file chips.
 */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= { width: 1024, height: 768, offsetLeft: 0, offsetTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} } as never

const ME = '00000000-0000-4000-8000-0000000000e1'
const OTHER = '00000000-0000-4000-8000-0000000000e2'
const person = (id: string, authorId: string, text: string) => ({
  id,
  authorKind: 'person' as const,
  authorName: 'วิภา ทองดี',
  authorId,
  text,
  versionN: null,
  steps: [],
  alternativeId: null,
  createdAt: '2026-12-23T10:00:00.000Z',
})
const ai = (id: string, text: string) => ({ ...person(id, OTHER, text), authorKind: 'ai' as const, authorId: null, authorName: null })

function mountChat(props: Record<string, unknown> = {}) {
  return mount(Chat as never, {
    props: { messages: [], ai: sampleView().ai, busy: false, working: [], error: '', meId: ME, ...props },
    global: { plugins: [createVuetify({ components, directives })], components: { MarkdownView } },
    attachTo: document.body,
  })
}

function mountComposer(props: Record<string, unknown> = {}) {
  return mount(Composer as never, {
    props: { conversationId: '00000000-0000-4000-8000-000000000001', answering: false, undoMessageId: 'm1', info: { images: true, project: null, noAi: false }, ...props },
    global: { plugins: [createVuetify({ components, directives })], components: { MarkdownView } },
    attachTo: document.body,
  })
}

describe('workspace chat stop/undo (1.117.7)', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('shows a clear stop button while the AI works (even with text in the box) and emits stop', async () => {
    const w = mountChat({ busy: true, canStop: true })
    const stop = w.get('[data-testid="ws-stop"]')
    expect(stop.attributes('aria-label')).toContain('workspace.chat.stop')
    expect(stop.attributes('title')).toContain('workspace.chat.stop')
    // Typing still works and the send button queues the prompt; stop stays separate.
    await w.get('[data-testid="ws-input"] textarea').setValue('typed while busy')
    expect(w.get('[data-testid="ws-stop"]').exists()).toBe(true)
    expect(w.get('[data-testid="ws-send"]').attributes('disabled')).toBeUndefined()
    await stop.trigger('click')
    expect(w.emitted('stop')).toEqual([[]])
    expect(w.find('[data-testid="ws-undo"]').exists()).toBe(false)
  })

  it('shows undo when idle if the latest prompt is the viewer’s, emits undo and hides it when it is someone else’s', async () => {
    const mine = [ai('m0', 'earlier answer'), person('m1', ME, 'my latest prompt')]
    const w = mountChat({ messages: mine, busy: false, canUndo: true })
    const undo = w.get('[data-testid="ws-undo"]')
    expect(undo.attributes('aria-label')).toContain('workspace.chat.undo')
    expect(undo.attributes('title')).toContain('workspace.chat.undoHint')
    await undo.trigger('click')
    expect(w.emitted('undo')).toEqual([[]])
    w.unmount()

    const notMine = mountChat({ messages: [person('m1', OTHER, 'someone else')], busy: false, canUndo: false })
    expect(notMine.find('[data-testid="ws-undo"]').exists()).toBe(false)
    notMine.unmount()
  })

  it('restores the exact prompt text and @mentions into the composer and focuses it', async () => {
    const w = mountChat({ messages: [], busy: false, canUndo: true, people: [{ personId: 'p1', name: 'Ann' }] })
    await w.setProps({ restored: { text: 'ask @Ann please', nonce: 1 } })
    await flushPromises()
    const input = w.get('[data-testid="ws-input"] textarea')
    expect((input.element as HTMLTextAreaElement).value).toBe('ask @Ann please')
    expect(document.activeElement).toBe(input.element)
    await w.get('.ws-chat__form').trigger('submit')
    expect(w.emitted('send')).toEqual([['ask @Ann please', ['p1']]])
    w.unmount()
  })

  it('holds the queue after a stop until the person sends it, and undo waits while the box holds text', async () => {
    const w = mountChat({ busy: true, canStop: true, canUndo: true })
    await w.get('[data-testid="ws-input"] textarea').setValue('queued')
    await w.get('.ws-chat__form').trigger('submit')
    await w.get('[data-testid="ws-stop"]').trigger('click')
    await w.setProps({ busy: false })
    await flushPromises()
    expect(w.emitted('send')).toBeUndefined()
    expect(w.get('[data-testid="ws-queue-hold"]').text()).toContain('workspace.chat.queued.held')

    await w.get('[data-testid="ws-input"] textarea').setValue('a draft')
    expect(w.get('[data-testid="ws-undo"]').attributes('disabled')).toBeDefined()
    await w.get('[data-testid="ws-input"] textarea').setValue('')
    await w.get('[data-testid="ws-undo"]').trigger('click')
    expect(w.emitted('undo')).toHaveLength(1)
    await w.setProps({ undoing: true })
    await w.setProps({ undoing: false, restored: { text: 'the prompt', nonce: 1 } })
    await flushPromises()
    expect(w.emitted('send')).toBeUndefined()

    await w.get('[data-testid="ws-queue-resume"]').trigger('click')
    await flushPromises()
    expect(w.emitted('send')).toEqual([['queued', []]])
    w.unmount()
  })

  it('keeps queued prompts from flushing and typing disabled while undo is in flight', async () => {
    const w = mountChat({ busy: true, canStop: true, undoing: true })
    expect(w.get('[data-testid="ws-stop"]').exists()).toBe(true)
    await w.get('[data-testid="ws-input"] textarea').setValue('queued')
    await w.get('.ws-chat__form').trigger('submit')
    await flushPromises()
    expect(w.emitted('send')).toBeUndefined()
    w.unmount()
  })
})

describe('assistant composer stop/undo (1.117.7)', () => {
  for (const [k, v] of Object.entries({
    ...vue,
    useI18n,
    useApi,
    useUpload: () => ({
      uploadToConversation: async () => {
        throw new Error('unused')
      },
      fetchBlob: async () => {
        throw new Error('no files in tests')
      },
    }),
    errorKey,
  })) vi.stubGlobal(k, v)

  afterEach(() => {
    document.body.innerHTML = ''
    setApiResponder(null)
    apiCalls.length = 0
    resetStates()
  })

  it('has an undo button when idle and a stop button while answering, with labels', async () => {
    const w = mountComposer({ undoMessageId: 'm1' })
    const undo = w.get('[data-testid="composer-undo"]')
    expect(undo.attributes('aria-label')).toContain('chat.composer.undo')
    expect(undo.attributes('title')).toContain('chat.composer.undoHint')
    expect(w.find('[data-testid="composer-stop"]').exists()).toBe(false)
    w.unmount()

    const answering = mountComposer({ answering: true, undoMessageId: 'm1' })
    expect(answering.find('[data-testid="composer-undo"]').exists()).toBe(false)
    const stop = answering.get('[data-testid="composer-stop"]')
    expect(stop.attributes('aria-label')).toContain('chat.composer.stop')
    setApiResponder(() => ({}))
    await stop.trigger('click')
    await flushPromises()
    expect(apiCalls.map((c) => c.url)).toContain('/conversations/00000000-0000-4000-8000-000000000001/stop')
    expect(answering.emitted('stop')).toEqual([[]])
    answering.unmount()
  })

  it('undoes the latest prompt: calls the route with its message id, restores text and file chips, and focuses the box', async () => {
    const attachment = {
      id: '00000000-0000-4000-8000-0000000000a1',
      projectId: null,
      conversationId: '00000000-0000-4000-8000-000000000001',
      workItemId: null,
      taskId: null,
      fileName: 'หน้าจอ.png',
      contentType: 'image/png',
      sizeBytes: 12,
      noAi: false,
      hasText: false,
      uploadedById: ME,
      uploadedByName: 'วิภา ทองดี',
      createdAt: '2026-12-23T10:00:00.000Z',
      role: null,
      purgedAt: null,
      capture: null,
    }
    setApiResponder((url) => {
      if (url.endsWith('/undo')) return { messageId: 'm1', text: 'แก้ข้อความ [รูป #1]', attachments: [attachment] }
      return {}
    })
    const w = mountComposer()
    await w.get('[data-testid="composer-undo"]').trigger('click')
    await flushPromises()
    const call = apiCalls.find((c) => c.url.endsWith('/undo'))
    expect(call?.opts).toMatchObject({ method: 'POST', body: { messageId: 'm1' } })
    const input = w.get('[data-testid="composer-text"]')
    expect((input.element as HTMLTextAreaElement).value).toBe('แก้ข้อความ [รูป #1]')
    expect(document.activeElement).toBe(input.element)
    expect(w.findAll('[data-testid="pending-attachment"]')).toHaveLength(1)
    expect(w.emitted('undone')).toEqual([[]])
    w.unmount()
  })

  it('shows a clear refusal from the server in the composer error', async () => {
    setApiResponder(() => {
      throw Object.assign(new Error('conflict'), { data: { error: 'invalid_state', reason: 'has_side_effects' }, statusCode: 409 })
    })
    const w = mountComposer()
    await w.get('[data-testid="composer-undo"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="composer-error"]').text()).toContain('chat.undo.error.sideEffects')
    expect((w.get('[data-testid="composer-text"]').element as HTMLTextAreaElement).value).toBe('')
    w.unmount()
  })
})
