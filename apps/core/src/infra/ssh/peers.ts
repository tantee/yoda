import { PEERS_MAX, type PollPeersInput, type PollPeersResult, type SendPeerMessageInput } from '@yoda/shared'
import { and, asc, eq, isNull, lt, ne, sql } from 'drizzle-orm'
import { HttpError } from '../../auth/plugin.js'
import { infraPeerMessages, infraRunnerKeys, runners } from '../../db/schema.js'
import type { RunnerCtx } from '../../runners/claims.js'
import { runWork, type WorkDeps } from '../../work/context.js'
import { opsAudit } from './access.js'

/**
 * The peer invite's relay (1.116.0, design §4.3 a, E5). Runners of one site send each other a join request, its answer
 * and introductions through core. Core checks only the shape and that both runner keys are confirmed in the same site;
 * the MACs are made and checked by the runners with a secret (or a key) core never sees, so core cannot add a peer.
 * The site list it returns lets a runner drop peers that left the site: that can only narrow who it seals to.
 */

const DAY = 86_400_000
/** Messages one runner may have waiting at once (a runner that floods another is refused). */
const PENDING_MAX = 50

export const peerRefused = (reason: string) => new HttpError(422, { error: 'peer_refused', reason })

const ACTION = {
  join: 'infra.peer.join_requested',
  accept: 'infra.peer.accepted',
  refuse: 'infra.peer.refused',
  introduce: 'infra.peer.introduced',
} as const

const SUMMARY = {
  join: 'ขอเข้าร่วมเป็นเครื่องรันคู่ (peer) ด้วยคำเชิญ',
  accept: 'รับเครื่องรันใหม่เป็นเครื่องรันคู่ (peer)',
  refuse: 'ไม่รับคำขอเข้าร่วมเป็นเครื่องรันคู่',
  introduce: 'แนะนำเครื่องรันใหม่ให้เครื่องรันคู่อีกเครื่อง',
} as const

/** `infra_ssh_peer_send`: to another confirmed runner key of the same site, as it is. */
export async function sendPeerMessage(deps: WorkDeps, rc: RunnerCtx, input: SendPeerMessageInput): Promise<{ id: string }> {
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [own] = await ctx.tx.select().from(infraRunnerKeys).where(eq(infraRunnerKeys.runnerId, rc.runner.id))
    if (!own || own.status !== 'confirmed' || !own.siteId) throw peerRefused('key_not_confirmed')
    if (own.fingerprint === input.to) throw peerRefused('self')
    const [to] = await ctx.tx
      .select({ k: infraRunnerKeys, name: runners.name })
      .from(infraRunnerKeys)
      .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
      .where(and(eq(infraRunnerKeys.fingerprint, input.to), eq(infraRunnerKeys.status, 'confirmed'), eq(infraRunnerKeys.siteId, own.siteId), isNull(runners.revokedAt)))
    if (!to) throw peerRefused('peer_not_in_site')
    const [{ n }] = (await ctx.tx
      .select({ n: sql<number>`count(*)::int` })
      .from(infraPeerMessages)
      .where(and(eq(infraPeerMessages.fromRunnerId, rc.runner.id), sql`${infraPeerMessages.createdAt} > now() - interval '1 day'`))) as [{ n: number }]
    if (n >= PENDING_MAX) throw peerRefused('too_many')
    const m = input.message
    const [row] = await ctx.tx
      .insert(infraPeerMessages)
      .values({ siteId: own.siteId, fromRunnerId: rc.runner.id, fromFingerprint: own.fingerprint, toRunnerId: to.k.runnerId, toFingerprint: to.k.fingerprint, kind: m.kind, body: m })
      .returning({ id: infraPeerMessages.id })
    await opsAudit(ctx.tx, {
      actorId: null,
      actorKind: 'runner',
      runnerId: rc.runner.id,
      siteId: own.siteId,
      action: ACTION[m.kind],
      summary: `${rc.runner.name} → ${to.name}: ${SUMMARY[m.kind]}`,
      // Codes and fingerprints only: never a MAC.
      payload: {
        from: own.fingerprint,
        to: to.k.fingerprint,
        toRunnerId: to.k.runnerId,
        ...(m.kind === 'introduce' ? { joiner: m.joiner } : {}),
        ...(m.kind === 'accept' ? { peers: m.peers.length } : {}),
        ...(m.kind === 'refuse' ? { code: m.code } : {}),
      },
    })
    return { id: row!.id }
  })
}

/**
 * `infra_ssh_peer_poll`: records the runner's peers (for the Vault page), hands over its messages once, and lists the
 * other confirmed keys of its site (null when its own key is not confirmed in a site: then a runner drops nothing).
 */
export async function pollPeers(deps: WorkDeps, rc: RunnerCtx, input: PollPeersInput): Promise<PollPeersResult> {
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    await ctx.tx.delete(infraPeerMessages).where(lt(infraPeerMessages.createdAt, new Date(Date.now() - DAY)))
    const [own] = await ctx.tx.select().from(infraRunnerKeys).where(eq(infraRunnerKeys.runnerId, rc.runner.id))
    if (!own) return { messages: [], site: null }
    await ctx.tx
      .update(infraRunnerKeys)
      .set({ peers: [...new Set(input.peers)].slice(0, PEERS_MAX), peersReportedAt: new Date() })
      .where(eq(infraRunnerKeys.runnerId, rc.runner.id))
    if (own.status !== 'confirmed' || !own.siteId) return { messages: [], site: null }
    const site = await ctx.tx
      .select({ fingerprint: infraRunnerKeys.fingerprint, publicKey: infraRunnerKeys.publicKey, runnerName: runners.name })
      .from(infraRunnerKeys)
      .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
      .where(and(eq(infraRunnerKeys.siteId, own.siteId), eq(infraRunnerKeys.status, 'confirmed'), ne(infraRunnerKeys.runnerId, rc.runner.id), isNull(runners.revokedAt)))
      .orderBy(asc(runners.name))
    // Only messages sent to this key in this site, from a key still confirmed there.
    const fromKeys = new Map(site.map((k) => [k.fingerprint, k.publicKey]))
    const rows = await ctx.tx
      .delete(infraPeerMessages)
      .where(and(eq(infraPeerMessages.toRunnerId, rc.runner.id), eq(infraPeerMessages.toFingerprint, own.fingerprint), eq(infraPeerMessages.siteId, own.siteId)))
      .returning()
    const messages = rows
      .filter((r) => fromKeys.has(r.fromFingerprint))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((r) => ({ id: r.id, from: r.fromFingerprint, fromPublicKey: fromKeys.get(r.fromFingerprint)!, message: r.body as PollPeersResult['messages'][number]['message'] }))
    return { messages, site }
  })
}
