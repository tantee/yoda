import type { RunSessionEvent } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import SessionSteps from '../app/components/runner/SessionSteps.vue'
import { lastSeq, mergeSteps, sessionRows, toolIcon, toolName } from '../app/utils/runSession'
import { render } from './support/render'

let n = 0
const step = (kind: RunSessionEvent['kind'], text: string, over: Partial<RunSessionEvent> = {}): RunSessionEvent => ({
  seq: ++n,
  at: `2026-12-02T07:00:${String(n).padStart(2, '0')}Z`,
  kind,
  text,
  tool: null,
  ok: null,
  ...over,
})

describe('mergeSteps', () => {
  it('orders by seq and drops duplicates of an overlapping live batch', () => {
    const a = [step('text', 'a'), step('text', 'b')]
    const b = [a[1]!, step('text', 'c')]
    const merged = mergeSteps(a, b)
    expect(merged.map((s) => s.text)).toEqual(['a', 'b', 'c'])
    expect(lastSeq(merged)).toBe(b[1]!.seq)
    expect(lastSeq([])).toBe(0)
  })
})

describe('sessionRows', () => {
  it('joins each result to its call, also for parallel calls, and places progress notes by time', () => {
    n = 0
    const steps = [
      step('text', 'Looking'),
      step('tool_call', 'src/a.ts', { tool: 'Read' }),
      step('tool_call', 'npm test', { tool: 'Bash' }),
      step('tool_result', 'exit 1', { tool: 'Bash', ok: false }),
      step('tool_result', '12 lines read', { tool: 'Read', ok: true }),
      step('tool_call', 'git status', { tool: 'Bash' }),
      step('result', 'Done', { ok: true }),
    ]
    const rows = sessionRows(steps, [{ at: '2026-12-02T07:00:03.500Z', note: 'halfway' }])
    expect(rows.map((r) => r.type)).toEqual(['text', 'tool', 'tool', 'progress', 'tool', 'result'])
    const [, read, bash, , open] = rows
    expect(read).toMatchObject({ tool: 'Read', ok: true, output: '12 lines read', done: true })
    expect(bash).toMatchObject({ tool: 'Bash', ok: false, output: 'exit 1', done: true })
    expect(open).toMatchObject({ tool: 'Bash', done: false, ok: null })
  })

  it('shows a result without a call on its own, and only progress for an older runner', () => {
    expect(sessionRows([step('tool_result', 'x', { tool: 'shell', ok: true })])[0]).toMatchObject({ type: 'tool', tool: 'shell', args: '', done: true })
    expect(sessionRows([], [{ at: '2026-12-02T07:00:00Z', note: 'started' }])).toEqual([{ type: 'progress', key: 'p0', at: '2026-12-02T07:00:00Z', text: 'started' }])
  })
})

describe('tool names and icons', () => {
  it('names Yoda and MCP tools plainly', () => {
    expect(toolName('mcp__yoda__post_progress')).toBe('yoda · post_progress')
    expect(toolName('mcp__github__get_issue')).toBe('github · get_issue')
    expect(toolIcon('Bash')).toBe('mdi-console')
    expect(toolIcon('Edit')).toBe('mdi-file-edit-outline')
  })
})

describe('RunnerSessionSteps', () => {
  it('renders steps with collapsed tool calls, failed tools marked, the result and a full-session note', async () => {
    n = 0
    const rows = sessionRows([
      step('text', 'Reading the form'),
      step('tool_call', 'npm test', { tool: 'Bash' }),
      step('tool_result', 'FAIL', { tool: 'Bash', ok: false }),
      step('tool_call', 'src/b.ts', { tool: 'Read' }),
      step('error', 'rate limited'),
      step('result', 'Fixed it', { ok: true }),
      step('note', 'session_full:2000'),
    ])
    const html = await render(SessionSteps, { rows, live: true })
    expect(html).toContain('Reading the form')
    expect(html).toContain('data-testid="session-tool"')
    expect(html).toContain('npm test')
    // Collapsed: the output is not shown until opened.
    expect(html).not.toContain('session-tool-output')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('session-tool-failed')
    // The open Read call is still running.
    expect(html).toContain('v-progress-circular')
    expect(html).toContain('runners.session.error')
    expect(html).toContain('rate limited')
    expect(html).toContain('runners.session.result')
    expect(html).toContain('Fixed it')
    expect(html).toContain('runners.session.full')
    expect(html).not.toContain('session_full:2000')
  })
})
