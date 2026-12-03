import { prodPathOverlaps, type InfraChangeView, type InfraPlan, type InfraPolicy } from '@yoda/shared'
import { errorKey } from './errors'

type Translate = (key: string, values?: Record<string, unknown>) => string

/** An infra change error in words: its reason when the portal knows it (`infra.changes.reason.*`), else the generic text. */
export function changeErrorText(t: Translate, te: (key: string) => boolean, e: unknown): string {
  const reason = (e as { data?: { reason?: string } })?.data?.reason
  if (reason && te(`infra.changes.reason.${reason}`)) return t(`infra.changes.reason.${reason}`)
  return t(errorKey(e))
}

/** "สิ่งที่จะเปลี่ยน" as lines: `asset field: from → to` (the panel's own dry run when there is one). */
export function changeLines(plan: InfraPlan | null): string[] {
  if (!plan) return []
  const fmt = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v))
  if (plan.panelDryRun?.changes.length) {
    return plan.panelDryRun.changes.map((c) => `${plan.panel?.instance ?? ''}${c.service ? `/${c.service}` : ''} ${c.field}: ${fmt(c.from)} → ${fmt(c.to)}`.trim())
  }
  return plan.changes.map((c) => `${c.asset} ${c.field}: ${fmt(c.from)} → ${fmt(c.to)}`)
}

/** The plan card's dry run line: passed or not, and for a direct change the panel's own answer. */
export function dryRunState(c: Pick<InfraChangeView, 'level' | 'plan' | 'state'>): 'pending' | 'passed' | 'failed' {
  if (!c.plan) return 'pending'
  if (!c.plan.dryRun.ok) return 'failed'
  if (c.level === 'panel' && !c.plan.panelDryRun) return c.state === 'failed' ? 'failed' : 'pending'
  return 'passed'
}

/**
 * What approval still needs, in words (`InfraChangeView.needs`): `prod_owner:<asset>` names the asset; the rest are
 * plain keys of `infra.changes.needs`. Unknown keys are left out.
 */
export function needTexts(t: Translate, te: (key: string) => boolean, needs: string[]): string[] {
  return needs.flatMap((n) => {
    const [key, arg] = n.split(/:(.*)/s) as [string, string | undefined]
    const k = `infra.changes.needs.${key}`
    return te(k) ? [t(k, arg ? { name: arg } : {})] : []
  })
}

/** Is the change still moving (the card polls while it is)? */
export const changeLive = (state: string): boolean => ['planning', 'dry_run', 'approved', 'applying', 'verifying'].includes(state)

/**
 * The policy editor's warning: test-like globs (one per line, by `${repoId}:${environment}`) that overlap the same
 * repository's production globs, as `environment: glob ↔ prodGlob` (core refuses to save them: `paths_overlap_prod`).
 */
export function pathOverlapLines(paths: Record<string, string>): string[] {
  const codePaths = Object.entries(paths).flatMap(([k, v]) => {
    const [repoId, environment] = k.split(':') as [string, InfraPolicy['codePaths'][number]['environment']]
    const globs = v.split('\n').map((x) => x.trim()).filter(Boolean)
    return globs.length ? [{ repoId, environment, paths: globs }] : []
  })
  return prodPathOverlaps({ codePaths }).map((o) => `${o.environment}: ${o.glob} ↔ ${o.prodGlob}`)
}
