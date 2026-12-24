import { describe, expect, it } from 'vitest'
import AiDraft from '../app/components/AiDraft.vue'
import EmptyState from '../app/components/EmptyState.vue'
import ErrorState from '../app/components/ErrorState.vue'
import PanelBoundary from '../app/components/PanelBoundary.vue'
import PageHeader from '../app/components/PageHeader.vue'
import PriorityMark from '../app/components/PriorityMark.vue'
import StatusChip from '../app/components/StatusChip.vue'
import StepTrack from '../app/components/StepTrack.vue'
import { readFileSync } from 'node:fs'
import RunChip from '../app/components/runner/RunChip.vue'
import { errorKind, errorRequestId } from '../app/utils/stateView'
import { defineComponent, h } from 'vue'
import { resetStates, useState } from './support/imports'
import { stepProgress } from '../app/utils/steps'
import { render } from './support/render'

const count = (html: string, needle: string) => html.split(needle).length - 1
const steps = (statuses: ('done' | 'current' | 'pending')[]) =>
  statuses.map((status, i) => ({ key: `s${i}`, name: { th: `ขั้น ${i + 1}`, en: `Step ${i + 1}` }, status }))

describe('StatusChip', () => {
  it('renders the mapped label with its tone and the value as data', async () => {
    const html = await render(StatusChip, { kind: 'task', value: 'submitted' })
    expect(html).toContain('chip.task.submitted')
    expect(html).toContain('status-chip--warning')
    expect(html).toContain('data-value="submitted"')
    expect(html).toContain('status-chip__dot')
  })
  it('uses an icon or a spinner where the mapping says so', async () => {
    expect(await render(StatusChip, { kind: 'request', value: 'waiting_for_you' })).toContain('mdi-hand-wave-outline')
    expect(await render(StatusChip, { kind: 'run', value: 'running' })).toContain('v-progress-circular')
  })
  it('renders the plain requester label in requester views', async () => {
    const html = await render(StatusChip, { kind: 'task', value: 'open', audience: 'requester' })
    expect(html).toContain('chip.requesterTask.open')
    expect(html).not.toContain('chip.task.open')
  })
  it('takes a label override and keeps the full text as a title for ellipsis', async () => {
    const long = 'ซิงก์ไม่สำเร็จ: ไม่พบโปรเจกต์ที่ระบุใน GitLab กรุณาตรวจสอบสิทธิ์'
    const html = await render(StatusChip, { kind: 'sync', value: 'failed', label: long })
    expect(html).toContain(long)
    expect(html).toContain(`title="${long}"`)
    expect(html).not.toContain('chip.sync.failed')
  })
})

describe('PriorityMark', () => {
  it('shows the glyph and word', async () => {
    const html = await render(PriorityMark, { priority: 'urgent' })
    expect(html).toContain('mdi-chevron-double-up')
    expect(html).toContain('priority.urgent')
    expect(html).toContain('text-error')
  })
})

describe('stepProgress', () => {
  it('counts the current step 1-based', () => {
    expect(stepProgress(steps(['done', 'done', 'done', 'current', 'pending', 'pending']))).toEqual({ n: 4, total: 6, index: 3 })
  })
  it('treats all done as finished and none started as step 1', () => {
    expect(stepProgress(steps(['done', 'done']))).toEqual({ n: 2, total: 2, index: -1 })
    expect(stepProgress(steps(['pending', 'pending']))).toEqual({ n: 0, total: 2, index: -1 })
    expect(stepProgress([])).toEqual({ n: 0, total: 0, index: -1 })
  })
})

