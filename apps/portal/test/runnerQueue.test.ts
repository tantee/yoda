import { describe, expect, it } from 'vitest'
import { ageText, capabilityFix, closestReason, waitAdvice, waitFix, waitReasonLine, waitReasonText, waitSummary } from '../app/utils/runnerQueue'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'

/** A tiny t() over the Thai messages: dotted key, `{param}` placeholders. */
const t = (key: string, params: Record<string, unknown> = {}) => {
  const v = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], th)
  return typeof v === 'string' ? v.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? '')) : key
}

describe('runner queue words', () => {
  it('words every reason code in Thai', () => {
    for (const code of Object.keys(th.runnerQueue.reason)) expect(t(`runnerQueue.reason.${code}`)).not.toContain('runnerQueue.')
  })
  it('names the runner and the repo it cannot reach', () => {
    expect(waitReasonLine({ code: 'runner_repo', runner: 'yoda-softstone', repo: 'tnh-his/his-ui' }, t)).toBe('yoda-softstone: เข้าถึง repo tnh-his/his-ui ไม่ได้ (ไม่ได้ตั้งค่าในเครื่องรันเนอร์)')
    expect(waitReasonLine({ code: 'runner_no_capability', runner: 'mac', capability: 'agent' }, t)).toContain('mac: รันเนอร์ไม่มีความสามารถ')
    expect(waitReasonLine({ code: 'no_runner_online' }, t)).toBe('ไม่มีรันเนอร์ออนไลน์')
    expect(waitReasonLine({ code: 'runner_version', runner: 'mac', version: '1.30' }, t)).toBe('mac: ต้องใช้รันเนอร์เวอร์ชัน ≥ 1.30')
  })
  it('summarises the first reason and counts the rest', () => {
    const s = waitSummary({ state: 'queued', reasons: [{ code: 'runner_busy', runner: 'a' }, { code: 'runner_paused', runner: 'b' }] }, t)
    expect(s).toBe('a: รันเนอร์ทำงานเต็มจำนวนแล้ว (และอีก 1 รันเนอร์)')
    expect(waitSummary({ state: 'running', reasons: [] }, t)).toBe('กำลังทำ')
  })
  it('says how long a follow-up waits for the runner holding its session (D8)', () => {
    const now = new Date('2026-12-04T05:00:00Z')
    const r = { code: 'waiting_for_home_runner' as const, runner: 'mac', runnerId: 'r1', until: '2026-12-04T05:06:10Z' }
    expect(waitReasonText(r, t, now)).toBe('รอเครื่องเดิมที่ทำงานนี้ต่อ (อีก 7 นาที)')
    expect(waitReasonText({ ...r, until: '2026-12-04T04:59:00Z' }, t, now)).toContain('อีก 1 นาที')
  })
  it('ages in minutes, hours, days', () => {
    const now = new Date('2026-12-04T05:00:00Z')
    expect(ageText('2026-12-04T04:55:00Z', now, t)).toBe('5 นาทีที่แล้ว')
    expect(ageText('2026-12-04T03:27:00Z', now, t)).toBe('1 ชม. 33 นาทีที่แล้ว')
    expect(ageText('2026-12-01T05:00:00Z', now, t)).toBe('3 วันที่แล้ว')
  })
  it('links a missing capability to the runner edit dialog, only for runners the viewer may edit (1.41.1)', () => {
    const r = { code: 'runner_no_capability' as const, runner: 'yoda-softstone', runnerId: 'r1', capability: 'agent' }
    expect(capabilityFix(r, new Set(['r1']))).toEqual({ to: '/runners?edit=r1&cap=agent', runner: 'yoda-softstone', capability: 'agent' })
    expect(capabilityFix(r, new Set(['r2']))).toBeNull()
    expect(capabilityFix({ code: 'runner_busy', runner: 'yoda-softstone', runnerId: 'r1' }, new Set(['r1']))).toBeNull()
    expect(t('runnerQueue.fixCapability', { runner: 'yoda-softstone' })).toBe('เปิดความสามารถนี้ที่รันเนอร์ yoda-softstone')
  })
})

