import type { RunProgressNote, RunSessionEvent } from '@yoda/shared'

/** Steps by `seq`, without duplicates (a live batch may overlap a page read just before). */
export function mergeSteps(have: RunSessionEvent[], incoming: RunSessionEvent[]): RunSessionEvent[] {
  if (!incoming.length) return have
  const bySeq = new Map(have.map((e) => [e.seq, e]))
  for (const e of incoming) bySeq.set(e.seq, e)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

/** The last step's `seq` (the `after` cursor), 0 when there is none. */
export const lastSeq = (steps: RunSessionEvent[]) => steps.at(-1)?.seq ?? 0

export type SessionRow =
  | { type: 'text'; key: string; at: string; text: string }
  /** A tool call and, once it came, its result (`ok` null while it runs). */
  | { type: 'tool'; key: string; at: string; tool: string; args: string; ok: boolean | null; output: string | null; done: boolean }
  | { type: 'error'; key: string; at: string; text: string }
  | { type: 'result'; key: string; at: string; text: string; ok: boolean }
  | { type: 'note'; key: string; at: string; text: string }
  | { type: 'progress'; key: string; at: string; text: string }

/**
 * The rows of the session view: each tool result joins its call (the oldest open call of the same tool, else the
 * oldest open call: calls may run in parallel), a result without a call stands alone, and the run's progress
 * notes are placed by time.
 */
export function sessionRows(steps: RunSessionEvent[], progress: RunProgressNote[] = []): SessionRow[] {
  const rows: SessionRow[] = []
  const open: Extract<SessionRow, { type: 'tool' }>[] = []
  for (const s of steps) {
    const key = `s${s.seq}`
    switch (s.kind) {
      case 'text':
        rows.push({ type: 'text', key, at: s.at, text: s.text })
        break
      case 'tool_call': {
        const row = { type: 'tool' as const, key, at: s.at, tool: s.tool ?? '?', args: s.text, ok: null, output: null, done: false }
        rows.push(row)
        open.push(row)
        break
      }
      case 'tool_result': {
        const i = open.findIndex((r) => r.tool === s.tool)
        const call = open.splice(i >= 0 ? i : 0, 1)[0]
        if (call) {
          call.ok = s.ok ?? true
          call.output = s.text || null
          call.done = true
        } else {
          rows.push({ type: 'tool', key, at: s.at, tool: s.tool ?? '?', args: '', ok: s.ok ?? true, output: s.text || null, done: true })
        }
        break
      }
      case 'error':
        rows.push({ type: 'error', key, at: s.at, text: s.text })
        break
      case 'result':
        rows.push({ type: 'result', key, at: s.at, text: s.text, ok: s.ok !== false })
        break
      case 'note':
        rows.push({ type: 'note', key, at: s.at, text: s.text })
        break
    }
  }
  if (!progress.length) return rows
  const notes: SessionRow[] = progress.map((p, i) => ({ type: 'progress', key: `p${i}`, at: p.at, text: p.note }))
  // Stable merge by time: steps keep their order, a note goes before the first step that came after it.
  const out: SessionRow[] = []
  let j = 0
  for (const r of rows) {
    while (j < notes.length && Date.parse(notes[j]!.at) <= Date.parse(r.at)) out.push(notes[j++]!)
    out.push(r)
  }
  return [...out, ...notes.slice(j)]
}

/** The icon of a tool by its name (Claude Code's tools, codex's shell, MCP tools). */
export function toolIcon(tool: string): string {
  const t = tool.toLowerCase()
  if (t === 'bash' || t === 'shell') return 'mdi-console'
  if (t === 'read' || t === 'notebookread') return 'mdi-file-eye-outline'
  if (t === 'write' || t === 'edit' || t === 'multiedit' || t === 'notebookedit' || t === 'file_change') return 'mdi-file-edit-outline'
  if (t === 'grep' || t === 'glob' || t === 'ls') return 'mdi-file-search-outline'
  if (t.includes('web') || t.includes('fetch')) return 'mdi-web'
  if (t.startsWith('mcp__yoda__') || t.startsWith('yoda.')) return 'mdi-lightning-bolt-outline'
  if (t.startsWith('mcp')) return 'mdi-puzzle-outline'
  if (t === 'task' || t === 'agent') return 'mdi-account-multiple-outline'
  return 'mdi-tools'
}

/** A tool's name for people: Yoda's own MCP tools without their prefix. */
export const toolName = (tool: string) => tool.replace(/^mcp__yoda__/, 'yoda · ').replace(/^mcp__([^_]+)__/, '$1 · ')
