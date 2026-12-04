import { describe, expect, it } from 'vitest'
import { ageText, capabilityFix, waitReasonLine, waitReasonText, waitSummary } from '../app/utils/runnerQueue'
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