describe('StepTrack', () => {
  it('renders one segment per step, styled by status, with a text label', async () => {
    const html = await render(StepTrack, { steps: steps(['done', 'done', 'done', 'current', 'pending', 'pending']) })
    expect(count(html, 'step-track__seg ')).toBe(6)
    expect(count(html, 'step-track__seg--done')).toBe(3)
    expect(count(html, 'step-track__seg--current')).toBe(1)
    expect(count(html, 'step-track__seg--pending')).toBe(2)
    expect(html).toContain('aria-current="step"')
    expect(html).toContain('stepTrack.short(n=4,total=6,name=ขั้น 4)')
  })
  it('renders fewer segments for shorter templates', async () => {
    const html = await render(StepTrack, { steps: steps(['current', 'pending', 'pending']) })
    expect(count(html, 'step-track__seg ')).toBe(3)
  })
  it('uses the plain-language label when asked, with the requester glossary for known steps', async () => {
    const html = await render(StepTrack, { steps: steps(['done', 'current', 'pending']), plain: true })
    expect(html).toMatch(/<b[^>]*>ขั้น 2<\/b>\s*stepTrack\.plain\(n=2,total=3\)/)
    const known = steps(['done', 'done', 'done', 'current', 'pending', 'pending']).map((s, i) => ({ ...s, key: ['intake', 'ba', 'sa', 'dev', 'qc', 'close'][i]! }))
    const plain = await render(StepTrack, { steps: known, plain: true })
    expect(plain).toMatch(/<b[^>]*>requests\.step\.dev<\/b>\s*stepTrack\.plain\(n=4,total=6\)/)
    expect(plain).toContain('aria-label="requests.step.dev stepTrack.plain(n=4,total=6)"')
  })
})

describe('EmptyState', () => {
  it('shows the title, text, optional secondary line and actions', async () => {
    const html = await render(EmptyState, { title: 'ไม่มีงานรอคุณ', text: 'งานใหม่จะมาที่นี่', secondary: 'Quiet, the inbox is.' }, { default: '<button>go</button>' })
    expect(html).toContain('ไม่มีงานรอคุณ')
    expect(html).toContain('งานใหม่จะมาที่นี่')
    expect(html).toContain('Quiet, the inbox is.')
    expect(html).toContain('<button>go</button>')
  })
  it('omits the secondary line when not given', async () => {
    expect(await render(EmptyState, { title: 'x' })).not.toContain('empty-state__secondary')
  })
})

describe('errorKind / ErrorState', () => {
  it('tells network failures from server errors', () => {
    expect(errorKind({ statusCode: 500 })).toEqual({ kind: 'server', status: 500 })
    expect(errorKind(new TypeError('Failed to fetch'))).toEqual({ kind: 'network', status: null })
    expect(errorKind({ statusCode: 404 })).toEqual({ kind: 'other', status: 404 })
  })
  it('renders the server message and a retry button', async () => {
    const html = await render(ErrorState, { error: { statusCode: 502 } })
    expect(html).toContain('stateView.errorTitle')
    expect(html).toContain('stateView.errorServer(status=502)')
    expect(html).toContain('stateView.retry')
  })
  const failure = { statusCode: 500, data: { error: 'internal', requestId: '0b6c3f0e-6f5c-4d4b-9a51-2f6a2b0c9d11' } }
  it('shows a server error\'s request id, linked to the error log, to admins only', async () => {
    resetStates()
    useState('me', () => ({ isAdmin: false, isStaff: true }))
    expect(await render(ErrorState, { error: failure })).not.toContain('error-request-id')
    useState<{ isAdmin: boolean } | null>('me').value = { isAdmin: true }
    const html = await render(ErrorState, { error: failure })
    expect(html).toContain('data-testid="error-request-id"')
    expect(html).toContain('0b6c3f0e-6f5c-4d4b-9a51-2f6a2b0c9d11')
    expect(html).toContain('stateView.openLog')
    resetStates()
  })
  it('reads the request id only from a well-formed body; an in-page failure is neither network nor server', () => {
    expect(errorRequestId(failure)).toBe('0b6c3f0e-6f5c-4d4b-9a51-2f6a2b0c9d11')
    expect(errorRequestId({ statusCode: 400, data: { error: 'validation' } })).toBeNull()
    expect(errorRequestId({ data: { requestId: '<script>' } })).toBeNull()
    expect(errorKind({ inPage: true })).toEqual({ kind: 'other', status: null })
  })
})

