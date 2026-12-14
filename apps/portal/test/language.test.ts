import { withOriginal } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import MarkdownView from '../app/components/MarkdownView.vue'
import LanguageSetting from '../app/components/project/LanguageSetting.vue'
import SessionSteps from '../app/components/runner/SessionSteps.vue'
import { renderMarkdown } from '../app/utils/markdown'
import { render } from './support/render'

describe('language settings in the portal (1.84.0)', () => {
  const stored = withOriginal('แก้หน้าย้ายหอผู้ป่วยแล้ว', 'Fixed the ward transfer screen --> done.', 'en')

  it('a translated text shows the translation, with its original behind a toggle and never as raw text', async () => {
    const html = await render(MarkdownView, { source: stored })
    expect(html).toContain('แก้หน้าย้ายหอผู้ป่วยแล้ว')
    expect(html).toContain('data-testid="markdown-original-toggle"')
    expect(html).toContain('common.original.translated')
    // Closed by default: the original is not on the page until the toggle opens it.
    expect(html).not.toContain('Fixed the ward transfer screen')
    expect(html).not.toContain('yoda-original')
    expect(renderMarkdown(stored)).not.toContain('yoda-original')
    expect(renderMarkdown(stored)).not.toContain('Fixed the ward')
  })

  it('a text without an original has no toggle', async () => {
    const html = await render(MarkdownView, { source: 'ข้อความ' })
    expect(html).not.toContain('markdown-original')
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
