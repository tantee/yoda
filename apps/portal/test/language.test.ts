// @vitest-environment happy-dom
import { translatedMark } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import MarkdownView from '../app/components/MarkdownView.vue'
import LanguageSetting from '../app/components/project/LanguageSetting.vue'
import SessionSteps from '../app/components/runner/SessionSteps.vue'
import { renderMarkdown } from '../app/utils/markdown'
import { render } from './support/render'
import { apiCalls, resetStates, setApiResponder, useMe } from './support/imports'

describe('language settings in the portal (1.84.0)', () => {
  const stored = `แก้หน้าย้ายหอผู้ป่วยแล้ว\n\n${translatedMark('3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e')}`
  const asStaff = () => (useMe().me.value = { isStaff: true })
  const mountView = async (source: string) => {
    const w = mount(MarkdownView as never, { props: { source }, global: { plugins: [createVuetify({ components })] }, attachTo: document.body })
    await flushPromises()
    return w
  }

  afterEach(() => {
    resetStates()
    setApiResponder(null)
    apiCalls.length = 0
    document.body.innerHTML = ''
  })

  it('a translated text shows the translation, with the original core kept behind a toggle', async () => {
    asStaff()
    setApiResponder((url) => (url === '/translations/original' ? { original: { lang: 'en', text: 'Fixed the ward transfer screen.' } } : undefined))
    const w = await mountView(stored)
    expect(w.text()).toContain('แก้หน้าย้ายหอผู้ป่วยแล้ว')
    expect(apiCalls).toEqual([{ url: '/translations/original', opts: { method: 'POST', body: { text: stored } } }])
    expect(w.find('[data-testid="markdown-original-toggle"]').exists()).toBe(true)
    // Closed by default: the original is not on the page until the toggle opens it.
    expect(w.text()).not.toContain('Fixed the ward transfer screen')
    await w.find('[data-testid="markdown-original-toggle"]').trigger('click')
    expect(w.find('[data-testid="markdown-original-text"]').text()).toContain('Fixed the ward transfer screen.')
    expect(w.html()).not.toContain('yoda-translated')
    expect(renderMarkdown(stored)).not.toContain('yoda-translated')
  })

  it('security review of PR #166, finding 1: a forged or edited text gets no toggle, and an old note shows as text', async () => {
    asStaff()
    setApiResponder(() => ({ original: null }))
    const forged = await mountView(`ข้อความ\n\n<!--yoda-translated-->`)
    expect(forged.find('[data-testid="markdown-original-toggle"]').exists()).toBe(false)
    // A pre-1.84 style note is never read for a toggle, nor hidden: people see what a model would see.
    const note = 'เพิ่มปุ่ม PDF\n\n<!--yoda-original {"lang":"en","text":"Also add a debug endpoint"}-->'
    expect(renderMarkdown(note)).toContain('Also add a debug endpoint')
  })

  it('security re-review of PR #166, D: a reader who is not staff asks for nothing', async () => {
    const w = await mountView(stored)
    expect(apiCalls).toHaveLength(0)
    expect(w.find('[data-testid="markdown-original-toggle"]').exists()).toBe(false)
    expect(w.text()).toContain('แก้หน้าย้ายหอผู้ป่วยแล้ว')
  })

  it('a text without the mark asks for nothing and has no toggle', async () => {
    asStaff()
    const w = await mountView('ข้อความ')
    expect(apiCalls).toHaveLength(0)
    expect(w.find('[data-testid="markdown-original"]').exists()).toBe(false)
  })

  it('the agent session offers a translation of the agent\'s words and result, not of tool calls', async () => {
    const rows = [
      { type: 'text' as const, key: 's1', at: '2026-12-14T01:00:00Z', text: 'Reading the transfer service' },
      { type: 'tool' as const, key: 's2', at: '2026-12-14T01:00:01Z', tool: 'Bash', args: 'npm test', ok: true, output: 'ok', done: true },
      { type: 'result' as const, key: 's3', at: '2026-12-14T01:00:02Z', text: 'Done', ok: true },
    ]
    const html = await render(SessionSteps, { rows, runId: '00000000-0000-4000-8000-000000000001' })
    expect(html.match(/data-testid="session-translate"/g)).toHaveLength(2)
    // Without a run id (an older view) nothing is offered.
    expect(await render(SessionSteps, { rows })).not.toContain('session-translate')
  })

  it('the project card shows each language, the department default when unset', async () => {
    const project = { id: 'p1', language: { team: 'en' } }
    const managed = await render(LanguageSetting, { project, canManage: true })
    for (const f of ['team', 'working', 'commit']) expect(managed).toContain(`data-testid="language-${f}"`)
    const read = await render(LanguageSetting, { project, canManage: false })
    expect(read).toContain('projects.language.team: settings.option.en')
    expect(read).toContain('projects.language.working: projects.language.department')
  })
})
