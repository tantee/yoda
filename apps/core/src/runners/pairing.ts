import { createHash, randomInt } from 'node:crypto'
import type { RunnerPaired, RunnerPairingInfo, RunnerPairSsh, RunnerRepo, RunnerSelf } from '@yoda/shared'
import { and, asc, eq, gt, isNull, or, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { infraSites, people, projectMembers, projectRepos, projects, runnerPairings, runners } from '../db/schema.js'
import { pairRunnerKey } from '../infra/ssh/vault.js'
import { recordRunnerChange } from './changes.js'
import { meFromPerson, type RunnerRow } from './records.js'
import { newRunnerToken } from './tokens.js'

/** How long a pairing code works. */
export const PAIRING_TTL_MS = 15 * 60_000
/** Crockford-like: no I, O, 0, 1 (read aloud and typed without mistakes). 32 symbols, 5 bits each. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
/** `ABCD-1234`: 8 symbols, 40 bits; with the 15-minute expiry, one use and the rate limits, enough. */
export const PAIRING_CODE_RE = /^[A-HJ-NP-Z2-9]{8}$/

/** The code as typed (any case, spaces or dashes) in its stored form, or null when it cannot be a code. */
export function normalizeCode(input: string): string | null {
  const c = input.toUpperCase().replace(/[\s-]/g, '')
  return PAIRING_CODE_RE.test(c) ? c : null
}

export const hashCode = (code: string) => createHash('sha256').update(`yoda-runner-pairing:${code}`).digest('hex')

/** A new code, `ABCD-EFGH` as shown; the stored form has no dash. */
export function newPairingCode(): { code: string; hash: string } {
  let c = ''
  for (let i = 0; i < 8; i++) c += ALPHABET[randomInt(ALPHABET.length)]
  return { code: `${c.slice(0, 4)}-${c.slice(4)}`, hash: hashCode(c) }
}

/**
 * Replaces any open pairing of the runner with a new code. Returns the code, shown once. `infra` (an admin's code for
 * a runner that is not itself an infra runner, 1.114.0 E3) lets the same install register one infra runner too, and
 * `infraApply` lets that runner have `infra-apply` (the code's ceiling); `siteId` is the site an infra runner's key
 * joins (E2). The caller checks who may ask for any of them.
 *
 * A new code cancels every older one of the runner that can still pair something: unused, or used by the runner but
 * with its infra runner not yet registered (Pair again is how an admin kills a code that was seen).
 */
export async function createPairing(
  db: Db,
  runnerId: string,
  createdBy: string,
  now: Date,
  opts: { infra?: boolean; infraApply?: boolean; siteId?: string | null } = {},
): Promise<{ code: string; expiresAt: string; infra?: boolean; infraApply?: boolean }> {
  const { code, hash } = newPairingCode()
  const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS)
  await db.transaction(async (tx) => {
    await tx
      .delete(runnerPairings)
      .where(and(eq(runnerPairings.runnerId, runnerId), or(isNull(runnerPairings.usedAt), and(eq(runnerPairings.infraAllowed, true), isNull(runnerPairings.infraUsedAt)))))
    await tx.insert(runnerPairings).values({ runnerId, codeHash: hash, expiresAt, createdBy, infraAllowed: !!opts.infra, infraApply: !!opts.infra && !!opts.infraApply, siteId: opts.siteId ?? null })
  })
  return { code, expiresAt: expiresAt.toISOString(), ...(opts.infra ? { infra: true, ...(opts.infraApply ? { infraApply: true } : {}) } : {}) }
}

/** A code that may still pair something: its own runner (unused), or the infra runner it allows (not yet registered). */
const stillUsable = (now: Date) =>
  and(gt(runnerPairings.expiresAt, now), or(isNull(runnerPairings.usedAt), and(eq(runnerPairings.infraAllowed, true), isNull(runnerPairings.infraUsedAt))))

/**
 * What a code would pair, without using it (`yoda-runner pair-info`, the installer's questions). Null for an unknown,
 * used or expired code, or a revoked runner.
 */
