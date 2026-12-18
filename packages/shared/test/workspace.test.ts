import { describe, expect, it } from 'vitest'
import {
  answerOps,
  applyOps,
  changeMap,
  checkModel,
  completeness,
  contentChangedIds,
  diffModels,
  emptyModel,
  flowMermaid,
  mermaidLabel,
  openQuestions,
  seedModel,
  shown,
  srsChecks,
  srsMarkdown,
  srsParts,
  toRequirementsData,
  unknownIdsIn,
  useCaseMermaid,
  withoutId,
  WS_LIMITS,
  redactSecrets,
  redactSecretsInProse,
  type WorkspaceModel,
  type WsOp,
} from '../src/index.js'

/** A small requirement: an actor, a map with one activity and slice, a story on it, a rule and a flow. */
function sample(): WorkspaceModel {
  const ops: WsOp[] = [
    { op: 'add', kind: 'actor', fields: { title: 'Patient' }, as: '$p' },
    { op: 'add', kind: 'activity', fields: { title: 'Manage appointments', steps: [{ title: 'Reschedule' }] }, as: '$act' },
    { op: 'add', kind: 'slice', fields: { title: 'First release' }, as: '$sl' },
    {
      op: 'add',
      kind: 'story',
      as: '$s',
      fields: { title: 'Reschedule myself', role: 'a patient', want: 'to move my appointment', so: 'I need not call', ac: [{ text: 'At most twice' }], activity: '$act', step: 'ACT-1.1', slice: '$sl' },
    },
    { op: 'add', kind: 'rule', fields: { title: 'At most 2 reschedules, 3 days ahead', stories: ['$s'] } },
    { op: 'add', kind: 'useCase', fields: { title: 'Reschedule', actors: ['$p'], stories: ['$s'] } },
    {
      op: 'add',
      kind: 'flow',
      fields: {
        title: 'Patient reschedules',
        nodes: [
          { id: 'S', type: 'start', label: 'Start', lane: '$p' },
          { id: 'D', type: 'decision', label: 'Within BR-1?', lane: '$p' },
          { id: 'P', type: 'step', label: 'Pick a new slot', lane: '$p' },
          { id: 'C', type: 'step', label: 'Call the clinic', lane: '$p' },
          { id: 'E', type: 'end', label: 'Done', lane: '$p' },
        ],
        edges: [
          { from: 'S', to: 'D' },
          { from: 'D', to: 'P', label: 'yes' },
          { from: 'D', to: 'C', label: 'no' },
          { from: 'P', to: 'E' },
          { from: 'C', to: 'E' },
        ],
        stories: ['$s'],
      },
    },
  ]
  const r = applyOps(emptyModel(), ops, 'ai')
  expect(r.problems).toEqual([])
  return r.model
}

