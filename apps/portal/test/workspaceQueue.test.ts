// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import Chat from '../app/components/workspace/Chat.vue'
import MarkdownView from '../app/components/MarkdownView.vue'
import { sampleView } from '../app/mockups/workspace/sample'

// 1.117.4: queued prompts in the workspace chat.

describe('queued prompts in the workspace chat (1.117.4)', () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never
  globalThis.visualViewport ??= { width: 1024, height: 768, offsetLeft: 0, offsetTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} } as never

  const chatProps = (o: Record<string, unknown> = {}) => ({ messages: [], ai: sampleView().ai, busy: true, working: [], error: '', ...o })
  const mountChat = (props: Record<string, unknown> = {}) =>
    mount(Chat as never, {
      props: chatProps(props),
      global: { plugins: [createVuetify({ components, directives })], components: { MarkdownView } },
      attachTo: document.body,
    })
  const inputOf = (w: ReturnType<typeof mountChat>) => w.get('[data-testid="ws-input"] textarea')
  const submit = async (w: ReturnType<typeof mountChat>, value: string) => {
    await inputOf(w).setValue(value)
    await w.get('.ws-chat__form').trigger('submit')
    await flushPromises()
  }
  const rows = (w: ReturnType<typeof mountChat>) => w.findAll('[data-testid="ws-queued"]').map((r) => r.text())

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('keeps the input usable while the AI works and queues one or several prompts', async () => {
    const w = mountChat({ busy: true })
    const input = inputOf(w)
    expect(input.attributes('disabled')).toBeUndefined()
    expect(w.get('[data-testid="ws-send"]').attributes('disabled')).toBeDefined()
    await submit(w, 'first prompt')
    await inputOf(w).setValue('second prompt')
    await inputOf(w).trigger('keydown', { key: 'Enter' })
    await flushPromises()
    await inputOf(w).setValue('third prompt')
    await w.get('[data-testid="ws-send"]').trigger('click')
    await flushPromises()
    expect(w.emitted('send')).toBeUndefined()
    expect(w.get('[data-testid="ws-queue"]').text()).toContain('workspace.chat.queued.title(n=3)')
    expect(w.get('[data-testid="ws-queue"]').text()).toContain('workspace.chat.queued.waiting')
    expect(rows(w)).toHaveLength(3)
    expect(rows(w)[0]).toContain('workspace.chat.queued.label')
    expect(rows(w)[0]).toContain('first prompt')
    expect(rows(w)[1]).toContain('second prompt')
    expect(rows(w)[2]).toContain('third prompt')
    expect((input.element as HTMLTextAreaElement).value).toBe('')
    w.unmount()
  })

  it('sends immediately when not busy', async () => {
    const w = mountChat({ busy: false })
    await submit(w, 'now')
    expect(w.emitted('send')).toEqual([['now', []]])
    expect(w.find('[data-testid="ws-queue"]').exists()).toBe(false)
    w.unmount()
  })

  it('edits and removes a queued prompt before it is sent', async () => {
    const w = mountChat({ busy: true })
    await submit(w, 'first')
    await submit(w, 'second')
    await w.findAll('[data-testid="ws-queued-edit"]')[0]!.trigger('click')
    await w.get('[data-testid="ws-queued-edit-input"] input').setValue('first edited')
    await w.get('[data-testid="ws-queued-save"]').trigger('click')
    await flushPromises()
    expect(rows(w)).toEqual(['workspace.chat.queued.labelfirst edited', 'workspace.chat.queued.labelsecond'])
    await w.findAll('[data-testid="ws-queued-remove"]')[1]!.trigger('click')
    await flushPromises()
    expect(rows(w)).toEqual(['workspace.chat.queued.labelfirst edited'])
    expect(w.emitted('send')).toBeUndefined()
    w.unmount()
  })

  it('sends queued prompts in order when each turn ends, one at a time and waiting for busy', async () => {
    const w = mountChat({ busy: true })
    await submit(w, 'first')
    await submit(w, 'second')
    expect(w.emitted('send')).toBeUndefined()

    await w.setProps({ busy: false })
    await flushPromises()
    expect(w.emitted('send')).toEqual([['first', []]])
    // The parent has not started the turn yet: the next prompt waits.
    await w.setProps({ busy: false })
    await flushPromises()
    expect(w.emitted('send')).toEqual([['first', []]])
    expect(rows(w)).toEqual(['workspace.chat.queued.labelsecond'])

    await w.setProps({ busy: true })
    await flushPromises()
    await w.setProps({ busy: false })
    await flushPromises()
    expect(w.emitted('send')).toEqual([
      ['first', []],
      ['second', []],
    ])
    expect(w.find('[data-testid="ws-queue"]').exists()).toBe(false)
    w.unmount()
  })

  it('keeps the mentions picked for a queued prompt, and drops ones edited out', async () => {
    const w = mountChat({ busy: true, people: [{ personId: 'p1', name: 'Ann' }, { personId: 'p2', name: 'Bob' }] })
    await w.get('[data-testid="ws-mention"]').trigger('click')
    await flushPromises()
    const items = document.querySelectorAll('[data-testid="ws-mention-list"] .v-list-item')
    expect(items.length).toBe(2)
    ;(items[0] as HTMLElement).click()
    await flushPromises()
    await inputOf(w).setValue('ask @Ann please')
    await w.get('.ws-chat__form').trigger('submit')
    await flushPromises()
    expect(rows(w)[0]).toContain('ask @Ann please')

    await w.setProps({ busy: false })
    await flushPromises()
    expect(w.emitted('send')).toEqual([['ask @Ann please', ['p1']]])

    // Queue another with Ann, then edit the mention out before it is sent.
    await w.setProps({ busy: true })
    await inputOf(w).setValue(' @Ann again')
    await w.get('.ws-chat__form').trigger('submit')
    await flushPromises()
    await w.findAll('[data-testid="ws-queued-edit"]')[0]!.trigger('click')
    await w.get('[data-testid="ws-queued-edit-input"] input').setValue('no mention')
    await w.get('[data-testid="ws-queued-save"]').trigger('click')
    await flushPromises()
    await w.setProps({ busy: false })
    await flushPromises()
    expect(w.emitted('send')!.at(-1)).toEqual(['no mention', []])
    w.unmount()
  })

  it('keeps queued prompts with a notice when turns are used up or the chat closes', async () => {
    const w = mountChat({ busy: true })
    await submit(w, 'keep me')
    const ai = sampleView().ai
    await w.setProps({ busy: false, ai: { ...ai, turnsLeft: 0 } })
    await flushPromises()
    expect(w.emitted('send')).toBeUndefined()
    expect(rows(w)).toEqual(['workspace.chat.queued.labelkeep me'])
    expect(w.get('[data-testid="ws-queue-hold"]').text()).toBe('workspace.chat.queued.limit')
    expect(w.get('[data-testid="ws-chat-closed"]').text()).toContain('workspace.chat.closed.limit')
    expect(w.find('[data-testid="ws-input"]').exists()).toBe(false)

    await w.setProps({ ai: { available: false, reason: 'sensitive', turnsLeft: 1 } })
    await flushPromises()
    expect(w.emitted('send')).toBeUndefined()
    expect(rows(w)).toEqual(['workspace.chat.queued.labelkeep me'])
    expect(w.get('[data-testid="ws-queue-hold"]').text()).toBe('workspace.chat.queued.closed')
    expect(w.get('[data-testid="ws-chat-closed"]').text()).toContain('workspace.chat.closed.restricted')
    w.unmount()
  })

  it('restores the prompted item and stops the queue on a send error', async () => {
    const w = mountChat({ busy: true })
    await submit(w, 'first')
    await submit(w, 'second')
    await w.setProps({ busy: false })
    await flushPromises()
    expect(w.emitted('send')).toEqual([['first', []]])
    await w.setProps({ busy: true })
    await flushPromises()
    await w.setProps({ busy: false, error: 'workspace.error.failed' })
    await flushPromises()
    expect(w.emitted('send')).toEqual([['first', []]])
    expect(w.get('[data-testid="ws-chat-error"]').text()).toContain('workspace.error.failed')
    expect(rows(w)).toEqual(['workspace.chat.queued.labelfirst', 'workspace.chat.queued.labelsecond'])
    // Removing the failed prompt lets the next one go.
    await w.findAll('[data-testid="ws-queued-remove"]')[0]!.trigger('click')
    await flushPromises()
    expect(w.emitted('send')).toEqual([
      ['first', []],
      ['second', []],
    ])
    w.unmount()
  })

  it('queues the same way in the design workspace chat', async () => {
    const w = mountChat({ busy: true, design: true })
    await submit(w, 'design prompt')
    expect(rows(w)[0]).toContain('design prompt')
    await w.setProps({ busy: false })
    await flushPromises()
    expect(w.emitted('send')).toEqual([['design prompt', []]])
    w.unmount()
  })
})