export async function pairingInfo(db: Db, input: string, now: Date): Promise<RunnerPairingInfo | null> {
  const code = normalizeCode(input)
  if (!code) return null
  const [row] = await db
    .select({ p: runnerPairings, r: runners, siteName: infraSites.name })
    .from(runnerPairings)
    .innerJoin(runners, eq(runners.id, runnerPairings.runnerId))
    .leftJoin(infraSites, eq(infraSites.id, runnerPairings.siteId))
    .where(and(eq(runnerPairings.codeHash, hashCode(code)), stillUsable(now), isNull(runners.revokedAt)))
  if (!row) return null
  return {
    runner: { name: row.r.name, kind: row.r.kind as RunnerPairingInfo['runner']['kind'], capabilities: row.r.capabilities as RunnerPairingInfo['runner']['capabilities'] },
    infra: { allowed: row.p.infraAllowed, used: !!row.p.infraUsedAt, apply: row.p.infraApply },
    siteName: row.siteName ?? null,
    expiresAt: row.p.expiresAt.toISOString(),
  }
}

export type RedeemRequest = { role?: 'main' | 'infra'; infra?: { name?: string; apply?: boolean }; ssh?: RunnerPairSsh }

/** The code's maker as they are now: an admin vouches for a runner key (E1) and may add an infra runner (E3). */
async function maker(tx: Tx, id: string): Promise<{ id: string; isAdmin: boolean }> {
  const [p] = await tx.select().from(people).where(eq(people.id, id))
  return { id, isAdmin: !!p && meFromPerson(p).isAdmin }
}

/** A free runner name: `base`, else `base-2`… (names are labels, but two alike confuse the Runners page). */
async function freeRunnerName(tx: Tx, ownerId: string, base: string): Promise<string> {
  const name = base.slice(0, 74)
  for (let i = 1; i <= 50; i++) {
    const candidate = i === 1 ? name : `${name}-${i}`
    const [same] = await tx.select({ id: runners.id }).from(runners).where(and(eq(runners.ownerId, ownerId), sql`lower(${runners.name}) = lower(${candidate})`, isNull(runners.revokedAt)))
    if (!same) return candidate
  }
  return `${name}-${Date.now()}`
}

export const runnerSelf = (r: RunnerRow): RunnerSelf => ({
  id: r.id,
  name: r.name,
  kind: r.kind as RunnerSelf['kind'],
  // Runners older than 1.116.3 require a value; an infra runner has none and ignores it.
  accountType: (r.accountType ?? 'api-key') as RunnerSelf['accountType'],
  capabilities: r.capabilities as RunnerSelf['capabilities'],
  mode: r.mode as RunnerSelf['mode'],
  maxConcurrent: r.maxConcurrent,
})

/**
 * Redeems a pairing code: marks it used and gives its runner a new token (the old one stops working), in one
 * transaction. Null for an unknown, used or expired code, or a revoked runner: the caller cannot tell which.
 *
 * 1.114.0: an infra runner's sealing key sent with the code is confirmed by it (E1, `pairRunnerKey`). With
 * `role: 'infra'` the code registers the infra runner it allows (E3) instead: a new runner of kind `infra` with
 * `infra` and `infra-ssh`, and `infra-apply` only when the code allows it and the request asks for it. It is owned by
 * the admin who made the code, not the code's runner's owner: staff who own the task runner could otherwise change
 * the infra runner (its abilities are admin-only to change anyway, see PATCH /runners/:id). Its key is confirmed the
 * same way.
 */
