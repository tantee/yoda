import { createHash, randomInt } from 'node:crypto'
import type { RunnerPaired, RunnerRepo, RunnerSelf } from '@yoda/shared'
import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { projectMembers, projectRepos, projects, runnerPairings, runners } from '../db/schema.js'
import type { RunnerRow } from './records.js'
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

/** Replaces any open pairing of the runner with a new code. Returns the code, shown once. */
export async function createPairing(db: Db, runnerId: string, createdBy: string, now: Date): Promise<{ code: string; expiresAt: string }> {
  const { code, hash } = newPairingCode()
  const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS)
  await db.transaction(async (tx) => {
    await tx.delete(runnerPairings).where(and(eq(runnerPairings.runnerId, runnerId), isNull(runnerPairings.usedAt)))
    await tx.insert(runnerPairings).values({ runnerId, codeHash: hash, expiresAt, createdBy })
  })
  return { code, expiresAt: expiresAt.toISOString() }
}

export const runnerSelf = (r: RunnerRow): RunnerSelf => ({
  id: r.id,
  name: r.name,
  kind: r.kind as RunnerSelf['kind'],
  accountType: r.accountType as RunnerSelf['accountType'],
  capabilities: r.capabilities as RunnerSelf['capabilities'],
  mode: r.mode as RunnerSelf['mode'],
  maxConcurrent: r.maxConcurrent,
})

/**
 * Redeems a pairing code: marks it used and gives its runner a new token (the old one stops working), in one
 * transaction. Null for an unknown, used or expired code, or a revoked runner: the caller cannot tell which.
 */
export async function redeemPairing(
  db: Db,
  input: string,
  now: Date,
): Promise<Omit<RunnerPaired, 'coreUrl'> | null> {
  const code = normalizeCode(input)
  if (!code) return null
  return db.transaction(async (tx) => {
    const [pairing] = await tx
      .update(runnerPairings)
      .set({ usedAt: now })
      .where(and(eq(runnerPairings.codeHash, hashCode(code)), isNull(runnerPairings.usedAt), gt(runnerPairings.expiresAt, now)))
      .returning()
    if (!pairing) return null
    const { token, hash, prefix } = newRunnerToken()
    const [runner] = await tx
      .update(runners)
      .set({ tokenHash: hash, tokenPrefix: prefix })
      .where(and(eq(runners.id, pairing.runnerId), isNull(runners.revokedAt)))
      .returning()
    if (!runner) return null
    return { token, runner: runnerSelf(runner) }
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
