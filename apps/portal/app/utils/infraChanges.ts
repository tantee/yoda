import { prodPathOverlaps, type InfraAsset, type InfraChangeView, type InfraPlan, type InfraPolicy } from '@yoda/shared'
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

/**
 * Why an asset's page has no Request a change button (`infra.request.why.*`), the firmest reason first; null when it
 * has. Which way fits (on the server, a control panel, as code) and what it needs is the dialog's to say.
 */
export type ChangeBlock = 'retired' | 'noAi' | 'shared' | 'noRight'
export function changeBlock(a: Pick<InfraAsset, 'state' | 'noAi' | 'kind' | 'environment' | 'canEdit'>): ChangeBlock | null {
  if (a.state !== 'active') return 'retired'
  if (a.noAi) return 'noAi'
  // A shared asset is changed on the server itself or not at all.
  if (a.environment === 'shared' && a.kind !== 'host' && a.kind !== 'vm') return 'shared'
  return a.canEdit ? null : 'noRight'
}

/** Why a way to change something cannot be used, in words: its own, then a server blocker's, then a change's. */
export function wayReason(t: Translate, te: (key: string) => boolean, reason: string): string {
  const key = [`infra.request.reason.${reason}`, `infra.ssh.blocker.${reason}`, `infra.changes.reason.${reason}`].find((k) => te(k))
  return t(key ?? 'errors.generic')
}

/** The ways a request can go, the one offered first in front (`InfraRequestWays`). */
export const REQUEST_WAYS = ['server', 'panel', 'code'] as const
export type RequestWay = (typeof REQUEST_WAYS)[number]

/** Where a reason is put right: a page and the words of its link (`infra.request.link.*`); null when a link does not help. */
export function reasonLink(reason: string, at: { assetId: string | null; projectId: string | null }): { key: string; to: string } | null {
  const project = (tab: string) => (at.projectId ? `/projects/${at.projectId}?tab=${tab}` : null)
  if (['no_access_settings', 'no_login', 'out_of_scope', 'host_key_unconfirmed', 'host_key_changed', 'host_key_needs_manager', 'password_not_authorized', 'sudo_not_authorized'].includes(reason)) {
    return at.assetId ? { key: 'access', to: `/infra/assets/${at.assetId}?tab=server` } : null
  }
  const to =
    reason === 'no_repo' ? project('repos')
    : reason === 'repo_write_not_allowed' ? project('ai')
    : ['no_code_paths', 'level_not_allowed', 'no_change_window', 'prod_not_ready', 'change_in_flight'].includes(reason) ? project('infra')
    : null
  if (!to) return null
  return { key: reason === 'no_repo' ? 'repos' : reason === 'repo_write_not_allowed' ? 'ai' : reason === 'change_in_flight' ? 'changes' : 'policy', to }
}