describe('PanelBoundary', () => {
  it('renders its panel, or the failure it was given with the panel title', async () => {
    expect(await render(PanelBoundary, {}, { default: '<p>panel body</p>' })).toContain('panel body')
    const html = await render(PanelBoundary, { error: { statusCode: 503 }, title: 'task.panelError.workItem' }, { default: '<p>panel body</p>' })
    expect(html).not.toContain('panel body')
    expect(html).toContain('data-testid="panel-error"')
    expect(html).toContain('task.panelError.workItem')
    expect(html).toContain('stateView.errorServer(status=503)')
  })
  it('keeps a panel that throws while rendering inside the panel: the page around it still renders', async () => {
    const Broken = defineComponent({ render: () => { throw new Error('cannot read properties of undefined') } })
    const Page = defineComponent({
      render: () => h('div', [h('p', 'page header'), h(PanelBoundary, { title: 'task.panelError.result' }, { default: () => h(Broken) }), h('p', 'page footer')]),
    })
    const errors: unknown[] = []
    const original = console.error
    console.error = (...a: unknown[]) => void errors.push(a)
    try {
      // A string render is one pass: the panel's error state shows on the next render in the browser; here what
      // counts is that the failure stayed in the panel and the page around it rendered.
      const html = await render(Page)
      expect(html).toContain('page header')
      expect(html).toContain('page footer')
      expect(errors.some((e) => String((e as unknown[])[0]) === '[panel]')).toBe(true)
    } finally {
      console.error = original
    }
  })
})

describe('AiDraft', () => {
  it('labels the block, flags low confidence and lists missing points', async () => {
    const html = await render(AiDraft, { confidence: 'low', missing: ['จำนวนผู้ใช้', 'วันเริ่มใช้งาน'] }, { default: '<p>body</p>' })
    expect(html).toContain('aiDraft.label')
    expect(html).toContain('chip.aiDraft.low')
    expect(html).toContain('จำนวนผู้ใช้')
    expect(html).toContain('<p>body</p>')
  })
  it('shows provenance after a person edits and no warning without gaps', async () => {
    const html = await render(AiDraft, { editedBy: 'วราภรณ์' })
    expect(html).toContain('aiDraft.editedBy(name=วราภรณ์)')
    expect(html).not.toContain('ai-draft__missing')
    expect(html).not.toContain('chip.aiDraft.low')
  })
})

describe('PageHeader', () => {
  it('renders the title as the page heading with meta, actions and tabs slots', async () => {
    const html = await render(PageHeader, { title: 'แจ้งเตือนนัดผ่าน SMS' }, { meta: 'META', actions: 'ACTIONS', tabs: 'TABS', context: 'CTX' })
    expect(html).toMatch(/<h1[^>]*>\s*แจ้งเตือนนัดผ่าน SMS/)
    for (const s of ['META', 'ACTIONS', 'TABS', 'CTX']) expect(html).toContain(s)
  })
})