export async function redeemPairing(db: Db, input: string, now: Date, req: RedeemRequest = {}): Promise<Omit<RunnerPaired, 'coreUrl'> | null> {
  const code = normalizeCode(input)
  if (!code) return null
  const role = req.role ?? 'main'
  return db.transaction(async (tx) => {
    const byCode = eq(runnerPairings.codeHash, hashCode(code))
    if (role === 'main') {
      const [pairing] = await tx
        .update(runnerPairings)
        .set({ usedAt: now })
        .where(and(byCode, isNull(runnerPairings.usedAt), gt(runnerPairings.expiresAt, now)))
        .returning()
      if (!pairing) return null
      const { token, hash, prefix } = newRunnerToken()
      const [runner] = await tx
        .update(runners)
        .set({ tokenHash: hash, tokenPrefix: prefix })
        .where(and(eq(runners.id, pairing.runnerId), isNull(runners.revokedAt)))
        .returning()
      if (!runner) return null
      const ssh =
        req.ssh && runner.kind === 'infra'
          ? await pairRunnerKey(tx, { runner, publicKey: req.ssh.publicKey, hostname: req.ssh.hostname, addresses: req.ssh.addresses, vouchedBy: await maker(tx, pairing.createdBy), siteId: pairing.siteId })
          : undefined
      return { token, runner: runnerSelf(runner), ...(ssh ? { ssh } : {}) }
    }

    // role 'infra': the infra runner the code allows, once.
    if (!req.ssh) return null
    const [pairing] = await tx
      .update(runnerPairings)
      .set({ infraUsedAt: now })
      .where(and(byCode, eq(runnerPairings.infraAllowed, true), isNull(runnerPairings.infraUsedAt), gt(runnerPairings.expiresAt, now)))
      .returning()
    if (!pairing) return null
    const [main] = await tx.select().from(runners).where(and(eq(runners.id, pairing.runnerId), isNull(runners.revokedAt)))
    if (!main) return null
    const vouchedBy = await maker(tx, pairing.createdBy)
    // Only an admin's code allows an infra runner (checked when it was made); one who is no longer an admin adds none.
    if (!vouchedBy.isAdmin) return null
    const capabilities = ['infra', 'infra-ssh', ...(pairing.infraApply && req.infra?.apply ? ['infra-apply'] : [])]
    const name = await freeRunnerName(tx, vouchedBy.id, req.infra?.name ?? `${main.name}-infra`)
    const { token, hash, prefix } = newRunnerToken()
    const [runner] = await tx
      .insert(runners)
      .values({ name, kind: 'infra', ownerId: vouchedBy.id, accountType: null, capabilities, mode: 'unattended', maxConcurrent: 1, tokenHash: hash, tokenPrefix: prefix, createdBy: vouchedBy.id })
      .returning()
    await recordRunnerChange(tx, {
      runnerId: runner!.id,
      actorId: vouchedBy.id,
      action: 'created',
      changes: { name: { from: null, to: name }, capabilities: { from: null, to: capabilities }, mode: { from: null, to: 'unattended' }, pairedWith: { from: null, to: main.name } },
    })
    const ssh = await pairRunnerKey(tx, { runner: runner!, publicKey: req.ssh.publicKey, hostname: req.ssh.hostname, addresses: req.ssh.addresses, vouchedBy, siteId: pairing.siteId })
    return { token, runner: runnerSelf(runner!), ssh }
  })
}

/** A web URL's host as runner configs key it (lower case, a non-default port kept), as the context pack gives it. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return null
  }
}

/**
 * The repositories of the active, AI-enabled projects the owner sees (all for an admin), for `yoda-runner setup`. The clone URL is the
 * web URL with `.git` (GitLab's HTTPS clone URL).
 */
export async function runnerRepos(db: Db, owner: { id: string; isAdmin: boolean }): Promise<RunnerRepo[]> {
  const visible = owner.isAdmin
    ? undefined
    : sql`exists (select 1 from ${projectMembers} pm where pm.project_id = ${projects.id} and pm.person_id = ${owner.id})`
  const rows = await db
    .select({ path: projectRepos.pathWithNamespace, webUrl: projectRepos.webUrl, project: projects.name })
    .from(projectRepos)
    .innerJoin(projects, eq(projects.id, projectRepos.projectId))
    .where(and(eq(projects.status, 'active'), eq(projects.noAi, false), visible))
    .orderBy(asc(projectRepos.pathWithNamespace), asc(projects.name))
  // Keyed like the runner config: `<host>/<path>`, so the same path on two GitLabs stays two repos.
  const byKey = new Map<string, RunnerRepo>()
  for (const r of rows) {
    const web = r.webUrl.replace(/\/+$/, '')
    const host = hostOf(web)
    const key = host ? `${host}/${r.path}` : r.path
    const found = byKey.get(key)
    if (found) {
      if (!found.projects.includes(r.project)) found.projects.push(r.project)
      continue
    }
    byKey.set(key, { path: r.path, host, webUrl: web, cloneUrl: `${web}.git`, projects: [r.project] })
  }
  return [...byKey.values()]
}
