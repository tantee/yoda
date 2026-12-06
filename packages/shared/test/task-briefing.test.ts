import { describe, expect, it } from 'vitest'
import { BriefingModelOutput, cleanAnswer, cleanBriefing, requesterBriefing, TaskAskInput, type BriefingSource } from '../src/index.js'

const raw = (over: Partial<BriefingModelOutput> = {}): BriefingModelOutput => ({
  what: 'Draft the requirements',
  why: 'Patients cannot get through by phone',
  doneWhen: 'Stories with acceptance criteria',
  how: ['Read', 'Write', 'Check', 'Ask', 'Send', 'Extra'],
  facts: [
    { text: 'LINE booking', source: 'S1' },
    { text: 'Made up', source: 'S9' },
    { text: '  ', source: 'S1' },
  ],
  links: ['S2', 'S9', 'S2', 'S1'],
  next: '',
  questions: ['a', 'b', 'c', 'd'],
  diagram: null,
  ...over,
})
const ids = new Set(['S1', 'S2'])

describe('cleanBriefing', () => {
  it('drops facts and links citing an unknown source, and trims lists', () => {
    const b = cleanBriefing(raw(), ids)!
    expect(b.facts).toEqual([{ text: 'LINE booking', source: 'S1' }])
    expect(b.links).toEqual(['S2', 'S1'])
    expect(b.how).toHaveLength(5)
    expect(b.questions).toHaveLength(3)
    expect(b.next).toBeNull()
  })
  it('shortens long text instead of failing, and needs a "what"', () => {
    expect(cleanBriefing(raw({ what: 'x'.repeat(2000) }), ids)!.what).toHaveLength(600)
    expect(cleanBriefing(raw({ what: '  ' }), ids)).toBeNull()
  })
  it('keeps a small diagram whose edges join its own nodes', () => {
    const nodes = Array.from({ length: 10 }, (_, i) => ({ id: `n${i}`, label: `Node ${i}` }))
    const d = cleanBriefing(raw({ diagram: { nodes: [...nodes, { id: 'n0', label: 'dup' }], edges: [{ from: 'n0', to: 'n1', label: 'next' }, { from: 'n0', to: 'zz', label: null }, { from: 'n2', to: 'n2', label: null }] } }), ids)!.diagram!
    expect(d.nodes).toHaveLength(8)
    expect(d.edges).toEqual([{ from: 'n0', to: 'n1', label: 'next' }])
    expect(cleanBriefing(raw({ diagram: { nodes: [nodes[0]!], edges: [] } }), ids)!.diagram).toBeNull()
  })
  it('a requester gets the four tiles only', () => {
    const b = requesterBriefing(cleanBriefing(raw({ diagram: { nodes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], edges: [] } }), ids)!)
    expect(b).toMatchObject({ facts: [], links: [], questions: [], diagram: null, what: 'Draft the requirements' })
  })
})

describe('cleanAnswer and TaskAskInput', () => {
  const sources: BriefingSource[] = [{ id: 'S1', kind: 'request', title: 'Request', key: null, attachmentId: null, entryId: null, department: false }]
  it('keeps only the sources it was given, once each', () => {
    expect(cleanAnswer({ answer: ['One', ' ', 'Two'], sources: ['S1', 'S1', 'S5'], handoff: false }, sources)).toEqual({ answer: ['One', 'Two'], sources, handoff: false })
  })
  it('limits the question and the history', () => {
    expect(TaskAskInput.safeParse({ question: '  ' }).success).toBe(false)
    expect(TaskAskInput.safeParse({ question: 'q', history: Array.from({ length: 5 }, () => ({ question: 'a', answer: 'b' })) }).success).toBe(false)
    expect(TaskAskInput.parse({ question: ' q ' })).toEqual({ question: 'q', history: [] })
  })
})