describe('why a queued agent task waits, on its card (1.99.0)', () => {
  const task = { id: 'a1', title: 'ออกแบบหน้าจอ (UI mockup)' }
  /** The same tiny t() over the English messages. */
  const tEn = (key: string, params: Record<string, unknown> = {}) => {
    const v = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], en)
    return typeof v === 'string' ? v.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? '')) : key
  }

  it('every online runner lacks the same tool: one line naming the tool and the task, and the command that enables it', () => {
    const reasons = [{ code: 'runner_tool' as const, runner: 'mac', tool: 'browser' }, { code: 'runner_tool' as const, runner: 'srv', tool: 'browser' }]
    const a = waitAdvice(reasons, tEn, task)!
    expect(a.why).toBe('No online runner has the browser tool ("ออกแบบหน้าจอ (UI mockup)" needs it)')
    expect(a.fix).toEqual({ text: expect.stringContaining('installs Docker or Podman'), command: 'yoda-runner tools enable browser' })
    expect(a.more).toBe(0)
    expect(waitAdvice(reasons, t, task)!.why).toBe('ไม่มีรันเนอร์ที่ออนไลน์อยู่เครื่องไหนเปิดเครื่องมือ browser (งาน "ออกแบบหน้าจอ (UI mockup)" ต้องใช้)')
  })

  it('several runners with different reasons: the closest runner, and how many more', () => {
    const reasons = [
      { code: 'runner_not_member' as const, runner: 'a' },
      { code: 'runner_tool' as const, runner: 'b', tool: 'office' },
      { code: 'runner_version' as const, runner: 'c', version: '1.52.0' },
    ]
    expect(closestReason(reasons)).toEqual(reasons[1])
    const a = waitAdvice(reasons, tEn, task)!
    expect(a.why).toBe('b: Lacks the office tool this task needs')
    expect(a.fix!.command).toBe('yoda-runner tools enable office')
    expect(a.more).toBe(2)
    // A busy runner is closer than one that lacks a tool: time cures it.
    expect(waitAdvice([...reasons, { code: 'runner_busy', runner: 'd' }], tEn, task)!.why).toBe('d: The runner is at capacity')
  })

  it('nothing when some runner may take it, or nothing waits; the task\'s own reason and no runner online', () => {
    expect(waitAdvice([{ code: 'ready', runner: 'mac' }], tEn, task)).toBeNull()
    expect(waitAdvice([], tEn, task)).toBeNull()
    expect(waitAdvice(undefined, tEn, task)).toBeNull()
    expect(waitAdvice([{ code: 'no_runner_online' }], tEn, task)).toEqual({ why: 'No runner is online', fix: { text: expect.any(String), command: 'yoda-runner service start' }, more: 0 })
    expect(waitAdvice([{ code: 'minutes_budget' }], tEn, task)).toEqual({ why: expect.stringContaining('runner minutes'), fix: { text: expect.stringContaining('admin'), command: null }, more: 0 })
  })

  it('all runners too old: the version and the upgrade; a custom tag: set it in config.json; on demand: work it by hand', () => {
    expect(waitAdvice([{ code: 'runner_version', runner: 'a', version: '1.52.0' }], tEn, task)).toMatchObject({ why: expect.stringContaining('older than 1.52.0'), fix: { command: 'yoda-runner upgrade' } })
    expect(waitFix({ code: 'runner_tool', runner: 'a', tool: 'db-readonly' }, tEn, 'a1')!.command).toBe('"agentTools": { "db-readonly": ["Bash(<command>:*)"] }')
    expect(waitFix({ code: 'runner_on_demand', runner: 'a' }, tEn, 'a1')!.command).toBe('yoda-runner work a1')
  })

  it('every fix has words in Thai and English', () => {
    const codes = ['runner_tool', 'runner_version', 'runner_repo', 'runner_on_demand', 'no_runner_online', 'no_runner', 'runner_no_write', 'runner_owner_cannot_write', 'runner_not_member', 'runner_paused', 'all_paused', 'runner_no_capability', 'runner_personal', 'ai_budget', 'minutes_budget', 'ai_gave_up', 'phase_on_hold', 'phase_taken_over'] as const
    for (const code of codes) {
      for (const tool of ['browser', 'office', 'python', 'node', 'x']) {
        for (const tt of [t, tEn]) expect(waitFix({ code, runner: 'r', tool, capability: 'agent', repo: 'g/r' }, tt, 'a1')!.text).not.toContain('agentTasks.')
      }
    }
  })
})
