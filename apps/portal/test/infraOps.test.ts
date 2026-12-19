import { beforeAll, describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import { useI18n } from './support/imports'
import ServerStepDetail from '../app/components/infra/ServerStepDetail.vue'
import { render } from './support/render'
import { byBatch, planLive, riskColor, runLive, runProgress, waitingKey } from '../app/utils/infraOps'

describe('server operations helpers (1.103.0)', () => {
  it('colours risk from core, never deciding it', () => {
    expect(riskColor('read')).toBe('success')
    expect(riskColor('low')).toBe('success')
    expect(riskColor('medium')).toBe('warning')
    expect(riskColor('high')).toBe('error')
    expect(riskColor('something new')).toBe('error')
  })

  it('reads core waiting words', () => {
    expect(waitingKey('requester_confirm')).toEqual({ key: 'infra.ops.waiting.requester_confirm', values: {} })
    expect(waitingKey('approvers:2')).toEqual({ key: 'infra.ops.waiting.approvers', values: { n: 2 } })
    expect(waitingKey('owner:pacs-01')).toEqual({ key: 'infra.ops.waiting.owner', values: { host: 'pacs-01' } })
  })

  it('groups hosts by batch and counts progress', () => {
    const hosts = [{ batch: 1, n: 'b' }, { batch: 0, n: 'a' }, { batch: 1, n: 'c' }]
    expect(byBatch(hosts).map((b) => b.map((h) => h.n))).toEqual([['a'], ['b', 'c']])
    expect(runProgress({ counts: { ok: 1, running: 1, waiting: 0, failed: 1, stopped: 0 }, hosts: [{}, {}, {}, {}] as never })).toEqual({ done: 2, total: 4, percent: 50 })
  })

  it('polls only while something can still move', () => {
    expect(planLive('checking')).toBe(true)
    expect(planLive('awaiting_approval')).toBe(false)
    expect(runLive('paused')).toBe(true)
    expect(runLive('done')).toBe(false)
  })
})

describe('the approval card shows exactly what is approved (review of #210, B1)', () => {
  const base = { title: 'Harmless title', titleTh: 'ชื่อ', why: '', rollback: 'none-needed' as const }
  const hostName = (id: string) => (id === 'h1' ? 'test-web-01' : id)
  beforeAll(() => {
    for (const [k, v] of Object.entries({ ref, computed, useI18n })) vi.stubGlobal(k, v)
  })

  it('reads core waiting words for high-criticality hosts', () => {
    expect(waitingKey('owner_or_admin:core-01')).toEqual({ key: 'infra.ops.waiting.owner_or_admin', values: { host: 'core-01' } })
  })

  it('shows a file step’s path and a command verbatim, and the hosts a step is narrowed to', async () => {
    const write = await render(ServerStepDetail, { step: { ...base, id: 'w', kind: 'file.write', hosts: ['h1'], params: { path: '/etc/nginx/conf.d/app.conf', content: 'server {}', owner: 'root', group: 'root', mode: '0644' } }, hostName })
    expect(write).toContain('/etc/nginx/conf.d/app.conf')
    expect(write).toContain('0644')
    expect(write).toContain('infra.ops.detail.onlyHosts')
    expect(write).toContain('server-step-content-toggle')
    // Short content is open from the start (re-review of #210, N6); long content folds.
    expect(write).toContain('server-step-content"')
    const long = await render(ServerStepDetail, { step: { ...base, id: 'l', kind: 'file.write', params: { path: '/etc/nginx/conf.d/big.conf', content: 'x;\n'.repeat(80), owner: 'root', group: 'root', mode: '0644' } }, hostName })
    expect(long).not.toContain('server-step-content"')
    const cmd = await render(ServerStepDetail, { step: { ...base, id: 'c', kind: 'command', params: { command: 'systemctl daemon-reload', asRoot: true } }, hostName })
    expect(cmd).toContain('systemctl daemon-reload')
    const unit = await render(ServerStepDetail, { step: { ...base, id: 'r', kind: 'service.restart', params: { unit: 'nginx.service' } }, hostName })
    expect(unit).toContain('nginx.service')
    const pk = await render(ServerStepDetail, { step: { ...base, id: 'h', kind: 'apt.hold', params: { packages: ['openssl', 'nginx'] } }, hostName })
    expect(pk).toContain('infra.ops.detail.packages')
  })
})
