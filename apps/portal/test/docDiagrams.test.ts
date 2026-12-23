// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { URL as NodeURL } from 'node:url'
import { renderToString } from '@vue/test-utils'
import { applyOps, flowMermaid, srsMarkdown } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import MarkdownView from '../app/components/MarkdownView.vue'
import { v7 } from '../app/mockups/workspace/sample'
import { mermaidCodeSafe, readableMermaid } from '../app/utils/diagramSafety'
import { MARKDOWN_DIAGRAMS_MAX, markdownSegments } from '../app/utils/markdown'

// 1.95.1: a requirements or design document handed in from a workspace shows its flows as diagrams, not as Mermaid.

describe('markdownSegments', () => {
  it('draws only the hand-off’s own top-level screen markers once, leaving code, unknown screens and remote images alone', () => {
    const picture = '![S-1 Name \\[edited\\]](yoda-screen:S-1)'
    const source = ['# Requirements', '> ' + picture, '```\n' + picture + '\n```', picture, picture, '![S-2](yoda-screen:S-2)', '![x](https://example.org/image.png)', '```mermaid\nflowchart TD\n```'].join('\n\n')
    const segments = markdownSegments(source, { links: false, screens: [{ key: 'S-1', roundId: 'agreed' }] })
    expect(segments.map((s) => s.kind)).toEqual(['html', 'screen', 'html', 'mermaid'])
    expect(segments[1]).toEqual({ kind: 'screen', roundId: 'agreed', alt: 'S-1 Name [edited]' })
    expect(JSON.stringify(segments)).not.toContain('<img')
    expect(markdownSegments(source).some((s) => s.kind === 'screen')).toBe(false)
  })

  it('cuts a document at its top-level mermaid blocks and keeps the rest as rendered Markdown', () => {
    const s = markdownSegments('## 5. ลำดับงาน (flow)\n\n### FL-1 Flow\n\n```mermaid\nflowchart TD\n  a["x"] --> b\n```\n\nafter **bold**\n')
    expect(s.map((x) => x.kind)).toEqual(['html', 'mermaid', 'html'])
    expect(s[0]).toMatchObject({ kind: 'html' })
    expect((s[0] as { html: string }).html).toContain('<h3>FL-1 Flow</h3>')
    expect(s[1]).toEqual({ kind: 'mermaid', code: 'flowchart TD\n  a["x"] --> b' })
    expect((s[2] as { html: string }).html).toContain('<strong>bold</strong>')
  })

  it('leaves any other block as code: another language, a fence inside a list or quote, and blocks past the limit', () => {
    expect(markdownSegments('```js\nflowchart TD\n```').map((x) => x.kind)).toEqual(['html'])
    expect(markdownSegments('- item\n\n  ```mermaid\n  flowchart TD\n  ```').map((x) => x.kind)).toEqual(['html'])
    expect(markdownSegments('> ```mermaid\n> flowchart TD\n> ```').map((x) => x.kind)).toEqual(['html'])
    const many = Array.from({ length: MARKDOWN_DIAGRAMS_MAX + 2 }, () => '```mermaid\nflowchart TD\n  a --> b\n```').join('\n\n')
    expect(markdownSegments(many).filter((x) => x.kind === 'mermaid')).toHaveLength(MARKDOWN_DIAGRAMS_MAX)
  })

  it('never passes raw HTML through around a diagram', () => {
    const html = markdownSegments('<script>x</script>\n\n```mermaid\nflowchart TD\n```\n\n<img src=x>').filter((x) => x.kind === 'html').map((x) => (x as { html: string }).html).join('')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img')
  })

  it('draws every diagram of the SRS the hand-off writes', () => {
    const md = srsMarkdown(v7, { lang: 'th', title: 'นัด', versionN: 7, agreedAt: null })
    const fences = md.match(/```mermaid/g)?.length ?? 0
    expect(fences).toBeGreaterThan(0)
    expect(markdownSegments(md).filter((x) => x.kind === 'mermaid')).toHaveLength(fences)
  })
})

describe('readableMermaid', () => {
  it('writes the entity codes of a document made before 1.95.1 as characters, never as a straight quote', () => {
    const old = 'flowchart TD\n  n_8["แสดงสถานะ #quot;ไม่พบข้อมูล#quot; #35;1 50#37; #35;quot; #37;#37;{x}"]'
    const now = readableMermaid(old)
    expect(now).toBe('flowchart TD\n  n_8["แสดงสถานะ “ไม่พบข้อมูล” #1 50% ＃quot; ％％{x}"]')
    expect(now.split('"').length).toBe(old.split('"').length)
    expect(mermaidCodeSafe(now)).toBe(true)
  })

  it('leaves a sequence diagram, which decodes its own codes', () => {
    const seq = 'sequenceDiagram\n  A->>B: call #59; x'
    expect(readableMermaid(seq)).toBe(seq)
  })

  it('has nothing to change in the code made now', () => {
    const m = applyOps(v7, [], 'person').model
    const f = m.flows[0]!
    const code = flowMermaid(m, f.id)
    expect(readableMermaid(code)).toBe(code)
  })
})

describe('MarkdownView with diagrams', () => {
  const Stub = defineComponent({ props: { code: String, label: String }, setup: (p) => () => h('figure', { 'data-stub': 'mermaid' }, p.code) })
  const render = (props: Record<string, unknown>) =>
    renderToString(MarkdownView, { props, global: { plugins: [createVuetify({ components })], components: { WorkspaceMermaid: Stub, WorkspaceDocumentScreen: Screen } } })

  const Screen = defineComponent({ props: { taskId: String, roundId: String, alt: String }, setup: (p) => () => h('figure', { 'data-round': p.roundId, 'data-task': p.taskId }, p.alt) })
  it('resolves a handed-in mockup through the reading task and never through a URL in the text', async () => {
    const props = { source: '![S-1 Clinic](yoda-screen:S-1)', diagrams: true, links: false, taskId: 'signoff' }
    expect(await render(props)).not.toContain('data-round')
    const html = await render({ ...props, screens: [{ key: 'S-1', roundId: 'hand' }] })
    expect(html).toContain('data-round="hand" data-task="signoff"')
    expect(html).toContain('>S-1 Clinic</figure>')
    expect(html).not.toContain('yoda-screen:')
  })

  it('draws a mermaid block as a diagram only when asked', async () => {
    const src = '## Flow\n\n```mermaid\nflowchart TD\n  a --> b\n```\n'
    const drawn = await render({ source: src, diagrams: true })
    expect(drawn).toContain('data-stub="mermaid"')
    expect(drawn).not.toContain('<pre><code class="language-mermaid">')
    const plain = await render({ source: src })
    expect(plain).not.toContain('data-stub')
    expect(plain).toContain('language-mermaid')
  })

  it('is asked on the task page only for a result handed in from a workspace', () => {
    const page = readFileSync(new NodeURL('../app/pages/todo/[id].vue', import.meta.url), 'utf8')
    expect(page.match(/:diagrams="!!input\.result\.workspace"/g)).toHaveLength(2)
    // 1.102.0: the task's own result shows through TaskResultBody (shared with the step review).
    expect(page).toContain('<TaskResultBody :result="task.result"')
    const body = readFileSync(new NodeURL('../app/components/task/ResultBody.vue', import.meta.url), 'utf8')
    expect(body.match(/:diagrams="!!result\.workspace"/g)).toHaveLength(2)
    expect(page).toContain(':design-diagrams="designDiagrams"')
  })
})