describe('workspace operations', () => {
  it('gives ids by code, resolves batch names, and keeps the AI English as the original', () => {
    const m = sample()
    expect(m.stories.map((s) => s.id)).toEqual(['US-1'])
    expect(m.stories[0]).toMatchObject({ activity: 'ACT-1', step: 'ACT-1.1', slice: 'SL-1', ac: [{ id: 'AC-1.1' }] })
    expect(m.rules[0]!.stories).toEqual(['US-1'])
    expect(m.stories[0]!.title).toEqual({ team: 'Reschedule myself', en: 'Reschedule myself' })
    expect(m.seq).toMatchObject({ US: 1, A: 1, FL: 1 })
  })

  it('never reuses an id after a removal, and clears references to it', () => {
    const r1 = applyOps(sample(), [{ op: 'remove', id: 'US-1', reason: 'not needed' }], 'person')
    expect(r1.model.rules[0]!.stories).toEqual([])
    expect(r1.model.flows[0]!.stories).toEqual([])
    const r2 = applyOps(r1.model, [{ op: 'add', kind: 'story', fields: { title: 'Again' } }], 'person')
    expect(r2.touched).toEqual(['US-2'])
  })

  it('refuses a bad operation with why and still applies the rest', () => {
    const r = applyOps(
      sample(),
      [
        { op: 'update', id: 'US-9', fields: { title: 'x' } },
        { op: 'add', kind: 'rule', fields: { title: 'Points nowhere', stories: ['US-7'] } },
        { op: 'update', id: 'US-1', fields: { priority: 'must' } },
      ],
      'person',
    )
    expect(r.problems).toHaveLength(2)
    expect(r.problems[0]).toContain('US-9 does not exist')
    expect(r.problems[1]).toContain('stories: US-7 does not exist')
    expect(r.model.stories[0]!.priority).toBe('must')
    // The refused add did not use up a number.
    expect(applyOps(r.model, [{ op: 'add', kind: 'rule', fields: { title: 'ok' } }], 'person').touched).toEqual(['BR-2'])
  })

  it("keeps a person's wording in the team language and an unchanged text's translation", () => {
    const m = sample()
    m.stories[0]!.title = { team: 'เลื่อนนัดเอง', en: 'Reschedule myself' }
    const same = applyOps(m, [{ op: 'update', id: 'US-1', fields: { title: 'Reschedule myself', priority: 'must' } }], 'ai')
    expect(same.model.stories[0]!.title).toEqual({ team: 'เลื่อนนัดเอง', en: 'Reschedule myself' })
    expect(same.texts).toEqual([])
    const person = applyOps(m, [{ op: 'update', id: 'US-1', fields: { title: 'เลื่อนนัดด้วยตัวเอง' } }], 'person')
    expect(person.model.stories[0]!.title).toEqual({ team: 'เลื่อนนัดด้วยตัวเอง', en: null })
  })

  it('keeps acceptance criteria ids when the list is sent again, and numbers new ones after the highest', () => {
    const r = applyOps(sample(), [{ op: 'update', id: 'US-1', fields: { ac: [{ id: 'AC-1.1', text: 'At most twice' }, { text: 'Three days ahead' }] } }], 'ai')
    expect(r.model.stories[0]!.ac.map((c) => c.id)).toEqual(['AC-1.1', 'AC-1.2'])
  })

  it('moves a story on the map and checks the place exists', () => {
    const withSlice = applyOps(sample(), [{ op: 'add', kind: 'slice', fields: { title: 'Later' } }], 'person').model
    const moved = applyOps(withSlice, [{ op: 'move', id: 'US-1', to: { slice: 'SL-2' } }], 'person')
    expect(moved.model.stories[0]!.slice).toBe('SL-2')
    expect(applyOps(withSlice, [{ op: 'move', id: 'US-1', to: { slice: 'SL-9' } }], 'person').problems[0]).toContain('slice SL-9 does not exist')
  })

  it('holds the limits', () => {
    let m = emptyModel()
    m = applyOps(m, Array.from({ length: WS_LIMITS.slices }, (_, i) => ({ op: 'add' as const, kind: 'slice' as const, fields: { title: `R${i}` } })), 'person').model
    const r = applyOps(m, [{ op: 'add', kind: 'slice', fields: { title: 'one too many' } }], 'person')
    expect(r.problems[0]).toContain(`already has ${WS_LIMITS.slices} slices`)
  })

  it('refuses a flow edge to a node that does not exist', () => {
    const r = applyOps(sample(), [{ op: 'update', id: 'FL-1', fields: { edges: [{ from: 'S', to: 'X' }] } }], 'ai')
    expect(r.problems[0]).toContain('S → X points to a node that does not exist')
  })
})

