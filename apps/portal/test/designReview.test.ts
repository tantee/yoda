// @vitest-environment happy-dom
import type { DesignReviewQuestion, DesignReviewResponse } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import DesignReview from '../app/components/task/DesignReview.vue'
import { useDesignReview } from '../app/composables/useDesignReview'

/** The deep AI review of a design under approval (docs/design/design-review-qa.md): its card and how it keeps up. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

globalThis.visualViewport ??= Object.assign(new EventTarget(), { width: 1024, height: 768, offsetLeft: 0, offsetTop: 0, scale: 1 }) as never

type Turn = DesignReviewQuestion['turns'][number]
const turn = (o: Partial<Turn> = {}): Turn => ({ id: 't1', kind: 'answer', ask: 'เก็บข้อมูลนานเท่าไร', text: 'ห้าปี', byName: 'SA', at: 'x', verdict: null, failed: null, ...o })
const q = (o: Partial<DesignReviewQuestion> = {}): DesignReviewQuestion => ({
  id: 'q1', n: 1, question: 'เก็บข้อมูลนานเท่าไร', ask: 'เก็บข้อมูลนานเท่าไร', why: 'กำหนดขนาดฐานข้อมูล', area: 'data', severity: 'blocker', options: [], source: 'US-1', state: 'open', resolution: null, settledByPerson: false, roundsLeft: 10, byRunner: false, turns: [], ...o,
})
const body = { summary: 'แบบครบเกือบทุกส่วน', clear: ['หน้าจอค้นหา'], risks: [{ title: 'ข้อมูลซ้ำ', detail: 'ไม่มี unique key', area: 'data', severity: 'important', source: 'ERD' }], decisions: ['ใช้ REST'], missing: [], confidence: 'high' } as const
const look = (o: Partial<DesignReviewResponse['runner']> = {}): DesignReviewResponse['runner'] => ({ state: 'none', reason: null, note: '', byName: 'SA', at: 'x', designN: 2, summary: null, progress: null, waitReasons: [], blocked: null, runsLeft: 10, ...o })
const help = (questions: DesignReviewQuestion[] = [q()], o: Partial<DesignReviewResponse> = {}): DesignReviewResponse =>
  ({ state: 'ready', reason: null, review: body, gaps: [], questions, openCount: questions.filter(x => x.state !== 'resolved').length, stale: false, designN: 2, updatedAt: 'x', canAnswer: true, runsLeft: 9, answersLeft: 300, checks: true, runner: look(), ...o }) as DesignReviewResponse
const card = (h: DesignReviewResponse, props: Record<string, unknown> = {}) =>
  mount(DesignReview, { props: { help: h, ...props } as never, attachTo: document.body, global: { plugins: [createVuetify({ components, directives })] } })
const at = (id: string) => `[data-testid="${id}"]`

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('the design review card', () => {
  it('shows the findings, how many questions are left, and each question with its reason and source', () => {
    const w = card(help([q(), q({ id: 'q2', n: 2, state: 'resolved', resolution: 'ใช้ REST' })]))
    expect(w.get(at('design-review-summary')).text()).toBe(body.summary)
    expect(w.get(at('design-review-risks')).text()).toContain('ข้อมูลซ้ำ')
    expect(w.get(at('design-review-progress')).text()).toContain('designReview.left')
    const first = w.get(at('design-question-1')).text()
    for (const s of ['เก็บข้อมูลนานเท่าไร', 'กำหนดขนาดฐานข้อมูล', 'severity.blocker', 'area.data']) expect(first).toContain(s)
    expect(w.get(at('design-resolution')).text()).toContain('ใช้ REST')
    w.unmount()
  })

  it('an option fills the answer, which goes with its question; the AI’s follow-up is asked next', async () => {
    const w = card(help([q({ options: ['ห้าปี'] })]))
    expect(w.get(at('design-answer-send')).attributes('disabled')).toBeDefined()
    await w.get(at('design-option')).trigger('click')
    await w.get(at('design-answer-send')).trigger('click')
    expect(w.emitted('answer')).toEqual([['q1', 'ห้าปี']])

    await w.setProps({ help: help([q({ state: 'checking', turns: [turn()] })]) } as never)
    expect(w.find(at('design-checking')).exists()).toBe(true)
    expect(w.find(at('design-answer-input')).exists()).toBe(false)

    await w.setProps({ help: help([q({ ask: 'แล้วข้อมูลเก่าเก็บที่ไหน', roundsLeft: 3, turns: [turn({ verdict: 'follow_up' })] })]) } as never)
    expect(w.get(at('design-followup')).text()).toContain('แล้วข้อมูลเก่าเก็บที่ไหน')
    expect((w.get(`${at('design-answer-input')} textarea`).element as HTMLTextAreaElement).value).toBe('')
    w.unmount()
  })

  it('all settled says so and opens the conclusions for development', () => {
    const w = card(help([q({ state: 'resolved', resolution: 'เก็บห้าปี', turns: [turn({ verdict: 'resolved' })] })]))
    expect(w.get(at('design-review-progress')).text()).toContain('allSettled')
    const out = w.get(at('design-review-agreements'))
    expect(out.attributes('open')).toBeDefined()
    expect(out.text()).toContain('เก็บห้าปี')
    w.unmount()
  })

  it('a person may conclude, must once the rounds are used, and may correct a conclusion', async () => {
    const w = card(help())
    await w.get(at('design-conclude')).trigger('click')
    await w.get(`${at('design-conclusion-input')} textarea`).setValue(' เก็บสิบปี ')
    await w.get(at('design-conclusion-save')).trigger('click')
    expect(w.emitted('settle')).toEqual([['q1', 'เก็บสิบปี']])
    w.unmount()

    const used = card(help([q({ roundsLeft: 0 })]))
    expect(used.find(at('design-rounds-used')).exists()).toBe(true)
    expect(used.find(at('design-answer-input')).exists()).toBe(false)
    expect(used.find(at('design-conclusion-input')).exists()).toBe(true)
    used.unmount()

    const done = card(help([q({ state: 'resolved', resolution: 'เดิม' })]))
    await done.get(at('design-question-toggle')).trigger('click')
    await done.get(at('design-conclude')).trigger('click')
    expect((done.get(`${at('design-conclusion-input')} textarea`).element as HTMLTextAreaElement).value).toBe('เดิม')
    done.unmount()
  })

  it('an answer the AI could not check says why and can be sent again', async () => {
    const w = card(help([q({ turns: [turn({ failed: 'budget' })] })]))
    expect(w.get(at('design-answer-failed')).text()).toContain('answerFailed.budget')
    await w.get(at('design-answer-again')).trigger('click')
    expect(w.emitted('answer')).toEqual([['q1', 'ห้าปี']])
    w.unmount()
  })

  it('others only read', () => {
    const w = card(help([q()], { canAnswer: false }))
    expect(w.find(at('design-question-1')).exists()).toBe(true)
    for (const id of ['design-answer-input', 'design-conclude', 'design-review-redo', 'design-review-stop']) expect(w.find(at(id)).exists()).toBe(false)
    w.unmount()
  })

  it('out of date offers a new review; a running one offers stop, and takes no answers', async () => {
    const w = card(help([q()], { stale: true }))
    await w.get(at('design-review-stale-redo')).trigger('click')
    expect(w.emitted('redo')).toHaveLength(1)
    await w.setProps({ help: help([q()], { state: 'pending' }) } as never)
    expect(w.find(at('design-answer-input')).exists()).toBe(false)
    await w.get(at('design-review-stop')).trigger('click')
    expect(w.emitted('stop')).toHaveLength(1)
    await w.setProps({ help: help([q()], { stale: true, runsLeft: 0 }) } as never)
    expect(w.find(at('design-review-stale-redo')).exists()).toBe(false)
    w.unmount()
  })

  it('says why there is no review and what the design lacks', () => {
    const w = card(help([], { state: 'skipped', reason: 'no_deep_model', review: null, gaps: ['design'] }))
    expect(w.get(at('design-review-reason')).text()).toContain('reason.no_deep_model')
    expect(w.get(at('design-review-gap')).text()).toContain('gap.design')
    expect(w.find(at('design-review-progress')).exists()).toBe(false)
    w.unmount()
    const none = card(help([], { state: 'none' }))
    expect(none.find(at('design-review')).exists()).toBe(false)
    none.unmount()
  })
})

describe('a runner looks deeper', () => {
  const runner = (o: Parameters<typeof look>[0], h: Partial<DesignReviewResponse> = {}) => help([q()], { runner: look(o), ...h })

  it('is sent only by a press, with an optional note; its progress and stop show; answers go on, another AI review waits', async () => {
    const w = card(help())
    expect(w.emitted('runnerSend')).toBeUndefined()
    await w.get(at('design-runner-open')).trigger('click')
    await w.get(`${at('design-runner-note-input')} textarea`).setValue(' ดูข้อมูลเก่า ')
    await w.get(at('design-runner-send')).trigger('click')
    expect(w.emitted('runnerSend')).toEqual([['ดูข้อมูลเก่า']])

    await w.setProps({ help: runner({ state: 'queued', waitReasons: [{ code: 'runner_busy', runner: 'mac' }] }) } as never)
    expect(w.get(at('design-runner-waits')).text()).toContain('mac')
    await w.setProps({ help: runner({ state: 'running', progress: 'อ่าน schema', note: 'ดูข้อมูลเก่า' }) } as never)
    expect(w.get(at('design-runner-progress')).text()).toContain('อ่าน schema')
    expect(w.get(at('design-runner-note')).text()).toContain('ดูข้อมูลเก่า')
    for (const id of ['design-runner-open', 'design-review-redo']) expect(w.find(at(id)).exists()).toBe(false)
    expect(w.find(at('design-answer-input')).exists()).toBe(true)
    await w.get(at('design-runner-stop')).trigger('click')
    expect(w.emitted('runnerStop')).toHaveLength(1)
    w.unmount()
  })

  it('what it found is marked; a result for an older design waits for a click', async () => {
    const w = card(help([q({ byRunner: true })], { runner: look({ state: 'done', summary: 'พบเพิ่ม' }), review: { ...body, risks: [{ ...body.risks[0], byRunner: true }] } as never }))
    expect(w.get(at('design-runner-done')).text()).toContain('พบเพิ่ม')
    expect(w.find(at('design-question-runner')).exists()).toBe(true)
    expect(w.get(at('design-review-risks')).text()).toContain('runner.from')
    await w.setProps({ help: runner({ state: 'outdated', summary: 'ของแบบเก่า' }) } as never)
    expect(w.get(at('design-runner-outdated')).text()).toContain('ของแบบเก่า')
    await w.get(at('design-runner-add')).trigger('click')
    expect(w.emitted('runnerAdd')).toHaveLength(1)
    w.unmount()
  })

  it('a failed one says why and is sent again with the same note; one that cannot be sent says why', async () => {
    const w = card(runner({ state: 'failed', reason: 'timeout', note: 'ดูข้อมูลเก่า' }))
    expect(w.get(at('design-runner-failed')).text()).toContain('agentTasks.reason.timeout')
    await w.get(at('design-runner-open')).trigger('click')
    await w.get(at('design-runner-send')).trigger('click')
    expect(w.emitted('runnerSend')).toEqual([['ดูข้อมูลเก่า']])
    await w.setProps({ help: runner({ state: 'failed', reason: 'unreadable_result', blocked: 'runner_offline' }) } as never)
    expect(w.get(at('design-runner-failed')).text()).toContain('runner.unreadable')
    expect(w.get(at('design-runner-blocked')).text()).toContain('blocked.runner_offline')
    expect(w.find(at('design-runner-open')).exists()).toBe(false)
    w.unmount()
  })

  it('without a deep model the runner is offered instead of the AI, and a person writes the conclusions', async () => {
    const w = card(help([], { state: 'skipped', reason: 'no_deep_model', review: null, checks: false }))
    expect(w.find(at('design-review-redo')).exists()).toBe(false)
    expect(w.get(at('design-runner-open')).text()).toContain('runner.first')
    w.unmount()
    const after = card(help([q({ byRunner: true, options: ['เบอร์แรก'] })], { checks: false }))
    expect(after.text()).toContain('manual.noCheck')
    expect(after.find(at('design-answer-input')).exists()).toBe(false)
    await after.get(at('design-option')).trigger('click')
    await after.get(at('design-conclusion-save')).trigger('click')
    expect(after.emitted('settle')).toEqual([['q1', 'เบอร์แรก']])
    after.unmount()
  })

  it('others see how it goes and cannot send, stop or add', () => {
    for (const state of ['none', 'running', 'outdated', 'failed'] as const) {
      const w = card(runner({ state }, { canAnswer: false }))
      expect(w.find(at('design-runner')).exists()).toBe(state !== 'none')
      for (const id of ['design-runner-open', 'design-runner-stop', 'design-runner-add']) expect(w.find(at(id)).exists()).toBe(false)
      w.unmount()
    }
  })
})

describe('the limits', () => {
  it('are not mentioned until few are left, then say how many, then what to do next', async () => {
    const few = ['design-review-few', 'design-answers-few', 'design-rounds-few', 'design-runner-few']
    const w = card(help())
    for (const id of few) expect(w.find(at(id)).exists()).toBe(false)
    await w.setProps({ help: help([q({ roundsLeft: 2 })], { runsLeft: 3, answersLeft: 1, runner: look({ runsLeft: 1 }) }) } as never)
    for (const [id, n] of [['design-review-few', 3], ['design-answers-few', 1], ['design-rounds-few', 2], ['design-runner-few', 1]] as const) expect(w.get(at(id)).text()).toContain(`n=${n}`)
    await w.setProps({ help: help([q()], { runsLeft: 0, answersLeft: 0, runner: look({ runsLeft: 0, blocked: 'design_runner_limit' }) }) } as never)
    expect(w.get(at('design-review-few')).text()).toContain('runsUsed')
    expect(w.text()).toContain('manual.answersUsed')
    expect(w.find(at('design-conclusion-input')).exists()).toBe(true)
    expect(w.get(at('design-runner-blocked')).text()).toContain('design_runner_limit')
    w.unmount()
  })
})

describe('useDesignReview', () => {
  async function use(replies: (DesignReviewResponse | Error)[]) {
    vi.useFakeTimers()
    const calls: [string, unknown][] = []
    const api = async (url: string, opts?: { method?: string; body?: unknown }) => {
      calls.push([`${opts?.method ?? 'GET'} ${url}`, opts?.body])
      const r = replies.length > 1 ? replies.shift()! : replies[0]!
      if (r instanceof Error) throw r
      return r
    }
    for (const [k, v] of Object.entries({ ref: vue.ref, computed: vue.computed, onBeforeUnmount: vue.onBeforeUnmount, useApi: () => api })) vi.stubGlobal(k, v)
    let c!: ReturnType<typeof useDesignReview>
    const w = mount({ setup: () => ((c = useDesignReview('t1', { everyMs: 100, runnerMs: 300, idleMs: 1000 })), () => null) })
    await c.load()
    return { c, w, calls }
  }

  it('asks often while the AI works, seldom while questions are open, and not once all is settled or the page is left', async () => {
    const { calls, w } = await use([help([q({ state: 'checking' })]), help([q()]), help([q({ state: 'resolved', resolution: 'x' })])])
    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(900)
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(5000)
    expect(calls).toHaveLength(3)
    w.unmount()
    const left = await use([help([q({ state: 'checking' })])])
    left.w.unmount()
    await vi.advanceTimersByTimeAsync(1000)
    expect(left.calls).toHaveLength(1)
  })

  it('sends an answer and a conclusion to their question; a refusal is explained and the card read again', async () => {
    const refused = Object.assign(new Error('409'), { data: { reason: 'question_settled' } })
    const { c, calls, w } = await use([help(), help(), refused, help([q({ state: 'resolved', resolution: 'x' })])])
    await c.answer('q1', 'ห้าปี')
    expect(calls[1]).toEqual(['POST /tasks/t1/design-review/questions/q1/answer', { answer: 'ห้าปี' }])
    await c.settle('q1', 'จบ')
    await flushPromises()
    expect(calls[2]).toEqual(['POST /tasks/t1/design-review/questions/q1/settle', { resolution: 'จบ' }])
    expect(c.error.value).toBe('taskView.designReview.error.question_settled')
    expect(c.data.value?.openCount).toBe(0)
    expect(c.busy.value).toBe(false)
    w.unmount()
  })

  it('sends the note, stops and adds; keeps asking while the runner works; a refusal says why', async () => {
    const live = help([q()], { runner: look({ state: 'running' }) })
    const refused = Object.assign(new Error('409'), { data: { reason: 'runner_offline' } })
    const { c, calls, w } = await use([help(), live, live, help(), refused, help()])
    await c.sendToRunner('ดูข้อมูลเก่า')
    expect(calls[1]).toEqual(['POST /tasks/t1/design-review/runner', { note: 'ดูข้อมูลเก่า' }])
    await vi.advanceTimersByTimeAsync(300)
    expect(calls).toHaveLength(3)
    await c.stopRunner()
    expect(calls[3]![0]).toBe('POST /tasks/t1/design-review/runner/stop')
    await c.addRunner()
    expect(calls[4]![0]).toBe('POST /tasks/t1/design-review/runner/add')
    expect(c.error.value).toBe('taskView.designReview.error.runner_offline')
    w.unmount()
  })
})
