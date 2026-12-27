import type { AgentArtifact, AgentTask } from '@yoda/shared'
import { AgentPresetKey, AgentTaskState, ArtifactFormat, ClaimRefusal, EventType, RequestEventKind, RunnerCapability, MEETING_AGENT_PRESETS, FILE_INPUT_AGENT_PRESETS, STAFF_AGENT_PRESETS } from '@yoda/shared'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { agentErrorText, agentReasonText, agentTasksFor, artifactPreview, canDecideAgentTask, canGrantAgentWrite, errorReason, fileSize, isLiveAgentTask, listedArtifacts, partialCodeKey } from '../app/utils/agentTasks'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'

const LOCALES = { en, th } as Record<string, Record<string, unknown>>
const lookup = (o: unknown, key: string): unknown => key.split('.').reduce<unknown>((x, k) => (x && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined), o)
const t = (key: string) => `T:${key}`
const known = new Set(['agentTasks.reason.no_ai', 'agentTasks.reason.timeout'])
const te = (key: string) => known.has(key)

describe('agent task helpers', () => {
  it('reads the reason code of an API error and puts it in words when known', () => {
    expect(errorReason({ data: { error: 'invalid_state', reason: 'no_ai' } })).toBe('no_ai')
    expect(errorReason({ data: { error: 'invalid_state' } })).toBeNull()
    expect(agentErrorText({ statusCode: 409, data: { error: 'invalid_state', reason: 'no_ai' } }, t, te)).toBe('T:agentTasks.reason.no_ai')
    expect(agentErrorText({ statusCode: 409, data: { error: 'invalid_state', reason: 'other' } }, t, te)).toBe('T:errors.invalidState')
  })
  it('shows stored reasons in words, runner errors as they are', () => {
    expect(agentReasonText('timeout', t, te)).toBe('T:agentTasks.reason.timeout')
    expect(agentReasonText('git clone failed', t, te)).toBe('git clone failed')
    expect(agentReasonText(null, t, te)).toBe('')
    // A code nobody wrote a text for never shows on its own.
    expect(agentReasonText('some_new_code', t, (k) => te(k) && !k.endsWith('some_new_code'))).toBe('T:agentTasks.unknownReason')
  })
  it('every code core stores as the reason a runner task ended has a text in both languages (1.128.2)', () => {
    const src = join(__dirname, '../../core/src')
    const read = (f: string) => readFileSync(join(src, f), 'utf8')
    const codes = new Set(['timeout', 'runner_failed', 'failed', 'not_confirmed', 'not_approved', 'no_runner', 'no_ai', 'budget_exceeded', 'ai_unavailable', 'ai_failed', 'task_unavailable', 'push_refused', 'lease_expired', 'code_gone', 'code_no_access', 'code_too_big', 'code_unreadable'])
    for (const f of ['coordinator/review.ts', 'ai/steps.ts', 'work/ai-draft.ts', 'work/design-review.ts', 'routes/steps.ts', 'infra/changes.ts', 'agent-tasks/write.ts', 'agent-tasks/mockups.ts', 'agent-tasks/service.ts', 'agent-tasks/runs.ts']) {
      for (const m of read(f).matchAll(/cancelAgentTaskBySystem\([^()]*(?:\.[a-zA-Z]+)*, '(\w+)'\)|update\(agentTasks\)\s*\.set\(\{ state: '\w+', reason: '(\w+)'/g)) codes.add((m[1] ?? m[2])!)
    }
    // The scan finds what it should (a changed call shape would silently check nothing).
    for (const c of ['coordinator_review_moot', 'ai_draft_discarded', 'ai_draft_not_needed', 'step_stopped', 'design_review_ended', 'write_declined']) expect(codes, c).toContain(c)
    for (const [name, l] of Object.entries(LOCALES)) for (const c of codes) expect(typeof lookup(l, `agentTasks.reason.${c}`), `${name}: ${c}`).toBe('string')
  })
  it('lets the starter, a PM or an admin decide', () => {
    const task = { createdById: 'a' }
    expect(canDecideAgentTask(task, { id: 'a' }, false)).toBe(true)
    expect(canDecideAgentTask(task, { id: 'b' }, true)).toBe(true)
    expect(canDecideAgentTask(task, { id: 'b', isAdmin: true }, false)).toBe(true)
    expect(canDecideAgentTask(task, { id: 'b' }, false)).toBe(false)
    expect(canDecideAgentTask(task, null, true)).toBe(false)
  })
  it('lets a DEV or PM of the project (or an admin) grant repo write', () => {
    const project = { members: [{ personId: 'd', roles: ['DEV'] }, { personId: 'p', roles: ['PM', 'BA'] }, { personId: 'q', roles: ['QC'] }] }
    expect(canGrantAgentWrite(project, { id: 'd' })).toBe(true)
    expect(canGrantAgentWrite(project, { id: 'p' })).toBe(true)
    expect(canGrantAgentWrite(project, { id: 'q' })).toBe(false)
    expect(canGrantAgentWrite(project, { id: 'x', isAdmin: true })).toBe(true)
    expect(canGrantAgentWrite(project, { id: 'x' })).toBe(false)
    expect(canGrantAgentWrite(null, { id: 'd' })).toBe(false)
    expect(canGrantAgentWrite(project, null)).toBe(false)
  })
  it('knows live tasks and filters by task', () => {
    expect(isLiveAgentTask({ state: 'queued' })).toBe(true)
    expect(isLiveAgentTask({ state: 'running' })).toBe(true)
    expect(isLiveAgentTask({ state: 'submitted' })).toBe(false)
    const tasks = [{ id: '1', taskId: 'x' }, { id: '2', taskId: null }] as AgentTask[]
    expect(agentTasksFor(tasks).map(x => x.id)).toEqual(['1', '2'])
    expect(agentTasksFor(tasks, 'x').map(x => x.id)).toEqual(['1'])
  })
  it('lists original files only, each with its PDF preview, and sizes them', () => {
    const f = (id: string, format: string, previewId: string | null = null) => ({ id, format, previewId }) as AgentArtifact
    const all = [f('deck', 'pptx', 'pdf'), f('pdf', 'pdf'), f('notes', 'md')]
    expect(listedArtifacts(all).map(a => a.id)).toEqual(['deck', 'notes'])
    expect(artifactPreview(all, all[0]!)?.id).toBe('pdf')
    expect(artifactPreview(all, all[2]!)).toBeNull()
    expect(fileSize(200)).toBe('1 KB')
    expect(fileSize(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})

describe('agent task wording', () => {
  it('has a chip label for every state and an event label for every agent_task event, in th and en', () => {
    for (const [name, l] of Object.entries(LOCALES)) {
      for (const s of AgentTaskState.options) expect(typeof lookup(l, `chip.agentTask.${s}`), `${name}: ${s}`).toBe('string')
      for (const e of ['created', 'cancelled', 'submitted', 'accepted', 'discarded', 'failed', 'expired']) {
        expect(typeof lookup(l, `events.agent_task.${e}`), `${name}: ${e}`).toBe('string')
      }
      expect(typeof lookup(l, 'runners.capability.agent'), name).toBe('string')
      for (const c of ['high', 'medium', 'low']) expect(typeof lookup(l, `agentTasks.confidence.${c}`)).toBe('string')
      expect(typeof lookup(l, 'events.agent_task.artifact'), name).toBe('string')
      for (const f of ArtifactFormat.options) expect(typeof lookup(l, `agentTasks.format.${f}`), `${name}: ${f}`).toBe('string')
      for (const k of [...MEETING_AGENT_PRESETS, ...FILE_INPUT_AGENT_PRESETS, 'deck', 'report', 'analysis']) {
        expect(typeof lookup(l, `agentTasks.presets.${k}`), `${name}: ${k}`).toBe('string')
      }
      for (const k of RequestEventKind.options) expect(typeof lookup(l, `requests.event.${k}`), `${name}: ${k}`).toBe('string')
      for (const k of ['requests.shared', 'requests.sharedAt', 'events.agent_task.shared', 'events.agent_task.share_withdrawn', 'agentTasks.share.open']) {
        expect(typeof lookup(l, k), `${name}: ${k}`).toBe('string')
      }
      // Phase 5: write access and the new presets.
      for (const k of STAFF_AGENT_PRESETS) expect(typeof lookup(l, `agentTasks.presets.${k}`), `${name}: ${k}`).toBe('string')
      for (const c of RunnerCapability.options) expect(typeof lookup(l, `runners.capability.${c}`), `${name}: ${c}`).toBe('string')
      for (const e of EventType.options.filter((x) => x.startsWith('agent_task.') || x.startsWith('project.'))) {
        expect(typeof lookup(l, `events.${e}`), `${name}: ${e}`).toBe('string')
      }
      for (const r of ['read_only_task', 'repo_write_not_allowed', 'write_repo_required', 'write_not_offered', 'write_needs_person', 'not_awaiting_approval', 'push_refused', 'not_approved', 'write_declined', 'approval_needs_work_item']) {
        expect(typeof lookup(l, `agentTasks.reason.${r}`), `${name}: ${r}`).toBe('string')
      }
      expect(ClaimRefusal.options).toContain('repo_write_not_allowed')
      for (const k of ['agentTasks.dialog.needsApproval', 'agentTasks.dialog.writeRepo', 'agentTasks.card.approveWrite', 'agentTasks.card.mergeRequest', 'projects.agentWrite.label', 'projects.agentWrite.help', 'projects.agentWrite.protect']) {
        expect(typeof lookup(l, k), `${name}: ${k}`).toBe('string')
      }
      for (const k of ['todo.kind.recordDecision', 'todo.verb.record', 'discussions.proposal.decision']) expect(typeof lookup(l, k), `${name}: ${k}`).toBe('string')
    }
  })
  it('has the same agentTasks keys in th and en', () => {
    const keys = (o: unknown, p = ''): string[] =>
      o && typeof o === 'object' ? Object.entries(o).flatMap(([k, v]) => keys(v, p ? `${p}.${k}` : k)) : [p]
    expect(keys(th.agentTasks).sort()).toEqual(keys(en.agentTasks).sort())
    expect(AgentPresetKey.options).toContain('custom')
  })
})

describe('partialCodeKey', () => {
  it("words a runner's partial code, and a pre-1.62 runner's English sentence; an agent's own reason is shown as it is", () => {
    expect(partialCodeKey('no_screen')).toBe('agentTasks.card.partialCode.no_screen')
    expect(partialCodeKey('No file was changed, so no merge request was opened.')).toBe('agentTasks.card.partialCode.no_change')
    expect(partialCodeKey('ถึงเวลาที่กำหนด')).toBeNull()
    expect(partialCodeKey(null)).toBeNull()
  })
})

describe('what stops a run (1.117.38)', () => {
  const read = (f: string) => readFileSync(join(__dirname, '../app/components/agent', f), 'utf8')

  it('no form or card offers a time limit for a task, and the dialog says the rule and the runner it needs', () => {
    for (const f of ['TaskDialog.vue', 'PresetEditor.vue', 'TaskCard.vue']) expect(read(f), f).not.toMatch(/timeoutMinutes|TIMEOUT_MINUTES/)
    expect(read('TaskDialog.vue')).toContain("t('agentTasks.dialog.timeRule'")
    for (const l of [en, th]) for (const p of ['{idle}', '{hours}', '{version}']) expect(l.agentTasks.dialog.timeRule).toContain(p)
  })

  it('the amount is named a guide, never a cap, in both languages', () => {
    expect(read('PresetEditor.vue')).toContain("t('agentPresets.maxCostHint')")
    expect([en.agentPresets.maxCost, en.agentTasks.card.limits].join()).not.toMatch(/cap|up to/i)
    expect([th.agentPresets.maxCost, th.agentTasks.card.limits].join()).not.toContain('สูงสุด')
  })
})