describe('diff, check and completeness', () => {
  it('lists added, changed and removed elements', () => {
    const a = sample()
    const b = applyOps(a, [{ op: 'update', id: 'US-1', fields: { title: 'Move my appointment' } }, { op: 'remove', id: 'BR-1' }, { op: 'add', kind: 'nfr', fields: { title: '2,000 an hour' } }], 'ai').model
    const d = diffModels(a, b)
    expect(d.map((x) => [x.id, x.change])).toEqual([
      ['US-1', 'changed'],
      ['NFR-1', 'added'],
      ['BR-1', 'removed'],
    ])
    expect(d[0]).toMatchObject({ before: 'Reschedule myself', title: 'Move my appointment', fields: ['title'] })
    expect(changeMap(d).get('BR-1')).toBe('removed')
  })

  it('finds what a version lacks', () => {
    const m = applyOps(
      sample(),
      [
        { op: 'add', kind: 'story', fields: { title: 'Unplaced' } },
        { op: 'add', kind: 'rule', fields: { title: 'Lonely rule' } },
        { op: 'add', kind: 'flow', fields: { title: 'Broken', nodes: [{ id: 'A', type: 'step', label: 'Alone' }] } },
      ],
      'person',
    ).model
    const problems = checkModel(m)
    expect(problems).toEqual(
      expect.arrayContaining([
        'US-2: the story has no acceptance criteria',
        'US-2: the story is not placed on the story map (no activity)',
        'BR-2: no story follows this rule',
        'FL-2: the flow has no start',
        'FL-2: the flow has no end',
      ]),
    )
    expect(checkModel(sample())).toEqual([])
  })

  it('counts completeness', () => {
    const m = applyOps(sample(), [{ op: 'add', kind: 'question', fields: { title: 'Which clinic number?' } }], 'person').model
    expect(completeness(m)).toEqual([
      { key: 'criteria', done: 1, total: 1 },
      { key: 'map', done: 1, total: 1 },
      { key: 'drawn', done: 1, total: 1 },
      { key: 'answered', done: 0, total: 1 },
    ])
    expect(openQuestions(m).map((q) => q.id)).toEqual(['Q-1'])
  })
})

describe('seed and hand-off', () => {
  const requirements = {
    view: 'requirements' as const,
    version: 1 as const,
    stories: [{ id: 'US-1', role: 'ผู้ป่วย', want: 'เลื่อนนัดเอง', so: 'ไม่ต้องโทร', ac: [{ id: 'AC-1.1', text: 'ไม่เกิน 2 ครั้ง' }, { id: 'AC-1.2', text: '' }] }],
    outOfScope: ['ระบบจ่ายเงิน'],
    openQuestions: ['นับวันหยุดไหม', 'ใครแจ้งผู้ป่วย'],
  }

  it('seeds version 1 from the draft and the answers, in the team language', () => {
    const m = seedModel({ requirements, answers: { view: 'questions', version: 1, answers: [{ question: 'นับวันหยุดไหม', answer: 'ไม่นับ', teamDecides: false }] } })
    expect(m.stories[0]).toMatchObject({ id: 'US-1', want: { team: 'เลื่อนนัดเอง', en: null }, ac: [{ id: 'AC-1.1' }] })
    expect(m.stories[0]!.ac).toHaveLength(1)
    expect(m.outOfScope.map((o) => shown(o.title))).toEqual(['ระบบจ่ายเงิน'])
    expect(m.questions.map((q) => [q.id, shown(q.answer)])).toEqual([
      ['Q-1', 'ไม่นับ'],
      ['Q-2', ''],
    ])
    expect(m.seq).toMatchObject({ US: 1, Q: 2, OS: 1 })
  })

  it("writes today's requirements form from the model", () => {
    const m = seedModel({ requirements })
    expect(toRequirementsData(m)).toEqual({
      view: 'requirements',
      version: 1,
      stories: [{ id: 'US-1', role: 'ผู้ป่วย', want: 'เลื่อนนัดเอง', so: 'ไม่ต้องโทร', ac: [{ id: 'AC-1.1', text: 'ไม่เกิน 2 ครั้ง' }] }],
      outOfScope: ['ระบบจ่ายเงิน'],
      openQuestions: ['นับวันหยุดไหม', 'ใครแจ้งผู้ป่วย'],
    })
  })
})

