// @vitest-environment happy-dom
import { TaskAiDraftReason, type TaskAiDraftResponse, type TaskViewData } from '@yoda/shared'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import AiDraft from '../app/components/task/AiDraft.vue'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'
import { applyAiDraft } from '../app/utils/taskView'

/** The AI's draft of a person's task (docs/design/task-ai-draft.md): its card, and how its fields meet the form's own. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

globalThis.visualViewport ??= Object.assign(new EventTarget(), { width: 1024, height: 768, offsetLeft: 0, offsetTop: 0, scale: 1 }) as never

const help = (o: Partial<TaskAiDraftResponse> = {}): TaskAiDraftResponse =>
  ({ state: 'ready', reason: null, runsLeft: 2, mine: true, draft: { text: 'สิ่งที่พบ', data: null, confidence: 'medium', missing: ['no logs'], byRunner: false, code: null, updatedAt: 'x' }, ...o }) as TaskAiDraftResponse
const card = (props: Record<string, unknown>) =>
  mount(AiDraft, { props: props as never, attachTo: document.body, global: { plugins: [createVuetify({ components, directives })] } })
const at = (id: string) => `[data-testid="task-ai-draft${id}"]`

afterEach(() => {
  document.body.innerHTML = ''
})

describe('the AI draft card', () => {
  it('shows the draft with use, draft again and discard for the person whose task it is', async () => {
    const w = card({ help: help() })
    expect(w.get(at('-body')).text()).toContain('สิ่งที่พบ')
    await w.get(at('-use')).trigger('click')
    await w.get(at('-redraft')).trigger('click')
    await w.get(at('-discard')).trigger('click')
    expect(Object.keys(w.emitted())).toEqual(expect.arrayContaining(['use', 'redraft', 'discard']))
    w.unmount()
  })

  it('others only read it', () => {
    const w = card({ help: help({ mine: false }) })
    expect(w.find(at('-body')).exists()).toBe(true)
    for (const id of ['-use', '-redraft', '-discard']) expect(w.find(at(id)).exists()).toBe(false)
    w.unmount()
  })

  it('asks before replacing what the person typed; keeping it changes nothing', async () => {
    const w = card({ help: help(), typed: true })
    await w.get(at('-use')).trigger('click')
    await nextTick()
    expect(w.emitted('use')).toBeUndefined()
    document.querySelector<HTMLElement>(at('-keep'))!.click()
    await nextTick()
    expect(w.emitted('use')).toBeUndefined()
    await w.get(at('-use')).trigger('click')
    await nextTick()
    document.querySelector<HTMLElement>(at('-replace-yes'))!.click()
    expect(w.emitted('use')).toHaveLength(1)
    w.unmount()
  })

  it('folds once used, with undo in place of use', async () => {
    const w = card({ help: help() })
    await w.setProps({ used: true } as never)
    expect(w.find(at('-body')).exists()).toBe(false)
    expect(w.get(at('-toggle')).attributes('aria-expanded')).toBe('false')
    await w.get(at('-undo')).trigger('click')
    expect(w.emitted('undo')).toHaveLength(1)
    w.unmount()
  })

  it('says when the AI is writing or a runner is reading the code, and why there is none', () => {
    const say = (h: Partial<TaskAiDraftResponse>) => {
      const w = card({ help: help({ draft: null, ...h }) })
      const text = w.get(at('')).text()
      w.unmount()
      return text
    }
    expect(say({ state: 'pending' })).toContain('taskView.aiDraft.pending')
    expect(say({ state: 'runner' })).toContain('taskView.aiDraft.runner')
    expect(say({ state: 'skipped', reason: 'no_helper' })).toContain('taskView.aiDraft.reason.no_helper')
  })

  it('a review of code says when its merge requests have moved on, with draft again beside it', async () => {
    const code = { merges: [{ iid: 526, url: 'https://x.example/526', repo: 'fin/pay', commit: 'a'.repeat(40) }], diffOnly: false, outdated: false }
    const w = card({ help: help({ draft: { ...help().draft!, code } }) })
    expect(w.find(at('-outdated')).exists()).toBe(false)
    await w.setProps({ help: help({ draft: { ...help().draft!, code: { ...code, outdated: true } } }) } as never)
    expect(w.get(at('-outdated')).text()).toBe('taskView.aiDraft.outdated')
    expect(w.find(at('-redraft')).exists()).toBe(true)
    // Written before the commit was recorded.
    await w.setProps({ help: help({ draft: { ...help().draft!, code: { ...code, merges: [], outdated: true } } }) } as never)
    expect(w.get(at('-outdated')).text()).toBe('taskView.aiDraft.unrecorded')
    w.unmount()
  })

  it('every reason has its words in both languages', () => {
    for (const l of [en, th]) for (const r of TaskAiDraftReason.options) expect((l.taskView.aiDraft.reason as Record<string, string>)[r], r).toBeTruthy()
  })

  it('no more runs today: draft again is gone; nothing to say: no card', () => {
    const w = card({ help: help({ runsLeft: 0 }) })
    expect(w.find(at('-redraft')).exists()).toBe(false)
    w.unmount()
    const none = card({ help: help({ state: 'skipped', draft: null, runsLeft: 0 }) })
    expect(none.find(at('')).exists()).toBe(false)
    none.unmount()
  })
})

describe('applyAiDraft', () => {
  it('keeps the test cases of the task and takes only the notes', () => {
    const fresh = { view: 'verify', version: 1, cases: [{ id: 'TC-1', title: 'a', result: null, note: '' }] } as unknown as TaskViewData
    const ai = { view: 'verify', version: 1, cases: [{ id: 'tc-1', title: 'x', result: 'pass', note: 'check the log' }, { id: 'TC-9', title: 'made up', result: 'pass', note: '' }] } as unknown as TaskViewData
    expect(applyAiDraft(fresh, ai)).toEqual({ view: 'verify', version: 1, cases: [{ id: 'TC-1', title: 'a', result: null, note: 'check the log' }] })
  })

  it('fields of another form, or none, change nothing', () => {
    const fresh = { view: 'verify', version: 1, cases: [] } as unknown as TaskViewData
    expect(applyAiDraft(fresh, { view: 'design', version: 1 } as unknown as TaskViewData)).toBeNull()
    expect(applyAiDraft(fresh, null)).toBeNull()
  })
})
