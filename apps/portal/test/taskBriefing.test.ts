import { readFileSync } from 'node:fs'
import type { BriefingSource, TaskBriefingResponse } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import AskAi from '../app/components/task/AskAi.vue'
import Briefing from '../app/components/task/Briefing.vue'
import BriefingDiagram from '../app/components/task/BriefingDiagram.vue'
import { diagramLayout, sourceLink, type PlainBriefing } from '../app/utils/taskView'
import { render } from './support/render'

const plain: PlainBriefing = { what: 'ทำตามคำสั่ง', why: 'เหตุผลเดิม', doneWhen: ['ก'], how: ['อ่าน'], sources: [{ key: 'draft-requirements', title: 'ร่าง', kind: 'requirements' }] }
const src = (id: string, kind: BriefingSource['kind'], over: Partial<BriefingSource> = {}): BriefingSource => ({ id, kind, title: `t-${id}`, key: null, attachmentId: null, entryId: null, department: false, ...over })
const ai = (over: Partial<TaskBriefingResponse> = {}): TaskBriefingResponse => ({
  state: 'ready',
  reason: null,
  briefing: {
    what: 'สรุปโดย AI ว่าทำอะไร',
    why: 'เพราะผู้ป่วยโทรไม่ติด',
    doneWhen: 'มีเกณฑ์ยอมรับครบ',
    how: ['ขั้นหนึ่ง'],
    facts: [{ text: 'ข้อเท็จจริง', source: 'S1' }],
    links: ['S2'],
    next: 'เริ่มเลย',
    questions: ['ถามอะไร'],
    diagram: null,
  },
  stale: false,
  sources: [src('S1', 'request'), src('S2', 'input', { key: 'draft-requirements' })],
  updatedAt: '2026-12-06T03:00:00Z',
  refreshesLeft: 2,
  canAsk: true,
  ...over,
})

describe('sourceLink and diagramLayout', () => {
  const ctx = { workItemId: 'w1', projectId: 'p1' }
  it('opens each kind of source where it lives', () => {
    expect(sourceLink(src('S1', 'input', { key: 'k' }), ctx)).toEqual({ href: '#input-k' })
    expect(sourceLink(src('S1', 'request'), ctx)).toEqual({ to: '/work-items/w1' })
    expect(sourceLink(src('S1', 'knowledge', { entryId: 'e1' }), ctx)).toEqual({ to: '/projects/p1/knowledge/e1' })
    expect(sourceLink(src('S1', 'knowledge', { entryId: 'e2', department: true }), ctx)).toEqual({ to: '/shared?tab=knowledge&entry=e2' })
    expect(sourceLink(src('S1', 'attachment'), ctx)).toEqual({ href: '#task-inputs' })
  })
  it('puts each node one column right of its furthest parent, and survives a cycle', () => {
    const l = diagramLayout({ nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }], edges: [{ from: 'a', to: 'b', label: null }, { from: 'a', to: 'c', label: null }, { from: 'b', to: 'c', label: null }] })
    expect(l.nodes.map(n => [n.id, n.col, n.row])).toEqual([['a', 0, 0], ['b', 1, 0], ['c', 2, 0]])
    expect(l.cols).toBe(3)
    const cyc = diagramLayout({ nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], edges: [{ from: 'a', to: 'b', label: null }, { from: 'b', to: 'a', label: null }] })
    expect(Math.max(...cyc.nodes.map(n => n.col))).toBeLessThan(2)
  })
})

describe('Briefing with AI', () => {
  it('shows the plain briefing (grey) while the AI one is made', async () => {
    const html = await render(Briefing, { briefing: plain, ai: ai({ state: 'pending', briefing: null, sources: [], updatedAt: null }) })
    expect(html).toContain('data-kind="plain"')
    expect(html).toContain('ทำตามคำสั่ง')
    expect(html).toContain('data-testid="briefing-pending"')
    expect(html).not.toContain('briefing-refresh')
  })
  it('draws the AI briefing with its meta line and refresh for staff', async () => {
    const html = await render(Briefing, { briefing: plain, ai: ai(), context: { workItemId: 'w', projectId: 'p' } })
    expect(html).toContain('data-kind="ai"')
    expect(html).toContain('สรุปโดย AI ว่าทำอะไร')
    expect(html).toContain('มีเกณฑ์ยอมรับครบ')
    expect(html).toContain('data-testid="briefing-meta"')
    expect(html).toContain('data-testid="briefing-refresh"')
    expect(html).toContain('data-testid="briefing-next"')
  })
  it('tags a withheld item "no AI" and offers no refresh', async () => {
    const html = await render(Briefing, { briefing: plain, ai: { ...ai({ state: 'plain', reason: 'no_ai', briefing: null, sources: [], refreshesLeft: 0, canAsk: false }) } })
    expect(html).toContain('data-testid="briefing-no-ai"')
    expect(html).not.toContain('briefing-refresh')
  })
  it('a requester sees the tiles only: no tag, meta, next or refresh', async () => {
    const html = await render(Briefing, { briefing: plain, requester: true, ai: ai({ sources: [], refreshesLeft: 0, canAsk: false }) })
    expect(html).toContain('สรุปโดย AI ว่าทำอะไร')
    for (const id of ['briefing-meta', 'briefing-refresh', 'briefing-next', 'briefing-pending']) expect(html).not.toContain(id)
    expect(html).not.toContain('taskView.ai.byAi')
  })
  it('the diagram draws labels as text', async () => {
    const html = await render(BriefingDiagram, { diagram: { nodes: [{ id: 'a', label: '<b>ขอ</b>' }, { id: 'b', label: 'อนุมัติ' }], edges: [{ from: 'a', to: 'b', label: 'ส่ง' }] } })
    expect(html).toContain('&lt;b&gt;ขอ&lt;/b&gt;')
    expect(html).not.toContain('<b>')
    expect(html).toContain('class="bd__edge"')
  })
})

describe('AskAi', () => {
  it('is a floating button that opens a sheet on a phone (server render has phone width)', async () => {
    const html = await render(AskAi, { taskId: 't1', suggestions: ['ใครอนุมัติ'], context: { workItemId: 'w', projectId: 'p' } })
    expect(html).toContain('data-testid="ask-fab"')
    expect(html).toContain('taskView.ask.title')
    expect(html).not.toContain('data-testid="task-ask"')
  })

  // Owner report: in the 340px side column one long source title widened every turn, and the card clipped the answers.
  it('wraps long content instead of widening the card', () => {
    const css = readFileSync(new URL('../app/components/task/AskAi.vue', import.meta.url), 'utf8').split('<style scoped>')[1]!
    const rule = (cls: string) => css.match(new RegExp(`^\\.${cls} \\{([^}]*)\\}`, 'm'))?.[1] ?? ''
    for (const grid of ['ask__turns', 'ask__turn']) expect(rule(grid), grid).toContain('grid-template-columns: minmax(0, 1fr)')
    for (const text of ['ask__q', 'ask__a', 'ask__src']) expect(rule(text), text).toContain('overflow-wrap: anywhere')
    expect(css).not.toContain('nowrap')
  })
})