describe("the requester's answers", () => {
  it('answers the questions of the same wording and adds the ones the model never had', () => {
    const m = seedModel({ requirements: { view: 'requirements', version: 1, stories: [], outOfScope: [], openQuestions: ['Count holidays?', 'Which phone?'] } })
    const ops = answerOps(m, {
      view: 'questions',
      version: 1,
      answers: [
        { question: 'Count holidays?', answer: 'No', teamDecides: false },
        { question: 'Which phone?', answer: '', teamDecides: true },
        { question: 'SMS or LINE?', answer: 'SMS', teamDecides: false },
        { question: 'Blank', answer: ' ', teamDecides: false },
      ],
    })
    expect(ops).toEqual([
      { op: 'update', id: 'Q-1', fields: { answer: 'No' } },
      { op: 'update', id: 'Q-2', fields: { answer: 'ผู้ขอให้ทีมตัดสิน (the requester leaves it to the team)' } },
      { op: 'add', kind: 'question', fields: { title: 'SMS or LINE?', answer: 'SMS' } },
    ])
    const after = applyOps(m, ops, 'person').model
    expect(answerOps(after, { view: 'questions', version: 1, answers: [{ question: 'Count holidays?', answer: 'No', teamDecides: false }] })).toEqual([])
    expect(answerOps(m, null)).toEqual([])
  })
})

