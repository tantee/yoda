import type { OpsRisk, ServerPlanStatus, ServerRunStatus, ServerRunView } from '@yoda/shared'
import { errorKey } from './errors'

/**
 * Server operations, phase 2 (1.103.0): small helpers for the plan and run cards and pages. Every decision (risk,
 * approver rules, who may press what) is core's; these only choose colours and words for what core sent.
 */

/** A server's plan as `GET /infra/assets/:id/plans` lists it. */
export type HostPlan = { id: string; goalTh: string; status: string; risk: string; runId: string | null; runStatus: string | null; createdAt: string }

export function riskColor(risk: OpsRisk | string): string {
  if (risk === 'read' || risk === 'low') return 'success'
  if (risk === 'medium') return 'warning'
  return 'error'
}

/** A plan that may still change by itself (its dry run, its run): keep polling. */
export const planLive = (s: ServerPlanStatus) => s === 'checking' || s === 'approved' || s === 'running'

/** A run that has not ended. */
export const runLive = (s: ServerRunStatus) => s !== 'stopped' && s !== 'done' && s !== 'failed'

export function planStatusColor(s: ServerPlanStatus): string {
  if (s === 'finished' || s === 'approved') return 'success'
  if (s === 'check_failed' || s === 'rejected') return 'error'
  if (s === 'expired' || s === 'cancelled') return 'default'
  return 'warning'
}

export function runStatusColor(s: ServerRunStatus): string {
  if (s === 'done') return 'success'
  if (s === 'failed' || s === 'stopped') return 'error'
  if (s === 'paused' || s === 'pausing' || s === 'stopping') return 'warning'
  return 'info'
}

export function stepStatusColor(s: string): string {
  if (s === 'ok') return 'success'
  if (s === 'changed') return 'info'
  if (s === 'failed') return 'error'
  return 'default'
}

/**
 * Core's `waitingFor` words (`requester_confirm`, `approvers:2`, `ops_or_pm`, `owner:<host name>`, `rejected`) as an
 * i18n key and its values.
 */
export function waitingKey(w: string): { key: string; values: Record<string, string | number> } {
  if (w.startsWith('approvers:')) return { key: 'infra.ops.waiting.approvers', values: { n: Number(w.slice('approvers:'.length)) } }
  if (w.startsWith('owner:')) return { key: 'infra.ops.waiting.owner', values: { host: w.slice('owner:'.length) } }
  if (w.startsWith('owner_or_admin:')) return { key: 'infra.ops.waiting.owner_or_admin', values: { host: w.slice('owner_or_admin:'.length) } }
  return { key: `infra.ops.waiting.${w}`, values: {} }
}

/** Hosts grouped by batch, the canary batch first. */
export function byBatch<T extends { batch: number }>(hosts: readonly T[]): T[][] {
  const out: T[][] = []
  for (const h of hosts) (out[h.batch] ??= []).push(h)
  return out.filter(Boolean)
}

/** "3/5" style progress of a run's hosts. */
export function runProgress(r: Pick<ServerRunView, 'counts' | 'hosts'>): { done: number; total: number; percent: number } {
  const done = r.counts.ok + r.counts.failed + r.counts.stopped
  const total = r.hosts.length
  return { done, total, percent: total ? Math.round((done / total) * 100) : 0 }
}

/** A failed call as words: core's `reason` when it has one under `infra.ops.reason`, else the generic error. */
export function opsErrorText(e: unknown, t: (k: string) => string, te: (k: string) => boolean): string {
  const reason = (e as { data?: { reason?: string } }).data?.reason
  return reason && te(`infra.ops.reason.${reason}`) ? t(`infra.ops.reason.${reason}`) : t(errorKey(e))
}
