// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import MarkdownView from '../app/components/MarkdownView.vue'
import Chat from '../app/components/workspace/Chat.vue'
import ChatLayoutControl from '../app/components/workspace/ChatLayoutControl.vue'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'
import DesignScreen from '../app/components/workspace/design/Screen.vue'
import RequirementsScreen from '../app/components/workspace/Screen.vue'
import { designView } from '../app/mockups/workspace/design-sample'
import { sampleView } from '../app/mockups/workspace/sample'

// 1.117.18: the chat of both workspaces sits beside the work, wide, below it or hidden, remembered on this browser.

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= { width: 1024, height: 768, offsetLeft: 0, offsetTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} } as never

const KEY = 'yoda.workspace.chatLayout'
let w: VueWrapper | null = null

type View = ReturnType<typeof designView> | ReturnType<typeof sampleView>
async function open(screen: unknown, view: View, width = 1440) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  w = mount(screen as never, {
    props: {
      view, viewing: view.headN, model: view.model, diff: null, chat: { busy: false, working: [], error: '' }, saving: false, editError: '',
      doc: { open: false, loading: false, value: null, busy: false, error: '' }, note: { busy: false, error: '' }, screens: { busy: false, error: '' }, loadDoc: vi.fn(),
      initialTab: 'history',
    } as never,
    global: { plugins: [createVuetify({ components })], components: { WorkspaceChatLayoutControl: ChatLayoutControl, WorkspaceChat: Chat, MarkdownView }, config: { warnHandler: () => {} } },
    attachTo: document.body,
  })
  await flushPromises()
  return w
}
const MODES = ['side', 'wide', 'bottom', 'hidden'] as const
const control = () => w!.find('[data-testid="ws-chat-layout"]')
const pick = (l: string) => w!.get(`[data-testid="ws-chat-layout-${l}"]`).trigger('click')
/** The layout class on the body; exactly one at a time. */
const layouts = () => w!.get('.ws-body').classes().filter((c) => c.startsWith('ws-body--chat-'))
const pressed = () => w!.findAll('[data-testid="ws-chat-layout"] [aria-pressed="true"]').map((b) => b.attributes('aria-label'))
const chatVisible = () => (w!.get('[data-testid="ws-chat"]').element as HTMLElement).style.display !== 'none'
const show = () => w!.find('[data-testid="ws-chat-show"]')
const input = () => w!.get('[data-testid="ws-input"] textarea')

beforeEach(() => window.localStorage.clear())
afterEach(() => {
  w?.unmount()
  w = null
  vi.restoreAllMocks()
})