describe('Mermaid and the SRS', () => {
  it('escapes labels so no text can close a label or add markup', () => {
    expect(mermaidLabel('a "quote"] <b>x</b> #1 | `y`')).toBe('a “quote”] &lt;b&gt;x&lt;/b&gt; #1    y ')
    expect(mermaidLabel('x'.repeat(100), 10)).toBe('xxxxxxxxx…')
  })

  // 1.95.1: Mermaid 12 (htmlLabels false) draws an entity code in a flowchart, ER or state label as literal text.
  it('writes no Mermaid entity code: curly quotes, and a full-width # or % where one would start a code or directive', () => {
    const l = mermaidLabel('say "hi" and "bye", #quot; #1 50% %%{init}%% a & b')
    expect(l).toBe('say “hi” and “bye”, ＃quot; #1 50% ％％{init}％％ a &amp; b')
    expect(l).not.toMatch(/#\w+;|"|%%/)
  })

  it('drops a copy of the id the title starts with, never a longer id', () => {
    expect(withoutId('FL-1', 'FL-1 Flow หลัก')).toBe('Flow หลัก')
    expect(withoutId('FL-1', 'fl-1: Flow')).toBe('Flow')
    expect(withoutId('FL-1', 'FL-10 Other')).toBe('FL-10 Other')
    expect(withoutId('FL-1', 'FL-1')).toBe('FL-1')
    expect(withoutId('US-2', 'Book a slot')).toBe('Book a slot')
  })

  it('writes each flow heading with its id once', () => {
    const m = applyOps(sample(), [{ op: 'update', id: 'FL-1', fields: { title: 'FL-1 Flow หลัก: จ่ายยา' } }], 'ai').model
    const md = srsMarkdown(m, { lang: 'th', title: 'x', versionN: 1, agreedAt: null })
    expect(md).toContain('### FL-1 Flow หลัก: จ่ายยา')
    expect(md).not.toContain('FL-1 FL-1')
  })

  it('draws a flow with lanes, decisions and labelled edges, coloured by change', () => {
    const m = sample()
    const text = flowMermaid(m, 'FL-1', new Map([['FL-1', 'added']]))
    expect(text.split('\n')[0]).toBe('flowchart TD')
    expect(text).toContain('n_S(["Start"])')
    expect(text).toContain('n_D{"Within BR-1?"}')
    expect(text).toContain('n_D -->|"yes"| n_P')
    expect(text).toContain('class n_S added')
    expect(flowMermaid(m, 'FL-9')).toBe('')
  })

  it("tells lanes by colour and the actor's name when a flow crosses lanes", () => {
    const m = applyOps(sample(), [
      { op: 'add', kind: 'actor', fields: { title: 'Clinic system', system: true }, as: '$sys' },
      { op: 'update', id: 'FL-1', fields: { nodes: [{ id: 'S', type: 'start', label: 'Start', lane: 'A-1' }, { id: 'K', type: 'step', label: 'Check "quota"', lane: '$sys' }, { id: 'E', type: 'end', label: 'Done', lane: 'A-1' }], edges: [{ from: 'S', to: 'K' }, { from: 'K', to: 'E' }] } },
    ], 'ai').model
    const text = flowMermaid(m, 'FL-1')
    expect(text).not.toContain('subgraph')
    expect(text).toContain('classDef lane0 fill:#E8F0FB,stroke:#1F5FBF')
    expect(text).toContain('n_S(["Patient: Start"]):::lane0')
    expect(text).toContain('n_K["Clinic system: Check “quota”"]:::lane1')
  })

  it('draws the use cases with their actors', () => {
    const text = useCaseMermaid(sample(), new Map([['UC-1', 'changed']]), 'นัดออนไลน์')
    expect(text).toContain('a_A_1["👤 Patient"]:::actor')
    expect(text).toContain('subgraph sys["นัดออนไลน์"]')
    expect(text).toContain('a_A_1 --- u_UC_1')
    expect(text).toContain('class u_UC_1 changed')
    expect(useCaseMermaid(emptyModel())).toBe('')
  })

  it('writes the SRS from the model with its diagrams, and lists the checks', () => {
    const m = applyOps(sample(), [{ op: 'add', kind: 'question', fields: { title: 'Which clinic?' } }], 'person').model
    const md = srsMarkdown(m, { lang: 'th', title: 'นัดออนไลน์', versionN: 3, agreedAt: '2026-12-16T10:00:00.000Z', intro: 'ระบบนี้ช่วยผู้ป่วย' })
    expect(md).toContain('# ข้อกำหนดความต้องการซอฟต์แวร์: นัดออนไลน์')
    expect(md).toContain('ข้อกำหนดฉบับ 3 · ยืนยันเมื่อ 2026-12-16')
    expect(md).toContain('ระบบนี้ช่วยผู้ป่วย')
    expect(md).toContain('### First release')
    expect(md).toContain('- AC-1.1 At most twice')
    expect(md).toContain('```mermaid\nflowchart TD')
    expect(md).toContain('- **Q-1** Which clinic?')
    expect(srsChecks(m, false)).toEqual([
      { key: 'agreed', ok: false, count: 0, total: 1 },
      { key: 'criteria', ok: true, count: 1, total: 1 },
      { key: 'drawn', ok: true, count: 1, total: 1 },
      { key: 'questions', ok: false, count: 1, total: 1 },
    ])
  })

  it('finds ids in prose that the model does not have', () => {
    expect(unknownIdsIn('As US-1 and AC-1.1 say, and US-7 adds', sample())).toEqual(['US-7'])
  })

  it('keeps model text from opening a fence or a diagram in the SRS (security review B1)', () => {
    const inject = 'x\n```mermaid\nflowchart TD\nA@{ img: "https://evil.example/p.png" }\n```'
    const m = applyOps(
      sample(),
      [
        { op: 'update', id: 'US-1', fields: { title: inject, ac: [{ id: 'AC-1.1', text: inject }] } },
        { op: 'add', kind: 'question', fields: { title: 'Which clinic?', answer: `~~~mermaid\n${inject}` } },
      ],
      'person',
    ).model
    const o = { lang: 'en', title: 'T ```mermaid', versionN: 2, agreedAt: null, intro: `Intro\n${inject}` } as const
    const md = srsMarkdown(m, o)
    // Only the diagrams made by code open a fence: one for the use cases and one per flow.
    expect(md.match(/^```mermaid$/gm)).toHaveLength(2)
    expect(md.match(/^\s*(```|~~~)/gm)).toHaveLength(4)
    expect(md).toContain('\\`\\`\\`mermaid')
    const parts = srsParts(m, o)
    expect(parts.filter((p) => p.kind === 'mermaid').map((p) => (p.kind === 'mermaid' ? p.code.split('\n')[0] : ''))).toEqual(['flowchart LR', 'flowchart TD'])
    expect(parts.filter((p) => p.kind === 'mermaid').every((p) => p.kind === 'mermaid' && !p.code.includes('evil.example'))).toBe(true)
    // The Markdown joined from the parts is the download.
    expect(parts.map((p) => (p.kind === 'md' ? p.text : `\`\`\`mermaid\n${p.code}\n\`\`\``)).join('\n').trimEnd() + '\n').toBe(md)
  })

  it('masks secrets and identifiers in the texts people and the AI write (security review L5)', () => {
    // Built at run time so the repo's secret scan does not take the fake token for a real one.
    const token = ['glpat', 'abcdefghijklmnopqrst'].join('-')
    const r = applyOps(emptyModel(), [{ op: 'add', kind: 'goal', fields: { title: `Use token ${token} for HN 1234567` } }], 'person')
    expect(shown(r.model.goals[0]!.title)).not.toContain(token)
    expect(shown(r.model.goals[0]!.title)).not.toContain('1234567')
    // A masked answer already in the model is not taken as new each time.
    const answers = { view: 'questions' as const, version: 1 as const, answers: [{ question: 'Card for HN 1234567?', answer: 'Yes, HN 1234567', teamDecides: false }] }
    const seeded = seedModel({ answers })
    expect(shown(seeded.questions[0]!.title)).not.toContain('1234567')
    expect(answerOps(seeded, answers)).toEqual([])
  })

  it('keeps ordinary requirement wording while masking what looks like a secret (security re-review L-4)', () => {
    const keep = ['Password: at least 12 characters, one digit', 'Token: expires after 15 minutes', 'API key: shown once, then hidden', 'Session key: none']
    for (const k of keep) expect(redactSecretsInProse(k)).toBe(k)
    // The full filter (logs, run steps) still masks these.
    expect(redactSecrets('Password: at least 12 characters')).toContain('[redacted]')
    const token = ['glpat', 'abcdefghijklmnopqrst'].join('-')
    for (const secret of ['PASSWORD=s3cr3tValue', `api_key: ${['9f8e7d', '6c5b4a'].join('')}`, `token ${token}`, 'DB_PASS=correcthorsebatterystaple']) {
      expect(redactSecretsInProse(secret)).toContain('[redacted]')
    }
    expect(redactSecretsInProse('HN 1234567 and 1-2345-67890-12-3')).toBe('HN [redacted] and [id redacted]')
    const m = applyOps(emptyModel(), [{ op: 'add', kind: 'rule', fields: { title: 'Password: at least 12 characters' } }], 'person').model
    expect(shown(m.rules[0]!.title)).toBe('Password: at least 12 characters')
  })
})

