import type { InfraAsset } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import InfraChips from '../app/components/infra/Chips.vue'
import { assetChips, assetTree, certDays, headlineFacts, parseInfraCsv, parseInfraImport, splitCsvLine } from '../app/utils/infra'
import { render } from './support/render'

const NOW = new Date('2026-12-02T03:00:00Z').getTime()
let n = 0
const asset = (over: Partial<InfraAsset>): InfraAsset => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  kind: 'vm',
  name: `a${n}`,
  title: null,
  environment: 'test',
  criticality: 'normal',
  holdsPatientData: false,
  noAi: false,
  owners: [],
  projects: [],
  repos: [],
  attributes: {},
  observed: null,
  secretRefs: [],
  notes: '',
  sourceKind: 'manual',
  sourceId: null,
  sourceRef: null,
  observedAt: null,
  checkedAt: null,
  due: false,
  drift: 'none',
  driftSince: null,
  driftDiff: [],
  state: 'active',
  retiredAt: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  canEdit: true,
  ...over,
})

describe('asset chips', () => {
  it('shows drift, due, certificate expiry, patient data and no-AI', () => {
    expect(assetChips(asset({ drift: 'drifted', due: true, holdsPatientData: true, noAi: true }), NOW).map((c) => c.value)).toEqual(['drifted', 'due', 'patientData', 'noAi'])
    expect(assetChips(asset({ kind: 'certificate', attributes: { notAfter: '2026-12-25' } }), NOW)).toEqual([{ value: 'certSoon', days: 22 }])
    expect(assetChips(asset({ kind: 'certificate', attributes: { notAfter: '2026-12-06' } }), NOW)).toEqual([{ value: 'certUrgent', days: 3 }])
    expect(assetChips(asset({ kind: 'certificate', attributes: { notAfter: '2026-11-30' } }), NOW)).toEqual([{ value: 'certExpired' }])
    expect(assetChips(asset({ kind: 'certificate', attributes: { notAfter: '2027-06-01' } }), NOW)).toEqual([])
    expect(certDays(asset({ kind: 'vm', attributes: { notAfter: '2026-12-25' } }), NOW)).toBeNull()
  })

  it('renders each chip with its label, the day count for an expiring certificate', async () => {
    const html = await render(InfraChips, { asset: asset({ kind: 'certificate', drift: 'unmanaged', attributes: { notAfter: new Date(Date.now() + 10 * 86_400_000).toISOString() } }) })
    expect(html).toContain('chip.infra.unmanaged')
    expect(html).toMatch(/infra\.chip\.certExpires/)
    expect(html).toContain('data-value="certSoon"')
  })
})

describe('asset tree', () => {
  it('puts each asset under what it runs on or is part of, machines first', () => {
    const host = asset({ kind: 'host', name: 'pve-02' })
    const vm = asset({ kind: 'vm', name: 'appt-test-01' })
    const stack = asset({ kind: 'stack', name: 'appt' })
    const api = asset({ kind: 'service', name: 'appt/api' })
    const cert = asset({ kind: 'certificate', name: 'wild' })
    const tree = assetTree([cert, api, stack, vm, host], new Map([[vm.id, host.id], [stack.id, vm.id], [api.id, stack.id], ['x', 'y']]))
    expect(tree.map((t) => [t.asset.name, t.depth])).toEqual([
      ['pve-02', 0],
      ['appt-test-01', 1],
      ['appt', 2],
      ['appt/api', 3],
      ['wild', 0],
    ])
  })

  it('keeps every asset even when links form a cycle', () => {
    const a = asset({ name: 'a' })
    const b = asset({ name: 'b' })
    expect(assetTree([a, b], new Map([[a.id, b.id], [b.id, a.id]])).map((t) => t.asset.name).sort()).toEqual(['a', 'b'])
  })

  it('summarises the facts that matter per kind', () => {
    expect(headlineFacts(asset({ kind: 'vm', attributes: { cpu: 4, ramGb: 8, ip: '10.0.0.5', os: 'x' } }))).toBe('4 CPU · 8 GB RAM · 10.0.0.5')
    expect(headlineFacts(asset({ kind: 'database', attributes: { engine: 'postgres', version: '16' } }))).toBe('postgres · 16')
  })
})

describe('import parsing', () => {
  it('splits quoted CSV cells', () => {
    expect(splitCsvLine('vm,"a, b",  "say ""hi""" ,')).toEqual(['vm', 'a, b', 'say "hi"', ''])
  })

  it('reads CSV rows into assets with facts, and reports unreadable lines', () => {
    const { assets, errors } = parseInfraCsv('﻿kind,name,environment,ip,ramGb,holdsPatientData,relation\nvm,appt-test-01,test,10.0.0.5,8,yes,uses\nbanana,x,test\ndatabase,appt-db,prod,,,,\n')
    expect(errors).toEqual([3])
    expect(assets).toMatchObject([
      { kind: 'vm', name: 'appt-test-01', environment: 'test', holdsPatientData: true, relation: 'uses', attributes: { ip: '10.0.0.5', ramGb: 8 } },
      { kind: 'database', name: 'appt-db', environment: 'prod', holdsPatientData: false, relation: 'owns', attributes: {} },
    ])
  })

  it('takes JSON as a list or as { assets, links }', () => {
    const pid = '00000000-0000-4000-8000-000000000001'
    expect(parseInfraImport('[{"kind":"vm","name":"a","environment":"test"}]', pid)).toMatchObject({ format: 'json', body: { projectId: pid, assets: [{ name: 'a' }], links: [] } })
    expect(parseInfraImport('{"assets":[],"links":[{"x":1}]}', pid).body?.links).toEqual([{ x: 1 }])
    expect(parseInfraImport('{nope', pid)).toEqual({ body: null, errors: [1], format: 'json' })
    expect(parseInfraImport('kind,name\nvm,a', pid)).toMatchObject({ format: 'csv', body: { assets: [{ name: 'a', environment: 'shared' }] } })
  })
})