describe.each([
  ['requirements', RequirementsScreen, sampleView],
  ['design', DesignScreen, designView],
] as const)('the chat layout of the %s workspace', (_name, screen, sample) => {
  it('starts beside the work and offers four labelled choices, the current one pressed', async () => {
    await open(screen, sample())
    expect(layouts()).toEqual(['ws-body--chat-side'])
    expect(control().attributes()).toMatchObject({ role: 'group', 'aria-label': 'workspace.chat.layout.title' })
    expect(control().findAll('button').map((b) => b.attributes('aria-label'))).toEqual(MODES.map((l) => `workspace.chat.layout.${l}`))
    expect(control().findAll('button').every((b) => b.attributes('title') === b.attributes('aria-label'))).toBe(true)
    expect(pressed()).toEqual(['workspace.chat.layout.side'])
    expect(show().exists()).toBe(false)
  })

  it.each(MODES)('switches to %s and remembers it', async (l) => {
    await open(screen, sample())
    await pick(l === 'side' ? 'wide' : 'side')
    await pick(l)
    expect(layouts()).toEqual([`ws-body--chat-${l}`])
    expect(pressed()).toEqual([`workspace.chat.layout.${l}`])
    expect(chatVisible()).toBe(l !== 'hidden')
    expect(window.localStorage.getItem(KEY)).toBe(l)
    w!.unmount()
    await open(screen, sample())
    expect(layouts()).toEqual([`ws-body--chat-${l}`])
  })

  it('"Show chat" brings a hidden chat back to where it was and takes the focus there', async () => {
    await open(screen, sample())
    await pick('bottom')
    await pick('hidden')
    expect(show().text()).toBe('workspace.chat.layout.show')
    await show().trigger('click')
    await flushPromises()
    expect(layouts()).toEqual(['ws-body--chat-bottom'])
    expect(chatVisible()).toBe(true)
    expect(show().exists()).toBe(false)
    expect(document.activeElement?.getAttribute('data-testid')).toBe('ws-chat-layout-bottom')
  })

  it('says on "Show chat" that the AI is working or a turn failed', async () => {
    window.localStorage.setItem(KEY, 'hidden')
    await open(screen, { ...sample(), turn: null } as View)
    expect(w!.find('[data-testid="ws-chat-show-status"]').exists()).toBe(false)
    await w!.setProps({ chat: { busy: true, working: [], error: '' } } as never)
    expect(show().text()).toContain('workspace.chat.layout.working')
    await w!.setProps({ chat: { busy: false, working: [], error: 'x' } } as never)
    expect(show().text()).toContain('workspace.chat.layout.failed')
  })

  it('keeps the typed text and the queued prompts in every layout, and sends the queue while hidden', async () => {
    await open(screen, { ...sample(), turn: null } as View)
    await w!.setProps({ chat: { busy: true, working: [], error: '' } } as never)
    await input().setValue('queued one')
    await w!.get('.ws-chat__form').trigger('submit')
    await input().setValue('half a thought')
    const el = w!.get('[data-testid="ws-chat"]').element
    for (const l of ['wide', 'bottom', 'hidden', 'side', 'hidden']) {
      await pick(l)
      expect(w!.get('[data-testid="ws-chat"]').element).toBe(el)
      expect((input().element as HTMLTextAreaElement).value).toBe('half a thought')
      expect(w!.findAll('[data-testid="ws-queued"]')).toHaveLength(1)
    }
    await w!.setProps({ chat: { busy: false, working: [], error: '' } } as never)
    await flushPromises()
    expect(w!.emitted('send')).toEqual([['queued one', []]])
  })

  it('shown again, the chat goes to the latest message', async () => {
    window.localStorage.setItem(KEY, 'hidden')
    await open(screen, sample())
    const scroll = vi.spyOn(w!.get('.ws-chat__list').element, 'scrollTo')
    await show().trigger('click')
    await flushPromises()
    expect(scroll).toHaveBeenCalled()
  })

  it.each(MODES)('a phone keeps its chat and work tabs when %s is remembered', async (l) => {
    window.localStorage.setItem(KEY, l)
    await open(screen, sample(), 1023)
    expect(w!.find('[data-testid="ws-panes"]').exists()).toBe(true)
    expect(control().exists()).toBe(false)
    expect(show().exists()).toBe(false)
    expect(layouts()).toEqual(['ws-body--chat-side'])
    expect(chatVisible()).toBe(false)
    await w!.get('[data-testid="ws-panes"] [value="chat"], [data-testid="ws-panes"] button').trigger('click')
    await flushPromises()
    expect(chatVisible()).toBe(true)
  })

  it('has no choices when there is no chat, even when remembered', async () => {
    window.localStorage.setItem(KEY, 'hidden')
    const view = sample()
    await open(screen, { ...view, messages: [], ai: { ...view.ai, available: false, reason: 'no_ai' } } as View)
    expect(w!.find('[data-testid="ws-no-ai"]').exists()).toBe(true)
    expect(control().exists()).toBe(false)
    expect(show().exists()).toBe(false)
  })

  it('ignores an unknown remembered value, and works when the browser blocks storage', async () => {
    window.localStorage.setItem(KEY, 'sideways')
    await open(screen, sample())
    expect(layouts()).toEqual(['ws-body--chat-side'])
    w!.unmount()
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('blocked')
    })
    await open(screen, sample())
    await pick('wide')
    expect(layouts()).toEqual(['ws-body--chat-wide'])
  })
})

it('names every layout in both languages', () => {
  const keys = ['title', ...MODES, 'show', 'working', 'failed']
  for (const l of [en, th]) expect(Object.keys(l.workspace.chat.layout)).toEqual(keys)
})
