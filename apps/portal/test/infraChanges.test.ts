import type { InfraPlan } from '@yoda/shared'
import { InfraChangeState } from '@yoda/shared'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { changeErrorText, changeLines, changeLive, dryRunState, needTexts } from '../app/utils/infraChanges'

const plan = (over: Partial<InfraPlan> = {}): InfraPlan => ({
  summary: 'raise memory',
  changes: [{ asset: 'appt-api-test', field: 'memory', from: '1G', to: '2G' }],
  affectedAssets: ['appt-api-test'],
  dryRun: { ok: true, command: 'plan', output: '1 to change' },
  expectedDowntime: 'none',
  rollback: 'set memory back to 1G',
  checks: ['health'],
  routine: null,
  panel: null,
  panelDryRun: null,
  ...over,
} as InfraPlan)

const load = (f: string) => JSON.parse(readFileSync(new URL(`../i18n/locales/${f}`, import.meta.url), 'utf8'))
const lookup = (o: Record<string, unknown>, key: string): unknown =>
  key.split('.').reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined), o)

describe('infra change wording', () => {
  it('words a known reason, else falls back to the generic error', () => {
    const t = (k: string) => `T:${k}`
    expect(changeErrorText(t, () => true, { data: { reason: 'change_in_flight' } })).toBe('T:infra.changes.reason.change_in_flight')
    expect(changeErrorText(t, () => false, { data: { reason: 'nope' } })).not.toContain('infra.changes.reason')
  })
  it('lists changes as asset field: from → to, preferring the panel dry run', () => {
    expect(changeLines(null)).toEqual([])
    expect(changeLines(plan())).toEqual(['appt-api-test memory: 1G → 2G'])
    expect(changeLines(plan({ changes: [{ asset: 'x', field: 'image', from: null, to: 'a:1' }] }))).toEqual(['x image: — → a:1'])
    const p = plan({
      panel: { instance: 'appt-test', templateId: null, infraInstanceId: null, images: { api: 'a:2' }, reseed: false, seed: null } as unknown as InfraPlan['panel'],
      panelDryRun: { dryRun: true, action: 'update', changes: [{ field: 'image', service: 'api', from: 'a:1', to: 'a:2' }], warnings: [] } as unknown as InfraPlan['panelDryRun'],
    })
    expect(changeLines(p)).toEqual(['appt-test/api image: a:1 → a:2'])
  })
  it('shows the dry run as pending, passed or failed', () => {
    expect(dryRunState({ level: 'code', plan: null, state: 'planning' })).toBe('pending')
    expect(dryRunState({ level: 'code', plan: plan(), state: 'awaiting_approval' })).toBe('passed')
    expect(dryRunState({ level: 'code', plan: plan({ dryRun: { ok: false, command: 'x', output: 'err' } }), state: 'failed' })).toBe('failed')
    expect(dryRunState({ level: 'panel', plan: plan(), state: 'dry_run' })).toBe('pending')
    expect(dryRunState({ level: 'panel', plan: plan(), state: 'failed' })).toBe('failed')
  })
  it('polls only while the change moves', () => {
    expect(InfraChangeState.options.filter(changeLive)).toEqual(['planning', 'dry_run', 'approved', 'applying', 'verifying'])
  })
  it('has every state chip and every refusal reason in th and en', () => {
    const reasons = ['change_in_flight', 'level_not_allowed', 'patient_data', 'no_panel_target', 'plan_changed', 'plan_expired', 'owner_approval_needed', 'secret_value', 'base_changed', 'step_timed_out', 'out_of_scope', 'drift_not_auto_fixed',
      // Production (phase D) and break-glass reviews.
      'auto_never_prod', 'reason_required', 'no_change_window', 'outside_change_window', 'blast_radius_ack_required', 'self_approval', 'already_approved', 'merged_outside_window', 'not_reviewable', 'self_review']
    for (const [name, l] of [['th', load('th.json')], ['en', load('en.json')]] as const) {
      for (const s of InfraChangeState.options) expect(typeof lookup(l, `chip.infraChange.${s}`), `${name}: ${s}`).toBe('string')
      for (const r of reasons) expect(typeof lookup(l, `infra.changes.reason.${r}`), `${name}: ${r}`).toBe('string')
      expect(typeof lookup(l, 'runners.capability.infra-apply'), name).toBe('string')
      for (const n of ['prod_pm', 'prod_owner', 'prod_second_person', 'change_window']) expect(typeof lookup(l, `infra.changes.needs.${n}`), `${name}: ${n}`).toBe('string')
      for (const d of [1, 2, 3, 4, 5, 6, 7]) expect(typeof lookup(l, `infra.changes.policy.day.${d}`), `${name}: day ${d}`).toBe('string')
      for (const e of ['change.signed', 'emergency.reviewed']) expect(typeof lookup(l, `events.infra.${e}`), `${name}: ${e}`).toBe('string')
    }
  })
  it('words what a production approval still needs, naming the asset', () => {
    const t = (k: string, v?: Record<string, unknown>) => `${k}${v?.name ? `(${String(v.name)})` : ''}`
    const te = (k: string) => k.startsWith('infra.changes.needs.')
    expect(needTexts(t, te, ['prod_pm', 'prod_owner:appt-db', 'prod_second_person'])).toEqual([
      'infra.changes.needs.prod_pm',
      'infra.changes.needs.prod_owner(appt-db)',
      'infra.changes.needs.prod_second_person',
    ])
    expect(needTexts(t, () => false, ['prod_pm'])).toEqual([])
  })
})