describe('diagram positions (1.97.0)', () => {
  it('keeps a box position a person sets, rounded and in bounds, and an AI update without positions keeps it', () => {
    const m = sample()
    const flow = m.flows[0]!
    const nodes = flow.nodes.map((n, i) => ({ id: n.id, type: n.type, label: shown(n.label), lane: n.lane, pos: { x: i * 100.4, y: 99999 } }))
    const placed = applyOps(m, [{ op: 'update', id: flow.id, fields: { nodes } }], 'person').model
    expect(placed.flows[0]!.nodes[1]!.pos).toEqual({ x: 100, y: 20000 })
    // The AI rewrites the nodes (a new label, one new node) without positions: the kept ones stay, the new one has none.
    const aiNodes = [...flow.nodes.map((n) => ({ id: n.id, type: n.type, label: n.id === 'P' ? 'Pick another slot' : shown(n.label), lane: n.lane })), { id: 'X', type: 'step' as const, label: 'New', lane: null }]
    const after = applyOps(placed, [{ op: 'update', id: flow.id, fields: { nodes: aiNodes, edges: [...flow.edges.map((e) => ({ from: e.from, to: e.to, label: e.label ? shown(e.label) : null })), { from: 'P', to: 'X' }] } }], 'ai').model
    expect(after.flows[0]!.nodes.find((n) => n.id === 'P')!.pos).toEqual({ x: 201, y: 20000 })
    expect(after.flows[0]!.nodes.find((n) => n.id === 'X')!.pos).toBeNull()
  })

  it('places use cases, actors, entities and states; an update of other fields keeps the place', () => {
    const m = sample()
    const r = applyOps(
      m,
      [
        { op: 'update', id: 'UC-1', fields: { pos: { x: 10, y: 20 } } },
        { op: 'update', id: 'A-1', fields: { pos: { x: -5, y: 7 } } },
        { op: 'add', kind: 'entity', fields: { title: 'Appointment', pos: { x: 300, y: 40 } }, as: '$e' },
        { op: 'add', kind: 'stateMachine', fields: { title: 'Appointment', states: [{ id: 'booked', label: 'Booked', pos: { x: 0, y: 0 } }, { id: 'done', label: 'Done' }], initial: 'booked' } },
      ],
      'person',
    )
    expect(r.problems).toEqual([])
    const again = applyOps(r.model, [{ op: 'update', id: 'UC-1', fields: { title: 'Reschedule an appointment' } }, { op: 'update', id: 'E-1', fields: { detail: 'x' } }], 'ai').model
    expect(again.useCases[0]!.pos).toEqual({ x: 10, y: 20 })
    expect(again.actors[0]!.pos).toEqual({ x: -5, y: 7 })
    expect(again.entities[0]!.pos).toEqual({ x: 300, y: 40 })
    expect(again.stateMachines[0]!.states.map((s) => s.pos)).toEqual([{ x: 0, y: 0 }, null])
    // A move shows as a change of the element's position in the version's diff (History).
    expect(diffModels(m, r.model).find((d) => d.id === 'UC-1')).toMatchObject({ change: 'changed', fields: ['pos'] })
  })

  it('refuses a position that is not a number, and reads a model from before positions', () => {
    const r = applyOps(sample(), [{ op: 'update', id: 'UC-1', fields: { pos: { x: 'a', y: 1 } } }], 'person')
    expect(r.problems[0]).toMatch(/pos/)
    const old = JSON.parse(JSON.stringify(sample())) as Record<string, unknown[]>
    for (const n of (old.flows![0] as { nodes: Record<string, unknown>[] }).nodes) delete n.pos
    delete (old.useCases![0] as Record<string, unknown>).pos
    const parsed = applyOps(old as unknown as WorkspaceModel, [], 'person').model
    expect(parsed.flows[0]!.nodes[0]!.pos).toBeNull()
    expect(parsed.useCases[0]!.pos).toBeNull()
  })
})