describe('RunChip', () => {
  const run = { state: 'failed' as const, runnerName: 'MacBook Claude', heartbeatAt: '2026-12-02T07:37:00Z', branch: null }
  it('offers the reason a failed run gave, Thai-first, behind a toggle and in a tooltip', async () => {
    const html = await render(RunChip, { run: { ...run, error: 'claude printed no JSON result' } })
    expect(html).toContain('runners.run.chip(state=runners.state.failed,name=MacBook Claude)')
    expect(html).toContain('data-testid="run-error-toggle"')
    expect(html).toContain('runners.run.showReason')
  })
  // 1.117.38, owner report: "ดูสาเหตุ" was not on the line of the message, the retry button and the chip.
  it('keeps "ดูสาเหตุ" with the chip, as a plain text link', async () => {
    const html = await render(RunChip, { run: { ...run, error: 'opencode timed out: no output for 60 min' } })
    const head = /<span class="run-chip__head"[^>]*>([\s\S]*?)<\/button><\/span>/.exec(html)?.[1] ?? ''
    expect(head).toContain('status-chip__label')
    expect(head).toMatch(/<button type="button" class="run-chip__toggle" aria-expanded="false" data-testid="run-error-toggle"/)
    expect(html).not.toContain('v-btn')
  })
  it('its parts sit in the row of the page: one centred line, the opened reason under it', () => {
    const read = (f: string) => readFileSync(new URL(`../app/${f}`, import.meta.url), 'utf8')
    const chip = read('components/runner/RunChip.vue')
    expect(chip).toContain('.run-chip { display: contents; }')
    expect(chip).toMatch(/\.run-chip__toggle \{[^}]*padding: 0;[^}]*font: inherit;[^}]*white-space: nowrap;/)
    expect(chip).toMatch(/\.run-chip__line \{ order: 1; flex: 0 0 100%; min-width: 0; contain: inline-size;/)
    const todo = read('pages/todo/[id].vue')
    expect(todo).toMatch(/\.task-status \{ display: flex; flex-wrap: wrap; align-items: center;/)
    expect(todo).toContain('.task-status__part { display: contents; }')
    for (const id of ['ai-status', 'run-status']) expect(todo).toMatch(new RegExp(`class="task-status__part" data-testid="${id}"`))
    const item = read('pages/work-items/[id].vue')
    expect(item).toMatch(/\.wi-task__run \{ display: flex; flex-wrap: wrap; align-items: center;/)
    // The failure, then the run that failed.
    expect(item).toMatch(/<AiStatus v-if="task\.aiStatus"[^\n]*\n\s*<RunnerRunChip v-if="task\.run"/)
  })
  it('shows no reason control without an error or for other states', async () => {
    expect(await render(RunChip, { run })).not.toContain('run-error-toggle')
    expect(await render(RunChip, { run: { ...run, state: 'expired', error: 'x' } })).not.toContain('run-error-toggle')
  })
})

describe('RunChip give-back (1.81.0)', () => {
  const g = { category: 'upstream_http_5xx' as const, message: "git fetch origin: unable to access 'https://[host]/a.git/': The requested URL returned error: 500", at: new Date().toISOString(), since: new Date().toISOString(), host: 'GitLab' as const }
  const released = { state: 'released' as const, runnerName: 'MacBook Claude', heartbeatAt: new Date().toISOString(), branch: null }
  it('says why the runner gave it back, in Thai, and when it is retried', async () => {
    const html = await render(RunChip, { run: { ...released, giveBack: { ...g, count: 1, retryAt: new Date(Date.now() + 110_000).toISOString(), transient: true } } })
    expect(html).toContain('runners.run.chip(state=runners.state.released,name=MacBook Claude)')
    expect(html).toContain('data-testid="run-give-back"')
    expect(html).toContain('GitLab ตอบ 500 ตอน git fetch')
    expect(html).toContain('runners.run.giveBackRetry(n=2)')
    expect(html).not.toContain('runners.run.giveBackTimes')
  })
  it('repeats show a count; a cause that needs a person says so instead of a retry', async () => {
    const html = await render(RunChip, { run: { ...released, giveBack: { ...g, category: 'git_auth' as const, message: 'Authentication failed', count: 3, retryAt: null, transient: false } } })
    expect(html).toContain('GitLab ไม่ยอมรับสิทธิ์ของรันเนอร์')
    expect(html).toContain('runners.run.giveBackTimes(n=3)')
    expect(html).toContain('runners.run.giveBackAttention')
    expect(html).not.toContain('runners.run.giveBackRetry')
  })
  it('a run with no give-back shows none', async () => {
    expect(await render(RunChip, { run: released })).not.toContain('run-give-back')
  })
})

describe('RunChip agent baseline (1.83.0)', () => {
  const run = { state: 'running' as const, runnerName: 'MacBook Claude', heartbeatAt: new Date().toISOString(), branch: null }
  it('names the baseline revision the run worked with', async () => {
    const html = await render(RunChip, { run: { ...run, baseline: { revision: 'ab12cd34ef'.padEnd(64, '0'), org: 3, project: null, entries: 12, memory: 2 } } })
    expect(html).toContain('data-testid="run-baseline"')
    expect(html).toContain('runners.run.baseline(rev=ab12cd34)')
  })
  it('shows none without one', async () => {
    expect(await render(RunChip, { run })).not.toContain('run-baseline')
  })
})

describe('RunChip held for its silent runner', () => {
  const now = Date.now()
  const iso = (ms: number) => new Date(now + ms).toISOString()
  const held = {
    state: 'running' as const,
    runnerName: 'MacBook Claude',
    heartbeatAt: iso(-3_600_000),
    branch: null,
    runId: '00000000-0000-4000-8000-000000000001',
    leaseExpiresAt: iso(-3_000_000),
    holdUntil: iso(20 * 3_600_000),
  }
  it('says it waits for the runner, since when and until when, with "stop waiting"', async () => {
    const html = await render(RunChip, { run: held })
    expect(html).toContain('runners.run.held(name=MacBook Claude)')
    expect(html).toContain('data-state="held"')
    expect(html).toContain('runners.run.heldSince(')
    expect(html).toContain('data-testid="run-release-hold"')
    expect(html).not.toContain('data-testid="run-heartbeat"')
  })
  it('a running run in contact is not held', async () => {
    const html = await render(RunChip, { run: { ...held, leaseExpiresAt: iso(300_000) } })
    expect(html).toContain('runners.run.runningOn(name=MacBook Claude)')
    expect(html).not.toContain('run-release-hold')
  })
})