describe('diagram positions after the security review of PR #187', () => {
  it('a move is a layout-only change: in the history, but not marked, counted as content, or a clash (L1)', () => {
    const m = sample()
    const flow = m.flows[0]!
    const nodes = flow.nodes.map((n, i) => ({ id: n.id, type: n.type, label: shown(n.label), lane: n.lane, pos: { x: i * 10, y: 5 } }))
    const moved = applyOps(m, [{ op: 'update', id: 'UC-1', fields: { pos: { x: 1, y: 2 } } }, { op: 'update', id: flow.id, fields: { nodes } }], 'person').model
    const diff = diffModels(m, moved)
    expect(diff.find((d) => d.id === 'UC-1')).toMatchObject({ change: 'changed', fields: ['pos'], layout: true })
    expect(diff.find((d) => d.id === flow.id)).toMatchObject({ change: 'changed', fields: ['pos'], layout: true })
    expect(changeMap(diff).size).toBe(0)
    expect(contentChangedIds(diff).size).toBe(0)
    // A move together with a change of content is a content change (no layout flag), listing only the content fields.
    const both = applyOps(moved, [{ op: 'update', id: 'UC-1', fields: { title: 'Move a visit', pos: { x: 9, y: 9 } } }], 'person').model
    const d2 = diffModels(moved, both).find((d) => d.id === 'UC-1')!
    expect(d2.layout).toBeUndefined()
    expect(d2.fields).toEqual(['title'])
    expect(contentChangedIds(diffModels(moved, both))).toEqual(new Set(['UC-1']))
    expect(changeMap(diffModels(moved, both)).get('UC-1')).toBe('changed')
  })

  it('the AI cannot write a position: on elements, flow nodes or states, added or updated (L2)', () => {
    const m = sample()
    const flow = m.flows[0]!
    const placed = applyOps(m, [{ op: 'update', id: 'UC-1', fields: { pos: { x: 10, y: 20 } } }], 'person').model
    const r = applyOps(
      placed,
      [
        { op: 'update', id: 'UC-1', fields: { pos: { x: 999, y: 999 } } },
        { op: 'update', id: 'A-1', fields: { title: 'Patient', pos: { x: 5, y: 5 } } },
        { op: 'update', id: flow.id, fields: { nodes: flow.nodes.map((n) => ({ id: n.id, type: n.type, label: shown(n.label), lane: n.lane, pos: { x: 7, y: 7 } })) } },
        { op: 'add', kind: 'entity', fields: { title: 'Slot', pos: { x: 300, y: 40 } }, as: '$e' },
        { op: 'add', kind: 'stateMachine', fields: { title: 'Slot', states: [{ id: 'open', label: 'Open', pos: { x: 1, y: 1 } }], initial: 'open' } },
      ],
      'ai',
    )
    expect(r.model.useCases[0]!.pos).toEqual({ x: 10, y: 20 })
    expect(r.model.actors[0]!.pos).toBeNull()
    expect(shown(r.model.actors[0]!.title)).toBe('Patient')
    expect(r.model.flows[0]!.nodes.every((n) => n.pos === null)).toBe(true)
    expect(r.model.entities.at(-1)!.pos).toBeNull()
    expect(r.model.stateMachines.at(-1)!.states[0]!.pos).toBeNull()
  })

  it("a person's whole-flow rewrite keeps the English of a label with no translation yet (L4)", () => {
    // The AI wrote the flow (English only, before translation): the canvas shows and sends back the English.
    const ai = applyOps(emptyModel(), [{ op: 'add', kind: 'flow', fields: { title: 'Book', nodes: [{ id: 'S', type: 'start', label: 'Start' }, { id: 'P', type: 'step', label: 'Pick a slot' }], edges: [{ from: 'S', to: 'P' }] } }], 'ai')
    expect(ai.problems).toEqual([])
    const flow = ai.model.flows[0]!
    expect(flow.nodes[1]!.label).toMatchObject({ en: 'Pick a slot' })
    const nodes = flow.nodes.map((n, i) => ({ id: n.id, type: n.type, label: shown(n.label), lane: n.lane, pos: { x: i * 100, y: 0 } }))
    const after = applyOps(ai.model, [{ op: 'update', id: flow.id, fields: { nodes } }], 'person').model
    expect(after.flows[0]!.nodes[1]!.label).toEqual(flow.nodes[1]!.label)
    expect(contentChangedIds(diffModels(ai.model, after)).size).toBe(0)
  })
})
